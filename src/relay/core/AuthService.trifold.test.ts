/**
 * AuthService: NIP-42 AUTH bound to a Trifold login.
 *
 * In Trifold mode an AUTH event is accepted only when the kind 22242 event is valid
 * (id, signature, relay, fresh challenge, recent created_at) AND carries a `token`
 * tag holding a Trifold access token that verifies, whose `nostr_pubkey` equals the
 * event's pubkey. Neither proof alone is enough.
 */
import { describe, it, expect, vi, afterEach } from "vite-plus/test"
import { Effect, Layer, ManagedRuntime, Redacted } from "effect"
import { AuthService, makeAuthServiceLayer, type AuthResult } from "./AuthService.js"
import { ConnectionManager, ConnectionManagerLive, activeAuthPubkey } from "./ConnectionManager.js"
import { EventService, EventServiceLive } from "../../services/EventService.js"
import { CryptoServiceLive } from "../../services/CryptoService.js"
import {
  makeTrifoldTokenVerifier,
  type TrifoldTokenVerifier,
} from "../../services/TrifoldTokenVerifier.js"
import {
  TEST_AUDIENCE,
  TEST_ISSUER,
  fakeJwksFetch,
  goodAccessClaims,
  newIdpKey,
  newNostrIdentity,
  signAccessToken,
  type TestIdpKey,
} from "../../testing/trifold-idp.js"
import {
  type EventKind,
  type NostrEvent,
  type PrivateKey,
  type Tag,
  type UnixTimestamp,
  AUTH_EVENT_KIND,
} from "../../core/Schema.js"
import { TOKEN_TAG_NAME, makeAuthEvent } from "../../core/Nip42.js"
import type { Nip42Config } from "./nip/modules/Nip42Module.js"

const RELAY = "wss://relay.test.com"
const CONN = "conn-1"

const eventLayer = Layer.provide(EventServiceLive, CryptoServiceLive)

/** Run `f` with a service from the context. */
const use = <S, A, E, R>(
  tag: Effect.Effect<S, never, R>,
  f: (service: S) => Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const service = yield* tag
    return yield* f(service)
  })

interface Harness {
  readonly idpKey: TestIdpKey
  readonly verifier: TrifoldTokenVerifier
  readonly run: <A>(effect: Effect.Effect<A, unknown, AuthService | ConnectionManager | EventService>) => Promise<A>
}

const harness = (trifold: Partial<NonNullable<Nip42Config["trifold"]>> | false = {}): Harness => {
  const idpKey = newIdpKey("k1")
  const { fetch } = fakeJwksFetch([idpKey])
  const verifier = Effect.runSync(
    makeTrifoldTokenVerifier({ issuer: TEST_ISSUER, audience: TEST_AUDIENCE, fetch })
  )
  const config: Nip42Config = {
    relayUrls: [RELAY],
    ...(trifold === false ? {} : { trifold: { verifier, ...trifold } }),
  }
  const auth = Layer.provide(makeAuthServiceLayer(config), Layer.merge(eventLayer, ConnectionManagerLive))
  const layer = Layer.mergeAll(auth, ConnectionManagerLive, eventLayer)
  // One runtime per harness, so every `run` shares the same ConnectionManager state.
  const runtime = ManagedRuntime.make(layer)
  return {
    idpKey,
    verifier,
    run: (effect) => runtime.runPromise(effect) as Promise<never>,
  }
}

interface AuthEventOptions {
  readonly challenge: string
  readonly sk: string
  readonly relay?: string
  readonly kind?: number
  readonly createdAt?: number
  /** Token tags to attach: undefined = none, a string = one tag, an array = several. */
  readonly token?: string | readonly string[]
}

