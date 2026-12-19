/**
 * Tests for TrifoldTokenVerifier. A fake IdP is a controllable `fetch` that serves a JWKS;
 * tokens are signed here with real Ed25519 keys and a controllable clock.
 */
import { describe, test, expect } from "vite-plus/test"
import { Effect, Redacted } from "effect"
import { ed25519 } from "@noble/curves/ed25519"
import { base64urlnopad } from "@scure/base"
import {
  makeTrifoldTokenVerifier,
  TrifoldTokenVerifier,
  TrifoldTokenVerifierLive,
  type TrifoldTokenVerifierConfig,
  type TokenVerificationError,
} from "./TrifoldTokenVerifier.js"

const ISSUER = "https://auth.trifold.app"
const AUDIENCE = "https://relay.example"
const PUBKEY = "a".repeat(64)
const T0 = 1_800_000_000

// -----------------------------------------------------------------------------
// Fake IdP
// -----------------------------------------------------------------------------

interface TestKey {
  readonly kid: string
  readonly priv: Uint8Array
  readonly pub: Uint8Array
}

const newKey = (kid: string): TestKey => {
  const priv = ed25519.utils.randomPrivateKey()
  return { kid, priv, pub: ed25519.getPublicKey(priv) }
}

const jwk = (k: TestKey) => ({
  kty: "OKP",
  crv: "Ed25519",
  alg: "EdDSA",
  use: "sig",
  kid: k.kid,
  x: base64urlnopad.encode(k.pub),
})

const b64 = (v: unknown) => base64urlnopad.encode(new TextEncoder().encode(JSON.stringify(v)))

function sign(
  key: TestKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {}
): string {
  const h = b64({ alg: "EdDSA", typ: "JWT", kid: key.kid, ...header })
  const p = b64(claims)
  const sig = ed25519.sign(new TextEncoder().encode(`${h}.${p}`), key.priv)
  return `${h}.${p}.${base64urlnopad.encode(sig)}`
}

const goodClaims = (over: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  sub: "user-1",
  aud: AUDIENCE,
  exp: T0 + 300,
  iat: T0,
  scope: "openid nostr:relay",
  azp: "relay-client",
  nostr_pubkey: PUBKEY,
  ...over,
})

class FakeIdp {
  keys: TestKey[]
  calls = 0
  mode: "ok" | "500" | "throw" | "empty" | "not-json" = "ok"
  constructor(keys: TestKey[]) {
    this.keys = keys
  }
  fetch: typeof fetch = async () => {
    this.calls++
    if (this.mode === "throw") throw new Error("network down")
    if (this.mode === "500") return new Response("nope", { status: 500 })
    if (this.mode === "not-json") return new Response("<html>", { status: 200 })
    if (this.mode === "empty") return Response.json({ keys: [] })
    return Response.json({ keys: this.keys.map(jwk) })
  }
}

function setup(over: Partial<TrifoldTokenVerifierConfig> = {}, keys: TestKey[] = [newKey("k1")]) {
  const idp = new FakeIdp(keys)
  const clock = { t: T0 }
  const verifier = Effect.runSync(
    makeTrifoldTokenVerifier({
      issuer: ISSUER,
      audience: AUDIENCE,
      fetch: idp.fetch,
      now: () => clock.t,
      ...over,
    })
  )
  const verify = (token: string, options?: { requiredScopes?: string[] }) =>
    Effect.runPromise(verifier.verify(Redacted.make(token), options))
  const reject = (token: string, options?: { requiredScopes?: string[] }) =>
    Effect.runPromise(Effect.flip(verifier.verify(Redacted.make(token), options)))
  return { idp, clock, verifier, verify, reject, key: keys[0]! }
}

const reasonOf = (e: TokenVerificationError) => e.reason

// -----------------------------------------------------------------------------

