/**
 * TrifoldTokenVerifier
 *
 * Verifies OAuth access tokens issued by the Trifold identity provider
 * (auth.trifold.app: Better Auth oauth-provider, EdDSA JWTs, issuer is the bare
 * origin, JWKS under `/api/auth/jwks`). Used by the relay to bind a Nostr
 * pubkey to a Trifold login (NIP-42 AUTH plus an access token) and by any
 * resource server that trusts the IdP.
 *
 * What it checks, in this order:
 *   1. Token shape and size, header `alg` is exactly `EdDSA` (so `none`, HS256
 *      and RS256 confusion are rejected before any key is looked up), no `crit`.
 *   2. Signature against the issuer's JWKS, selected by `kid` (Ed25519, strict).
 *   3. `iss` equals the configured issuer exactly, `aud` contains the configured
 *      audience, `exp` is present and not passed, `nbf` has been reached.
 *   4. `sub` is present, and every required scope is granted.
 *
 * Fails closed: with no usable JWKS the answer is always a failure, never a pass.
 * The token is a `Redacted` value and never appears in an error message.
 * Nothing here imports a platform API beyond `fetch`, which is injectable.
 *
 * Claim names follow docs/design/nostr-signing.md in the trifoldrm repo:
 * `scope` (space separated string) and `scopes` (array) are both read,
 * `nostr_pubkey` is lowercase hex and is present only when a `nostr:*` scope
 * was granted and the user registered a key. `auth_time`, `amr` and `acr` are
 * surfaced when present but nothing here depends on them.
 */
import { Context, Effect, Layer, Redacted, Schema } from "effect"
import { ed25519 } from "@noble/curves/ed25519"
import { base64urlnopad } from "@scure/base"

// =============================================================================
// Errors
// =============================================================================

export class TokenVerificationError extends Schema.TaggedErrorClass<TokenVerificationError>()(
  "TokenVerificationError",
  {
    reason: Schema.Literals([
      "invalid_config",
      "malformed",
      "unsupported_alg",
      "unknown_kid",
      "bad_signature",
      "bad_issuer",
      "bad_audience",
      "expired",
      "not_yet_valid",
      "missing_scope",
      "missing_claim",
      "invalid_claim",
      "jwks_unavailable",
      "invalid_jwks",
    ]),
    message: Schema.String,
  }
) {}

const fail = (reason: TokenVerificationError["reason"], message: string) =>
  Effect.fail(new TokenVerificationError({ reason, message }))

// =============================================================================
// Config and result types
// =============================================================================

export interface TrifoldTokenVerifierConfig {
  /** Expected `iss`, compared exactly. Production: `https://auth.trifold.app`. */
  readonly issuer: string
  /** Expected audience (the RFC 8707 `resource`), e.g. the relay's resource URL. */
  readonly audience: string
  /** Scopes every verified token must carry. Default none. */
  readonly requiredScopes?: ReadonlyArray<string>
  /** Default `${issuer}/api/auth/jwks`. Must be https, or http on a loopback host. */
  readonly jwksUri?: string
  /** Clock skew allowed on `exp` and `nbf`, in seconds. Default 5. */
  readonly clockToleranceSeconds?: number
  /** How long a fetched JWKS is trusted before a refetch, in seconds. Default 300. */
  readonly jwksTtlSeconds?: number
  /** Minimum gap between JWKS fetches, in seconds. Bounds fetches an unknown `kid` can cause. Default 30. */
  readonly jwksMinRefetchSeconds?: number
  /** How long an expired JWKS may still be used when a refetch fails, in seconds. Default 3600. */
  readonly jwksMaxStaleSeconds?: number
  /** JWKS fetch timeout in milliseconds. Default 5000. */
  readonly fetchTimeoutMs?: number
  /** Injectable fetch, for tests and non-global runtimes. Default `globalThis.fetch`. */
  readonly fetch?: typeof fetch
  /** Injectable clock returning unix seconds. Default `Date.now() / 1000`. */
  readonly now?: () => number
}

export interface VerifyOptions {
  /** Extra scopes required for this call, added to the configured ones. */
  readonly requiredScopes?: ReadonlyArray<string>
}

export interface VerifiedToken {
  readonly sub: string
  readonly issuer: string
  readonly audience: ReadonlyArray<string>
  readonly scopes: ReadonlyArray<string>
  readonly expiresAt: number
  readonly kid: string
  /** Lowercase hex pubkey bound to this login, when the token carries one. */
  readonly nostrPubkey?: string
  /** OAuth client the token was issued to (`azp`, else `client_id`). */
  readonly clientId?: string
  readonly authTime?: number
  readonly amr?: ReadonlyArray<string>
  readonly acr?: string
}

export interface TrifoldTokenVerifier {
  readonly _tag: "TrifoldTokenVerifier"
  readonly verify: (
    token: Redacted.Redacted<string>,
    options?: VerifyOptions
  ) => Effect.Effect<VerifiedToken, TokenVerificationError>
}

export const TrifoldTokenVerifier = Context.Service<TrifoldTokenVerifier>("TrifoldTokenVerifier")

// =============================================================================
// Helpers
// =============================================================================