const makeEvent = (o: AuthEventOptions): Promise<NostrEvent> => {
  const tags: Tag[] = [
    ["relay", o.relay ?? RELAY] as unknown as Tag,
    ["challenge", o.challenge] as unknown as Tag,
  ]
  const tokens = o.token === undefined ? [] : typeof o.token === "string" ? [o.token] : o.token
  for (const t of tokens) tags.push([TOKEN_TAG_NAME, t] as unknown as Tag)
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const events = yield* EventService
        return yield* events.createEvent(
          {
            kind: (o.kind ?? AUTH_EVENT_KIND) as EventKind,
            tags,
            content: "",
            ...(o.createdAt !== undefined ? { created_at: o.createdAt as UnixTimestamp } : {}),
          },
          o.sk as PrivateKey
        )
      }),
      eventLayer
    )
  )
}

/** Connect, get a challenge, and return a helper bound to that connection. */
const open = async (h: Harness, id = CONN) => {
  const challenge = await h.run(
    Effect.gen(function* () {
      yield* (yield* ConnectionManager).connect({ id })
      return yield* (yield* AuthService).createChallenge(id)
    })
  )
  const handle = (event: NostrEvent) =>
    h.run(use(AuthService, (a) => a.handleAuth(id, event))) as Promise<AuthResult>
  const authed = () => h.run(use(AuthService, (a) => a.isAuthenticated(id)))
  const pubkey = () => h.run(use(AuthService, (a) => a.getAuthPubkey(id)))
  return { id, challenge, handle, authed, pubkey }
}

const tokenFor = (h: Harness, pk: string | undefined, over: Record<string, unknown> = {}, ttl = 300) =>
  signAccessToken(h.idpKey, goodAccessClaims(pk, over, ttl))

afterEach(() => {
  vi.restoreAllMocks()
})

