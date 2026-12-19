/**
 * End to end over a real WebSocket: NIP-42 AUTH bound to a Trifold login.
 *
 * A relay in Trifold mode accepts AUTH only with a valid kind 22242 event plus a
 * `token` tag whose Trifold access token names the same pubkey. Effects are
 * observed through NIP-70 protected events, which the relay accepts only from the
 * authenticated pubkey.
 */
import { describe, test, expect, beforeAll, afterAll } from "vite-plus/test"
import { Effect, Layer } from "effect"
import WebSocket from "ws"
import { startRelay, type RelayHandle } from "./backends/node/index.js"
import { EventService, EventServiceLive } from "../services/EventService.js"
import { CryptoServiceLive } from "../services/CryptoService.js"
import { makeTrifoldTokenVerifier } from "../services/TrifoldTokenVerifier.js"
import {
  TEST_AUDIENCE,
  TEST_ISSUER,
  fakeJwksFetch,
  goodAccessClaims,
  newIdpKey,
  newNostrIdentity,
  signAccessToken,
} from "../testing/trifold-idp.js"
import {
  type EventKind,
  type NostrEvent,
  type PrivateKey,
  type RelayMessage,
  type Tag,
  AUTH_EVENT_KIND,
} from "../core/Schema.js"
import { TOKEN_TAG_NAME } from "../core/Nip42.js"

const eventLayer = Layer.provide(EventServiceLive, CryptoServiceLive)

interface BufferedSocket {
  readonly send: (msg: unknown[]) => void
  readonly next: (predicate: (m: RelayMessage) => boolean, timeout?: number) => Promise<RelayMessage>
  readonly close: () => void
}