const MAX_TOKEN_CHARS = 8192
const MAX_JWKS_BYTES = 64 * 1024
const HEX64 = /^[0-9a-f]{64}$/

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)

const decodeJson = (segment: string): Json | undefined => {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64urlnopad.decode(segment)))
    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const parseUrl = (value: string): URL | undefined => {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

const isLoopback = (host: string): boolean =>
  host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1"

const stringArray = (v: unknown): ReadonlyArray<string> | undefined =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as ReadonlyArray<string>) : undefined

/** Read Ed25519 public keys out of a JWKS document, keyed by `kid`. Unusable keys are skipped. */
const parseJwks = (doc: unknown): Map<string, Uint8Array> => {
  const out = new Map<string, Uint8Array>()
  if (!isObject(doc) || !Array.isArray(doc.keys)) return out
  for (const k of doc.keys) {
    if (!isObject(k)) continue
    if (k.kty !== "OKP" || k.crv !== "Ed25519") continue
    if (typeof k.kid !== "string" || k.kid === "" || typeof k.x !== "string") continue
    if (k.use !== undefined && k.use !== "sig") continue
    if (k.alg !== undefined && k.alg !== "EdDSA") continue
    try {
      const x = base64urlnopad.decode(k.x)
      if (x.length === 32) out.set(k.kid, x)
    } catch {
      // not a key we can use
    }
  }
  return out
}

const decodeSignature = (segment: string): Uint8Array | undefined => {
  try {
    return base64urlnopad.decode(segment)
  } catch {
    return undefined
  }
}

const signatureVerifies = (signature: Uint8Array, signingInput: string, publicKey: Uint8Array): boolean => {
  try {
    return (
      signature.length === 64 &&
      ed25519.verify(signature, new TextEncoder().encode(signingInput), publicKey, { zip215: false })
    )
  } catch {
    return false
  }
}

interface KeyCache {
  readonly keys: Map<string, Uint8Array>
  readonly fetchedAt: number
}

// =============================================================================
// Implementation
// =============================================================================