describe("AuthService, Trifold mode", () => {
  describe("accepts a valid event with a matching token", () => {
    it("authenticates the connection as the token's pubkey", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const res = await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk, token: tokenFor(h, id.pk) }))
      expect(res.success).toBe(true)
      expect(res.pubkey).toBe(id.pk)
      expect(await c.authed()).toBe(true)
      expect(await c.pubkey()).toBe(id.pk)
    })

    it("records the subject, client and token expiry on the connection", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const exp = Math.floor(Date.now() / 1000) + 120
      await c.handle(
        await makeEvent({ challenge: c.challenge, sk: id.sk, token: tokenFor(h, id.pk, { exp }) })
      )
      const ctx = await h.run(use(ConnectionManager, (cm) => cm.get(CONN)))
      expect(ctx?.authSub).toBe("user-1")
      expect(ctx?.authClientId).toBe("relay-client")
      expect(ctx?.authExpiresAt).toBe(exp)
    })

    it("a token built with makeAuthEvent's token option is accepted end to end", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const token = tokenFor(h, id.pk)
      const template = makeAuthEvent(RELAY, c.challenge, { token })
      expect(template.tags).toContainEqual([TOKEN_TAG_NAME, token])
      const event = await makeEvent({ challenge: c.challenge, sk: id.sk, token })
      expect((await c.handle(event)).success).toBe(true)
    })

    it("honours custom required scopes", async () => {
      const h = harness({ requiredScopes: ["nostr:relay", "nostr:sign"] })
      const id = newNostrIdentity()
      const c = await open(h)
      const bad = await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk, token: tokenFor(h, id.pk) }))
      expect(bad.success).toBe(false)
      const ok = await c.handle(
        await makeEvent({
          challenge: bad.challenge!,
          sk: id.sk,
          token: tokenFor(h, id.pk, { scope: "nostr:relay nostr:sign" }),
        })
      )
      expect(ok.success).toBe(true)
    })
  })

  describe("rejects the event half", () => {
    it("wrong relay tag", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const res = await c.handle(
        await makeEvent({ challenge: c.challenge, sk: id.sk, relay: "wss://other.example", token: tokenFor(h, id.pk) })
      )
      expect(res.success).toBe(false)
      expect(res.message).toContain("relay URL mismatch")
      expect(await c.authed()).toBe(false)
    })

    it("wrong kind", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const res = await c.handle(
        await makeEvent({ challenge: c.challenge, sk: id.sk, kind: 1, token: tokenFor(h, id.pk) })
      )
      expect(res.success).toBe(false)
      expect(await c.authed()).toBe(false)
    })

    it("created_at older than 60 seconds, and from the future", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const now = Math.floor(Date.now() / 1000)
      const old = await c.handle(
        await makeEvent({ challenge: c.challenge, sk: id.sk, createdAt: now - 120, token: tokenFor(h, id.pk) })
      )
      expect(old.success).toBe(false)
      expect(old.message).toContain("too old")
      const future = await c.handle(
        await makeEvent({ challenge: old.challenge!, sk: id.sk, createdAt: now + 120, token: tokenFor(h, id.pk) })
      )
      expect(future.success).toBe(false)
    })

    it("created_at within the window is accepted, and the window is configurable", async () => {
      const h = harness({ maxAuthAgeSeconds: 10 })
      const id = newNostrIdentity()
      const c = await open(h)
      const now = Math.floor(Date.now() / 1000)
      const stale = await c.handle(
        await makeEvent({ challenge: c.challenge, sk: id.sk, createdAt: now - 30, token: tokenFor(h, id.pk) })
      )
      expect(stale.success).toBe(false)
      const fresh = await c.handle(
        await makeEvent({ challenge: stale.challenge!, sk: id.sk, createdAt: now - 5, token: tokenFor(h, id.pk) })
      )
      expect(fresh.success).toBe(true)
    })

    it("a forged event id", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const event = await makeEvent({ challenge: c.challenge, sk: id.sk, token: tokenFor(h, id.pk) })
      const forged = { ...event, id: "0".repeat(64) } as NostrEvent
      const res = await c.handle(forged)
      expect(res.success).toBe(false)
      expect(await c.authed()).toBe(false)
    })

    it("a tampered event (token tag swapped after signing)", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const victim = newNostrIdentity()
      const c = await open(h)
      const event = await makeEvent({ challenge: c.challenge, sk: id.sk, token: tokenFor(h, id.pk) })
      const swapped = {
        ...event,
        tags: event.tags.map((t) => (t[0] === TOKEN_TAG_NAME ? [TOKEN_TAG_NAME, tokenFor(h, victim.pk)] : t)),
      } as unknown as NostrEvent
      const res = await c.handle(swapped)
      expect(res.success).toBe(false)
      expect(await c.authed()).toBe(false)
    })
  })

  describe("rejects the token half", () => {
    it("no token tag, an empty one, and more than one", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const none = await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk }))
      expect(none.success).toBe(false)
      expect(none.message).toBe("auth-required: access token required")
      const empty = await c.handle(await makeEvent({ challenge: none.challenge!, sk: id.sk, token: "" }))
      expect(empty.message).toBe("auth-required: access token required")
      const two = await c.handle(
        await makeEvent({ challenge: empty.challenge!, sk: id.sk, token: [tokenFor(h, id.pk), tokenFor(h, id.pk)] })
      )
      expect(two.message).toBe("auth-required: access token required")
      expect(await c.authed()).toBe(false)
    })

    const badTokens: Array<[string, (h: Harness, pk: string) => string]> = [
      ["wrong audience", (h, pk) => tokenFor(h, pk, { aud: "https://someone-else" })],
      ["wrong issuer", (h, pk) => tokenFor(h, pk, { iss: "https://evil.example" })],
      ["expired", (h, pk) => tokenFor(h, pk, {}, -600)],
      ["missing the nostr:relay scope", (h, pk) => tokenFor(h, pk, { scope: "openid nostr:sign" })],
      ["signed by an unknown key", (_h, pk) => signAccessToken(newIdpKey("k1"), goodAccessClaims(pk))],
      ["alg none", (_h, pk) => `${btoa(JSON.stringify({ alg: "none", kid: "k1" }))}.${btoa(JSON.stringify(goodAccessClaims(pk)))}.`],
      ["garbage", () => "not-a-jwt"],
    ]
    for (const [name, make] of badTokens) {
      it(`${name}`, async () => {
        const h = harness()
        const id = newNostrIdentity()
        const c = await open(h)
        const res = await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk, token: make(h, id.pk) }))
        expect(res.success).toBe(false)
        expect(res.message).toBe("auth-required: invalid access token")
        expect(await c.authed()).toBe(false)
      })
    }

    it("a token whose nostr_pubkey is another key (a stolen token cannot authenticate someone else's key)", async () => {
      const h = harness()
      const attacker = newNostrIdentity()
      const victim = newNostrIdentity()
      const c = await open(h)
      const res = await c.handle(
        await makeEvent({ challenge: c.challenge, sk: attacker.sk, token: tokenFor(h, victim.pk) })
      )
      expect(res.success).toBe(false)
      expect(res.message).toBe("auth-required: access token is not bound to this pubkey")
      expect(await c.authed()).toBe(false)
    })

    it("a valid token with no nostr_pubkey (no registered key)", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const res = await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk, token: tokenFor(h, undefined) }))
      expect(res.success).toBe(false)
      expect(res.message).toBe("auth-required: access token is not bound to this pubkey")
    })

    it("a valid event with no token is not enough, and a valid token with a mismatched event is not enough", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const other = newNostrIdentity()
      const c = await open(h)
      expect((await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk }))).success).toBe(false)
      const c2 = await open(h, "conn-2")
      expect(
        (await c2.handle(await makeEvent({ challenge: c2.challenge, sk: other.sk, token: tokenFor(h, id.pk) }))).success
      ).toBe(false)
    })
  })

  describe("challenge is single use per connection", () => {
    it("every failed attempt consumes the challenge and returns a fresh one", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const first = await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk }))
      expect(first.success).toBe(false)
      expect(first.challenge).toBeDefined()
      expect(first.challenge).not.toBe(c.challenge)
      // the old challenge no longer works, even with a perfect event and token
      const stale = await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk, token: tokenFor(h, id.pk) }))
      expect(stale.success).toBe(false)
      expect(stale.message).toContain("challenge mismatch")
      // the fresh one does
      const retry = await c.handle(
        await makeEvent({ challenge: stale.challenge!, sk: id.sk, token: tokenFor(h, id.pk) })
      )
      expect(retry.success).toBe(true)
    })

    it("a successful AUTH consumes the challenge: the same event cannot be replayed", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const event = await makeEvent({ challenge: c.challenge, sk: id.sk, token: tokenFor(h, id.pk) })
      expect((await c.handle(event)).success).toBe(true)
      const replay = await c.handle(event)
      expect(replay.success).toBe(false)
      expect(replay.message).toContain("no challenge issued")
    })

    it("a second AUTH cannot swap the connection to another pubkey", async () => {
      const h = harness()
      const a = newNostrIdentity()
      const b = newNostrIdentity()
      const c = await open(h)
      await c.handle(await makeEvent({ challenge: c.challenge, sk: a.sk, token: tokenFor(h, a.pk) }))
      const swap = await c.handle(await makeEvent({ challenge: c.challenge, sk: b.sk, token: tokenFor(h, b.pk) }))
      expect(swap.success).toBe(false)
      expect(await c.pubkey()).toBe(a.pk)
    })

    it("an AUTH event captured from one connection does not work on another", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const a = await open(h, "conn-a")
      const b = await open(h, "conn-b")
      const event = await makeEvent({ challenge: a.challenge, sk: id.sk, token: tokenFor(h, id.pk) })
      const onB = await b.handle(event)
      expect(onB.success).toBe(false)
      expect(onB.message).toContain("challenge mismatch")
      expect(await b.authed()).toBe(false)
      expect((await a.handle(event)).success).toBe(true)
    })
  })

  describe("authentication lapses when the token expires", () => {
    it("is not authenticated once the token's expiry has passed", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk, token: tokenFor(h, id.pk) }))
      expect(await c.authed()).toBe(true)
      await h.run(
        use(ConnectionManager, (cm) =>
          cm.update(CONN, (ctx) => ({ ...ctx, authExpiresAt: Math.floor(Date.now() / 1000) - 1 }))
        )
      )
      expect(await c.authed()).toBe(false)
      expect(await c.pubkey()).toBeUndefined()
    })

    it("reauthChallenge forgets the lapsed auth, issues a fresh challenge once, and AUTH works again", async () => {
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk, token: tokenFor(h, id.pk) }))
      const reauth = () => h.run(use(AuthService, (a) => a.reauthChallenge(CONN)))
      expect(await reauth()).toBeUndefined() // still valid: nothing to do
      await h.run(
        use(ConnectionManager, (cm) =>
          cm.update(CONN, (ctx) => ({ ...ctx, authExpiresAt: Math.floor(Date.now() / 1000) - 1 }))
        )
      )
      const fresh = await reauth()
      expect(fresh).toBeDefined()
      expect(await reauth()).toBeUndefined() // only once
      const ctx = await h.run(use(ConnectionManager, (cm) => cm.get(CONN)))
      expect(ctx?.authPubkey).toBeUndefined()
      const again = await c.handle(await makeEvent({ challenge: fresh!, sk: id.sk, token: tokenFor(h, id.pk) }))
      expect(again.success).toBe(true)
      expect(await c.authed()).toBe(true)
    })

    it("a connection that never authenticated is not re-challenged", async () => {
      const h = harness()
      const c = await open(h)
      expect(await h.run(use(AuthService, (a) => a.reauthChallenge(c.id)))).toBeUndefined()
    })

    it("activeAuthPubkey honours the expiry boundary", () => {
      const ctx = { id: "x", connectedAt: new Date(), authPubkey: "ab".repeat(32), authExpiresAt: 1000 } as never
      expect(activeAuthPubkey(ctx, 999)).toBeDefined()
      expect(activeAuthPubkey(ctx, 1000)).toBeUndefined()
      expect(activeAuthPubkey(undefined, 1)).toBeUndefined()
    })
  })

  describe("logging", () => {
    it("rejection reasons are logged without the token or any part of it", async () => {
      const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation(() => {})
      )
      const h = harness()
      const id = newNostrIdentity()
      const c = await open(h)
      const token = tokenFor(h, id.pk, { aud: "https://someone-else" })
      await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk, token }))
      const logged = spies.flatMap((s) => s.mock.calls.flat().map((a) => String(a))).join("\n")
      for (const part of token.split(".")) expect(logged).not.toContain(part)
      expect(logged).not.toMatch(/[0-9a-f]{64}/)
      expect(logged).not.toMatch(/nsec1|ncryptsec1/)
      // the reason is logged for operators
      expect(logged).toContain("bad_audience")
    })

    it("the Redacted token never prints", () => {
      expect(String(Redacted.make("secret-token"))).not.toContain("secret-token")
    })
  })

  describe("without Trifold mode nothing changes", () => {
    it("a plain NIP-42 AUTH still works, ignores any token tag, and never re-challenges", async () => {
      const h = harness(false)
      const id = newNostrIdentity()
      const c = await open(h)
      const res = await c.handle(await makeEvent({ challenge: c.challenge, sk: id.sk }))
      expect(res.success).toBe(true)
      expect(res.challenge).toBeUndefined()
      expect(await c.authed()).toBe(true)
      expect(await h.run(use(AuthService, (a) => a.reauthChallenge(CONN)))).toBeUndefined()
    })

    it("failed plain AUTH does not rotate the challenge", async () => {
      const h = harness(false)
      const id = newNostrIdentity()
      const c = await open(h)
      const res = await c.handle(await makeEvent({ challenge: "wrong", sk: id.sk }))
      expect(res.success).toBe(false)
      expect(res.challenge).toBeUndefined()
    })
  })
})