/** Buffered ws client: the relay sends AUTH on open, before a test can attach a waiter. */
const connect = (port: number): Promise<BufferedSocket> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`)
    const queue: RelayMessage[] = []
    const waiters: Array<{ predicate: (m: RelayMessage) => boolean; resolve: (m: RelayMessage) => void }> = []
    ws.on("error", () => {})
    ws.on("message", (data: WebSocket.RawData) => {
      const msg = JSON.parse(data.toString()) as RelayMessage
      const i = waiters.findIndex((w) => w.predicate(msg))
      if (i >= 0) waiters.splice(i, 1)[0]!.resolve(msg)
      else queue.push(msg)
    })
    const next: BufferedSocket["next"] = (predicate, timeout = 3000) => {
      const qi = queue.findIndex(predicate)
      if (qi >= 0) return Promise.resolve(queue.splice(qi, 1)[0] as RelayMessage)
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error("timeout waiting for message")), timeout)
        waiters.push({ predicate, resolve: (m) => (clearTimeout(timer), res(m)) })
      })
    }
    ws.once("open", () =>
      resolve({
        send: (m) => ws.send(JSON.stringify(m)),
        next,
        close: () => {
          try {
            ws.terminate()
          } catch {
            ws.close()
          }
        },
      })
    )
    ws.once("error", reject)
  })

const sign = (params: { kind: number; tags: string[][]; content?: string }, sk: string): Promise<NostrEvent> =>
  Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const events = yield* EventService
        return yield* events.createEvent(
          { kind: params.kind as EventKind, tags: params.tags as unknown as Tag[], content: params.content ?? "" },
          sk as PrivateKey
        )
      }),
      eventLayer
    )
  )

const isAuth = (m: RelayMessage) => m[0] === "AUTH"
const isOkFor = (id: string) => (m: RelayMessage) => m[0] === "OK" && m[1] === id

describe("Trifold-bound NIP-42 over WebSocket", () => {
  const idp = newIdpKey("k1")
  let relay: RelayHandle
  let port: number
  let relayUrl: string
  const open: BufferedSocket[] = []

  beforeAll(async () => {
    port = 31000 + Math.floor(Math.random() * 10000)
    relayUrl = `ws://127.0.0.1:${port}`
    const { fetch } = fakeJwksFetch([idp])
    const verifier = await Effect.runPromise(
      makeTrifoldTokenVerifier({ issuer: TEST_ISSUER, audience: TEST_AUDIENCE, fetch })
    )
    relay = await startRelay({ port, nip42: { relayUrls: [relayUrl], trifold: { verifier } } })
  })

  afterAll(async () => {
    for (const s of open) s.close()
    await Effect.runPromise(relay.stop())
  })

  const client = async () => {
    const s = await connect(port)
    open.push(s)
    const challenge = (await s.next(isAuth))[1] as string
    return { s, challenge }
  }

  const authEvent = (sk: string, challenge: string, token?: string) =>
    sign(
      {
        kind: AUTH_EVENT_KIND,
        tags: [["relay", relayUrl], ["challenge", challenge], ...(token ? [[TOKEN_TAG_NAME, token]] : [])],
      },
      sk
    )

  const token = (pk: string | undefined, over: Record<string, unknown> = {}, ttl = 300) =>
    signAccessToken(idp, goodAccessClaims(pk, over, ttl))

  /** Publish a NIP-70 protected note: accepted only from the authenticated pubkey. */
  const publishProtected = async (s: BufferedSocket, sk: string) => {
    const note = await sign({ kind: 1, tags: [["-"]], content: `protected ${Math.random()}` }, sk)
    s.send(["EVENT", note])
    return (await s.next(isOkFor(note.id))) as unknown as [string, string, boolean, string]
  }

  test("a valid event with a matching token authenticates the connection", async () => {
    const id = newNostrIdentity()
    const { s, challenge } = await client()
    expect((await publishProtected(s, id.sk))[2]).toBe(false) // not authenticated yet

    const ev = await authEvent(id.sk, challenge, token(id.pk))
    s.send(["AUTH", ev])
    const ok = (await s.next(isOkFor(ev.id))) as unknown as [string, string, boolean, string]
    expect(ok[2]).toBe(true)

    expect((await publishProtected(s, id.sk))[2]).toBe(true) // now accepted
  })

  test("a token for a different pubkey is refused, a fresh challenge is pushed, and the retry works", async () => {
    const attacker = newNostrIdentity()
    const victim = newNostrIdentity()
    const { s, challenge } = await client()

    const bad = await authEvent(attacker.sk, challenge, token(victim.pk))
    s.send(["AUTH", bad])
    const refused = (await s.next(isOkFor(bad.id))) as unknown as [string, string, boolean, string]
    expect(refused[2]).toBe(false)
    expect(refused[3]).toBe("auth-required: access token is not bound to this pubkey")
    const fresh = (await s.next(isAuth))[1] as string
    expect(fresh).not.toBe(challenge)
    expect((await publishProtected(s, attacker.sk))[2]).toBe(false)

    const good = await authEvent(attacker.sk, fresh, token(attacker.pk))
    s.send(["AUTH", good])
    expect(((await s.next(isOkFor(good.id))) as unknown as [string, string, boolean])[2]).toBe(true)
  })

  test("a valid event without a token is refused", async () => {
    const id = newNostrIdentity()
    const { s, challenge } = await client()
    const ev = await authEvent(id.sk, challenge)
    s.send(["AUTH", ev])
    const ok = (await s.next(isOkFor(ev.id))) as unknown as [string, string, boolean, string]
    expect(ok[2]).toBe(false)
    expect(ok[3]).toBe("auth-required: access token required")
  })

  test("an AUTH event captured from one connection is useless on another", async () => {
    const id = newNostrIdentity()
    const a = await client()
    const b = await client()
    const ev = await authEvent(id.sk, a.challenge, token(id.pk))

    b.s.send(["AUTH", ev])
    const onB = (await b.s.next(isOkFor(ev.id))) as unknown as [string, string, boolean, string]
    expect(onB[2]).toBe(false)
    expect(onB[3]).toContain("challenge mismatch")
    expect((await publishProtected(b.s, id.sk))[2]).toBe(false)

    a.s.send(["AUTH", ev])
    expect(((await a.s.next(isOkFor(ev.id))) as unknown as [string, string, boolean])[2]).toBe(true)
  })

  test("an expired token is refused", async () => {
    const id = newNostrIdentity()
    const { s, challenge } = await client()
    const ev = await authEvent(id.sk, challenge, token(id.pk, {}, -600))
    s.send(["AUTH", ev])
    const ok = (await s.next(isOkFor(ev.id))) as unknown as [string, string, boolean, string]
    expect(ok[2]).toBe(false)
    expect(ok[3]).toBe("auth-required: invalid access token")
  })

  test("authentication lapses with the token: the relay re-challenges and the client can AUTH again", async () => {
    const id = newNostrIdentity()
    const { s, challenge } = await client()
    const ev = await authEvent(id.sk, challenge, token(id.pk, {}, 2)) // a 2 second token
    s.send(["AUTH", ev])
    expect(((await s.next(isOkFor(ev.id))) as unknown as [string, string, boolean])[2]).toBe(true)
    expect((await publishProtected(s, id.sk))[2]).toBe(true)

    await new Promise((r) => setTimeout(r, 2300))

    // The next message after expiry gets a fresh challenge pushed ahead of its reply.
    s.send(["REQ", "after-expiry", { kinds: [1], limit: 1 }])
    const fresh = (await s.next(isAuth))[1] as string
    expect(fresh).not.toBe(challenge)
    await s.next((m) => m[0] === "EOSE")
    expect((await publishProtected(s, id.sk))[2]).toBe(false)

    const again = await authEvent(id.sk, fresh, token(id.pk))
    s.send(["AUTH", again])
    expect(((await s.next(isOkFor(again.id))) as unknown as [string, string, boolean])[2]).toBe(true)
    expect((await publishProtected(s, id.sk))[2]).toBe(true)
  })
})