export const makeTrifoldTokenVerifier = (
  config: TrifoldTokenVerifierConfig
): Effect.Effect<TrifoldTokenVerifier, TokenVerificationError> =>
  Effect.gen(function* () {
    if (config.issuer === "" || config.audience === "") {
      return yield* fail("invalid_config", "issuer and audience must be non-empty")
    }
    const issuer = config.issuer
    const audience = config.audience
    const jwksUri = config.jwksUri ?? `${issuer.replace(/\/+$/, "")}/api/auth/jwks`
    const url = parseUrl(jwksUri)
    if (url === undefined) return yield* fail("invalid_config", "jwksUri is not a valid URL")
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
      return yield* fail("invalid_config", "jwksUri must be https (http is allowed only on a loopback host)")
    }
    const doFetch = config.fetch ?? globalThis.fetch
    if (typeof doFetch !== "function") {
      return yield* fail("invalid_config", "no fetch available; pass config.fetch")
    }

    const tolerance = config.clockToleranceSeconds ?? 5
    const ttl = config.jwksTtlSeconds ?? 300
    const minRefetch = config.jwksMinRefetchSeconds ?? 30
    const maxStale = config.jwksMaxStaleSeconds ?? 3600
    const timeoutMs = config.fetchTimeoutMs ?? 5000
    const clock = config.now ?? (() => Date.now() / 1000)
    const baseScopes = config.requiredScopes ?? []

    let cache: KeyCache | null = null
    let lastAttempt = Number.NEGATIVE_INFINITY
    let inflight: Promise<boolean> | null = null

    /** One JWKS fetch at a time. Resolves true when `cache` was replaced; never rejects. */
    const refresh = (): Promise<boolean> => {
      if (inflight) return inflight
      lastAttempt = clock()
      inflight = (async () => {
        try {
          const res = await doFetch(jwksUri, {
            headers: { accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs),
          })
          if (!res.ok) return false
          const text = await res.text()
          if (text.length > MAX_JWKS_BYTES) return false
          const keys = parseJwks(JSON.parse(text))
          if (keys.size === 0) return false
          cache = { keys, fetchedAt: clock() }
          return true
        } catch {
          return false
        } finally {
          inflight = null
        }
      })()
      return inflight
    }

    const findKey = (kid: string): Effect.Effect<Uint8Array, TokenVerificationError> =>
      Effect.gen(function* () {
        const now = clock()
        const fresh = cache !== null && now - cache.fetchedAt < ttl
        if (fresh) {
          const hit = cache!.keys.get(kid)
          if (hit) return hit
        }
        // A fetch already in flight is joined, never rate limited: a burst of first requests all wait for it.
        // Otherwise fetches are at least minRefetch apart, so an unknown kid or a dead IdP cannot cause a fetch per request.
        if (inflight === null && now - lastAttempt < minRefetch) {
          if (cache !== null && now - cache.fetchedAt < maxStale) {
            const known = cache.keys.get(kid)
            if (known) return known
            return yield* fail("unknown_kid", "no key with this kid in the issuer's JWKS")
          }
          return yield* fail("jwks_unavailable", "issuer JWKS is unavailable")
        }

        const ok = yield* Effect.promise(refresh)
        const current = cache as KeyCache | null
        if (!ok) {
          // Refetch failed. A stale JWKS may still be used for a while, but never a missing one.
          if (current !== null && clock() - current.fetchedAt < maxStale) {
            const stale = current.keys.get(kid)
            if (stale) return stale
            return yield* fail("unknown_kid", "no key with this kid in the issuer's JWKS")
          }
          return yield* fail("jwks_unavailable", "issuer JWKS is unavailable")
        }
        const key = current?.keys.get(kid)
        return key ?? (yield* fail("unknown_kid", "no key with this kid in the issuer's JWKS"))
      })

    const verify: TrifoldTokenVerifier["verify"] = (redacted, options) =>
      Effect.gen(function* () {
        const raw = Redacted.value(redacted)
        if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_TOKEN_CHARS) {
          return yield* fail("malformed", "token is empty or too large")
        }
        const parts = raw.split(".")
        if (parts.length !== 3 || parts.some((p) => p === "")) {
          return yield* fail("malformed", "token is not a compact JWS")
        }
        const [h, p, s] = parts as [string, string, string]

        const header = decodeJson(h)
        if (!header) return yield* fail("malformed", "token header is not valid JSON")
        if (header.alg !== "EdDSA") return yield* fail("unsupported_alg", "token alg must be EdDSA")
        if (header.crit !== undefined) return yield* fail("unsupported_alg", "critical header parameters are not supported")
        if (typeof header.kid !== "string" || header.kid === "") {
          return yield* fail("malformed", "token header has no kid")
        }
        const kid = header.kid

        const publicKey = yield* findKey(kid)

        const signature = decodeSignature(s)
        if (signature === undefined) return yield* fail("malformed", "token signature is not base64url")
        if (!signatureVerifies(signature, `${h}.${p}`, publicKey)) {
          return yield* fail("bad_signature", "token signature does not verify")
        }

        const claims = decodeJson(p)
        if (!claims) return yield* fail("malformed", "token payload is not valid JSON")

        const now = clock()

        if (claims.iss !== issuer) return yield* fail("bad_issuer", "token issuer is not trusted")

        const aud = typeof claims.aud === "string" ? [claims.aud] : stringArray(claims.aud)
        if (!aud) return yield* fail("bad_audience", "token has no usable aud")
        if (!aud.includes(audience)) return yield* fail("bad_audience", "token was not issued for this audience")

        if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
          return yield* fail("missing_claim", "token has no exp")
        }
        if (now >= claims.exp + tolerance) return yield* fail("expired", "token has expired")
        if (claims.nbf !== undefined) {
          if (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf)) {
            return yield* fail("invalid_claim", "nbf is not a number")
          }
          if (now + tolerance < claims.nbf) return yield* fail("not_yet_valid", "token is not valid yet")
        }

        if (typeof claims.sub !== "string" || claims.sub === "") {
          return yield* fail("missing_claim", "token has no sub")
        }

        const granted = new Set<string>()
        if (claims.scope !== undefined) {
          if (typeof claims.scope !== "string") return yield* fail("invalid_claim", "scope is not a string")
          for (const sc of claims.scope.split(/\s+/)) if (sc !== "") granted.add(sc)
        }
        if (claims.scopes !== undefined) {
          const list = stringArray(claims.scopes)
          if (!list) return yield* fail("invalid_claim", "scopes is not an array of strings")
          for (const sc of list) granted.add(sc)
        }
        for (const need of [...baseScopes, ...(options?.requiredScopes ?? [])]) {
          if (!granted.has(need)) return yield* fail("missing_scope", `token is missing required scope ${need}`)
        }

        let nostrPubkey: string | undefined
        if (claims.nostr_pubkey !== undefined) {
          if (typeof claims.nostr_pubkey !== "string" || !HEX64.test(claims.nostr_pubkey)) {
            return yield* fail("invalid_claim", "nostr_pubkey is not 64 lowercase hex characters")
          }
          nostrPubkey = claims.nostr_pubkey
        }

        const clientId =
          typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? claims.client_id : undefined
        const amr = stringArray(claims.amr)

        const verified: VerifiedToken = {
          sub: claims.sub,
          issuer,
          audience: aud,
          scopes: [...granted],
          expiresAt: claims.exp,
          kid,
          ...(nostrPubkey !== undefined ? { nostrPubkey } : {}),
          ...(clientId !== undefined ? { clientId } : {}),
          ...(typeof claims.auth_time === "number" ? { authTime: claims.auth_time } : {}),
          ...(amr !== undefined ? { amr } : {}),
          ...(typeof claims.acr === "string" ? { acr: claims.acr } : {}),
        }
        return verified
      })

    return { _tag: "TrifoldTokenVerifier" as const, verify } satisfies TrifoldTokenVerifier
  })

// =============================================================================
// Layer
// =============================================================================

export const TrifoldTokenVerifierLive = (config: TrifoldTokenVerifierConfig) =>
  Layer.effect(TrifoldTokenVerifier, makeTrifoldTokenVerifier(config))