describe("TrifoldTokenVerifier", () => {
  describe("accepts a good token", () => {
    test("returns the verified identity", async () => {
      const { verify, key } = setup()
      const v = await verify(sign(key, goodClaims()))
      expect(v.sub).toBe("user-1")
      expect(v.issuer).toBe(ISSUER)
      expect(v.audience).toEqual([AUDIENCE])
      expect(v.scopes).toEqual(["openid", "nostr:relay"])
      expect(v.nostrPubkey).toBe(PUBKEY)
      expect(v.clientId).toBe("relay-client")
      expect(v.kid).toBe("k1")
      expect(v.expiresAt).toBe(T0 + 300)
    })

    test("aud may be an array containing the audience", async () => {
      const { verify, key } = setup()
      const v = await verify(sign(key, goodClaims({ aud: ["https://other", AUDIENCE] })))
      expect(v.audience).toContain(AUDIENCE)
    })

    test("scope string and scopes array are both read", async () => {
      const { verify, key } = setup({ requiredScopes: ["nostr:relay", "nostr:sign"] })
      const v = await verify(sign(key, goodClaims({ scope: "nostr:relay", scopes: ["nostr:sign"] })))
      expect(v.scopes).toEqual(["nostr:relay", "nostr:sign"])
    })

    test("a token without nostr_pubkey still verifies and reports none", async () => {
      const { verify, key } = setup()
      const { nostr_pubkey: _drop, ...rest } = goodClaims()
      const v = await verify(sign(key, rest))
      expect(v.nostrPubkey).toBeUndefined()
    })

    test("works through the Layer and service tag", async () => {
      const idp = new FakeIdp([newKey("k1")])
      const program = Effect.gen(function* () {
        const svc = yield* TrifoldTokenVerifier
        return yield* svc.verify(Redacted.make(sign(idp.keys[0]!, goodClaims({ exp: Date.now() / 1000 + 300 }))))
      }).pipe(
        Effect.provide(TrifoldTokenVerifierLive({ issuer: ISSUER, audience: AUDIENCE, fetch: idp.fetch }))
      )
      expect((await Effect.runPromise(program)).sub).toBe("user-1")
    })
  })

  describe("rejects bad claims", () => {
    test("wrong audience", async () => {
      const { reject, key } = setup()
      expect(reasonOf(await reject(sign(key, goodClaims({ aud: "https://someone-else" }))))).toBe("bad_audience")
      expect(reasonOf(await reject(sign(key, goodClaims({ aud: [] }))))).toBe("bad_audience")
    })

    test("missing audience", async () => {
      const { reject, key } = setup()
      const { aud: _drop, ...rest } = goodClaims()
      expect(reasonOf(await reject(sign(key, rest)))).toBe("bad_audience")
    })

    test("wrong issuer, including a near miss", async () => {
      const { reject, key } = setup()
      expect(reasonOf(await reject(sign(key, goodClaims({ iss: "https://evil.example" }))))).toBe("bad_issuer")
      expect(reasonOf(await reject(sign(key, goodClaims({ iss: `${ISSUER}/` }))))).toBe("bad_issuer")
      expect(reasonOf(await reject(sign(key, goodClaims({ iss: `${ISSUER}/api/auth` }))))).toBe("bad_issuer")
    })

    test("expired, with the clock tolerance respected", async () => {
      const { reject, verify, clock, key } = setup({ clockToleranceSeconds: 5 })
      const tok = sign(key, goodClaims({ exp: T0 + 100 }))
      clock.t = T0 + 104
      await expect(verify(tok)).resolves.toBeDefined()
      clock.t = T0 + 105
      expect(reasonOf(await reject(tok))).toBe("expired")
      clock.t = T0 + 5000
      expect(reasonOf(await reject(tok))).toBe("expired")
    })

    test("zero tolerance rejects at the exact expiry second", async () => {
      const { reject, clock, key } = setup({ clockToleranceSeconds: 0 })
      clock.t = T0 + 100
      expect(reasonOf(await reject(sign(key, goodClaims({ exp: T0 + 100 }))))).toBe("expired")
    })

    test("missing or non-numeric exp", async () => {
      const { reject, key } = setup()
      const { exp: _drop, ...rest } = goodClaims()
      expect(reasonOf(await reject(sign(key, rest)))).toBe("missing_claim")
      expect(reasonOf(await reject(sign(key, goodClaims({ exp: "9999999999" }))))).toBe("missing_claim")
    })

    test("nbf in the future", async () => {
      const { reject, key } = setup({ clockToleranceSeconds: 5 })
      expect(reasonOf(await reject(sign(key, goodClaims({ nbf: T0 + 60 }))))).toBe("not_yet_valid")
    })

    test("missing sub", async () => {
      const { reject, key } = setup()
      const { sub: _drop, ...rest } = goodClaims()
      expect(reasonOf(await reject(sign(key, rest)))).toBe("missing_claim")
    })

    test("missing scope, from config and from the call", async () => {
      const a = setup({ requiredScopes: ["nostr:relay"] })
      expect(reasonOf(await a.reject(sign(a.key, goodClaims({ scope: "openid" }))))).toBe("missing_scope")
      const b = setup()
      const tok = sign(b.key, goodClaims({ scope: "openid nostr:relay" }))
      await expect(b.verify(tok, { requiredScopes: ["nostr:relay"] })).resolves.toBeDefined()
      expect(reasonOf(await b.reject(tok, { requiredScopes: ["nostr:sign"] }))).toBe("missing_scope")
    })

    test("a scope that is only a prefix of the required one does not match", async () => {
      const { reject, key } = setup({ requiredScopes: ["nostr:relay"] })
      expect(reasonOf(await reject(sign(key, goodClaims({ scope: "nostr:relay-admin" }))))).toBe("missing_scope")
    })

    test("a malformed nostr_pubkey is rejected, not ignored", async () => {
      const { reject, key } = setup()
      for (const bad of ["A".repeat(64), "a".repeat(63), "zz".repeat(32), 12, ""]) {
        expect(reasonOf(await reject(sign(key, goodClaims({ nostr_pubkey: bad }))))).toBe("invalid_claim")
      }
    })
  })

  describe("rejects bad signatures and headers", () => {
    test("payload tampered after signing", async () => {
      const { reject, key } = setup()
      const [h, , s] = sign(key, goodClaims()).split(".") as [string, string, string]
      const forged = `${h}.${b64(goodClaims({ sub: "admin" }))}.${s}`
      expect(reasonOf(await reject(forged))).toBe("bad_signature")
    })

    test("signed by a different key under a known kid", async () => {
      const { reject } = setup()
      const attacker = newKey("k1")
      expect(reasonOf(await reject(sign(attacker, goodClaims())))).toBe("bad_signature")
    })

    test("truncated, empty and wrong-length signatures", async () => {
      const { reject, key } = setup()
      const [h, p] = sign(key, goodClaims()).split(".") as [string, string, string]
      expect(reasonOf(await reject(`${h}.${p}.${base64urlnopad.encode(new Uint8Array(10))}`))).toBe("bad_signature")
      expect(reasonOf(await reject(`${h}.${p}.`))).toBe("malformed")
    })

    test("alg none, HS256, RS256 and a missing alg are refused before any key is fetched", async () => {
      const { reject, key, idp } = setup()
      for (const alg of ["none", "HS256", "RS256", "ES256", "eddsa", undefined]) {
        const h = b64({ alg, kid: key.kid })
        const tok = `${h}.${b64(goodClaims())}.${base64urlnopad.encode(new Uint8Array(64))}`
        expect(reasonOf(await reject(tok))).toBe("unsupported_alg")
      }
      expect(idp.calls).toBe(0)
    })

    test("crit headers and missing kid", async () => {
      const { reject, key } = setup()
      expect(reasonOf(await reject(sign(key, goodClaims(), { crit: ["exp"] })))).toBe("unsupported_alg")
      const h = b64({ alg: "EdDSA" })
      const p = b64(goodClaims())
      const sig = ed25519.sign(new TextEncoder().encode(`${h}.${p}`), key.priv)
      expect(reasonOf(await reject(`${h}.${p}.${base64urlnopad.encode(sig)}`))).toBe("malformed")
    })

    test("garbage, wrong segment count, padding and oversized tokens", async () => {
      const { reject } = setup()
      for (const t of ["", "abc", "a.b", "a.b.c.d", "...", "!!!.???.***"]) {
        expect(reasonOf(await reject(t))).toBe("malformed")
      }
      expect(reasonOf(await reject("a".repeat(9000)))).toBe("malformed")
    })

    test("errors never contain the token", async () => {
      const { reject, key } = setup()
      const tok = sign(key, goodClaims({ aud: "https://nope" }))
      const err = await reject(tok)
      expect(JSON.stringify(err)).not.toContain(tok)
      expect(err.message).not.toContain(tok.split(".")[1]!)
    })
  })

  describe("JWKS handling", () => {
    test("the JWKS is fetched once and cached across tokens", async () => {
      const { verify, key, idp } = setup()
      await verify(sign(key, goodClaims()))
      await verify(sign(key, goodClaims({ sub: "user-2" })))
      await verify(sign(key, goodClaims({ sub: "user-3" })))
      expect(idp.calls).toBe(1)
    })

    test("a burst of first requests shares one fetch", async () => {
      const { verify, key, idp } = setup()
      const tokens = Array.from({ length: 50 }, (_, i) => sign(key, goodClaims({ sub: `u${i}` })))
      const results = await Promise.all(tokens.map((t) => verify(t)))
      expect(results).toHaveLength(50)
      expect(idp.calls).toBe(1)
    })

    test("rotation: a new kid is picked up by a refetch once the minimum interval has passed", async () => {
      const k1 = newKey("k1")
      const { verify, reject, idp, clock } = setup({ jwksMinRefetchSeconds: 30 }, [k1])
      await verify(sign(k1, goodClaims()))
      const k2 = newKey("k2")
      idp.keys = [k1, k2]
      // too soon after the last fetch: refused without another fetch
      clock.t = T0 + 5
      expect(reasonOf(await reject(sign(k2, goodClaims({ exp: T0 + 900 }))))).toBe("unknown_kid")
      expect(idp.calls).toBe(1)
      // after the interval it refetches and accepts
      clock.t = T0 + 31
      await expect(verify(sign(k2, goodClaims({ exp: T0 + 900 })))).resolves.toBeDefined()
      expect(idp.calls).toBe(2)
    })

    test("random unknown kids cannot cause a fetch per request", async () => {
      const { reject, key, idp, clock } = setup({ jwksMinRefetchSeconds: 30 })
      await Effect.runPromise(Effect.void)
      await reject(sign(newKey("x0"), goodClaims()))
      const before = idp.calls
      for (let i = 1; i <= 25; i++) {
        clock.t = T0 + i
        await reject(sign(newKey(`x${i}`), goodClaims()))
      }
      expect(idp.calls - before).toBeLessThanOrEqual(1)
      expect(key).toBeDefined()
    })

    test("a key removed by the IdP stops working after the next refetch", async () => {
      const k1 = newKey("k1")
      const k2 = newKey("k2")
      const { verify, reject, idp, clock } = setup({ jwksTtlSeconds: 300, jwksMinRefetchSeconds: 30 }, [k1, k2])
      await verify(sign(k1, goodClaims({ exp: T0 + 2000 })))
      idp.keys = [k2]
      clock.t = T0 + 301
      await verify(sign(k2, goodClaims({ exp: T0 + 2000 })))
      expect(reasonOf(await reject(sign(k1, goodClaims({ exp: T0 + 2000 }))))).toBe("unknown_kid")
    })

    test("fails closed when the IdP is down and nothing is cached", async () => {
      for (const mode of ["throw", "500", "empty", "not-json"] as const) {
        const { reject, key, idp } = setup()
        idp.mode = mode
        expect(reasonOf(await reject(sign(key, goodClaims())))).toBe("jwks_unavailable")
      }
    })

    test("keys that are not Ed25519 OKP are ignored, and an all-unusable JWKS fails closed", async () => {
      const key = newKey("k1")
      const f: typeof fetch = async () =>
        Response.json({
          keys: [
            { kty: "RSA", kid: "k1", n: "AQAB", e: "AQAB" },
            { kty: "OKP", crv: "Ed448", kid: "k1", x: "AAAA" },
            { kty: "OKP", crv: "Ed25519", kid: "k1", x: "AAAA" },
            { kty: "OKP", crv: "Ed25519", x: base64urlnopad.encode(key.pub) },
          ],
        })
      const { reject } = setup({ fetch: f }, [key])
      expect(reasonOf(await reject(sign(key, goodClaims())))).toBe("jwks_unavailable")
    })

    test("an unusable key is skipped while a usable one in the same JWKS still works", async () => {
      const key = newKey("k1")
      const f: typeof fetch = async () =>
        Response.json({ keys: [{ kty: "RSA", kid: "r1", n: "AQAB", e: "AQAB" }, jwk(key)] })
      const { verify } = setup({ fetch: f }, [key])
      await expect(verify(sign(key, goodClaims()))).resolves.toBeDefined()
    })

    test("a stale JWKS is used when the refetch fails, within the stale window", async () => {
      const { verify, key, idp, clock } = setup({ jwksTtlSeconds: 300, jwksMaxStaleSeconds: 3600, jwksMinRefetchSeconds: 30 })
      await verify(sign(key, goodClaims({ exp: T0 + 100_000 })))
      idp.mode = "throw"
      clock.t = T0 + 600
      await expect(verify(sign(key, goodClaims({ exp: T0 + 100_000 })))).resolves.toBeDefined()
    })

    test("a JWKS older than the stale window is not used when the refetch fails", async () => {
      const { verify, reject, key, idp, clock } = setup({ jwksTtlSeconds: 300, jwksMaxStaleSeconds: 3600, jwksMinRefetchSeconds: 30 })
      await verify(sign(key, goodClaims({ exp: T0 + 100_000 })))
      idp.mode = "throw"
      clock.t = T0 + 4000
      expect(reasonOf(await reject(sign(key, goodClaims({ exp: T0 + 100_000 }))))).toBe("jwks_unavailable")
    })

    test("a dead IdP with a stale cache is not hammered", async () => {
      const { verify, key, idp, clock } = setup({ jwksTtlSeconds: 300, jwksMaxStaleSeconds: 3600, jwksMinRefetchSeconds: 30 })
      await verify(sign(key, goodClaims({ exp: T0 + 100_000 })))
      idp.mode = "throw"
      clock.t = T0 + 400
      for (let i = 0; i < 20; i++) await verify(sign(key, goodClaims({ exp: T0 + 100_000 })))
      expect(idp.calls).toBeLessThanOrEqual(2)
    })

    test("recovers once the IdP is back", async () => {
      const { verify, key, idp, clock } = setup({ jwksMinRefetchSeconds: 30 })
      idp.mode = "500"
      await expect(verify(sign(key, goodClaims({ exp: T0 + 1000 })))).rejects.toBeDefined()
      idp.mode = "ok"
      clock.t = T0 + 31
      await expect(verify(sign(key, goodClaims({ exp: T0 + 1000 })))).resolves.toBeDefined()
    })

    test("the JWKS request does not follow redirects and is bound to the configured URI", async () => {
      let seen: { url: string; init: RequestInit | undefined } | undefined
      const key = newKey("k1")
      const f: typeof fetch = async (url, init) => {
        seen = { url: String(url), init }
        return Response.json({ keys: [jwk(key)] })
      }
      const { verify } = setup({ fetch: f })
      await verify(sign(key, goodClaims()))
      expect(seen?.url).toBe(`${ISSUER}/api/auth/jwks`)
      expect(seen?.init?.redirect).toBe("error")
    })
  })

  describe("configuration", () => {
    test("jwksUri must be https, or http on a loopback host", async () => {
      const bad = makeTrifoldTokenVerifier({ issuer: ISSUER, audience: AUDIENCE, jwksUri: "http://evil.example/jwks" })
      expect(reasonOf(await Effect.runPromise(Effect.flip(bad)))).toBe("invalid_config")
      const ok = makeTrifoldTokenVerifier({
        issuer: "http://localhost:1370",
        audience: AUDIENCE,
        fetch: new FakeIdp([]).fetch,
      })
      await expect(Effect.runPromise(ok)).resolves.toBeDefined()
    })

    test("rejects an empty issuer or audience and an invalid URL", async () => {
      for (const cfg of [
        { issuer: "", audience: AUDIENCE },
        { issuer: ISSUER, audience: "" },
        { issuer: ISSUER, audience: AUDIENCE, jwksUri: "not a url" },
      ]) {
        expect(reasonOf(await Effect.runPromise(Effect.flip(makeTrifoldTokenVerifier(cfg))))).toBe("invalid_config")
      }
    })

    test("a custom jwksUri is used", async () => {
      let url = ""
      const key = newKey("k1")
      const f: typeof fetch = async (u) => {
        url = String(u)
        return Response.json({ keys: [jwk(key)] })
      }
      const { verify } = setup({ fetch: f, jwksUri: "https://keys.example/jwks.json" })
      await verify(sign(key, goodClaims()))
      expect(url).toBe("https://keys.example/jwks.json")
    })
  })
})
