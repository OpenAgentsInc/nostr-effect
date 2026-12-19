/**
 * Test double for the Trifold identity provider: Ed25519 signing keys, a JWKS
 * `fetch`, and access-token minting. Used to exercise TrifoldTokenVerifier and
 * the relay's Trifold NIP-42 binding without a network.
 */
import { ed25519 } from "@noble/curves/ed25519"
import { schnorr } from "@noble/curves/secp256k1"
import { bytesToHex, hexToBytes } from "@noble/hashes/utils"
import { base64urlnopad } from "@scure/base"

export const TEST_ISSUER = "https://auth.trifold.app"
export const TEST_AUDIENCE = "https://relay.example"

export interface TestIdpKey {
  readonly kid: string
  readonly priv: Uint8Array
  readonly pub: Uint8Array
}

export const newIdpKey = (kid: string): TestIdpKey => {
  const priv = ed25519.utils.randomPrivateKey()
  return { kid, priv, pub: ed25519.getPublicKey(priv) }
}

export const jwkOf = (k: TestIdpKey) => ({
  kty: "OKP",
  crv: "Ed25519",
  alg: "EdDSA",
  use: "sig",
  kid: k.kid,
  x: base64urlnopad.encode(k.pub),
})

const b64 = (v: unknown) => base64urlnopad.encode(new TextEncoder().encode(JSON.stringify(v)))

/** Sign a compact EdDSA JWT. */
export function signAccessToken(
  key: TestIdpKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {}
): string {
  const h = b64({ alg: "EdDSA", typ: "JWT", kid: key.kid, ...header })
  const p = b64(claims)
  const sig = ed25519.sign(new TextEncoder().encode(`${h}.${p}`), key.priv)
  return `${h}.${p}.${base64urlnopad.encode(sig)}`
}

/** Claims of a good relay access token, expiring `ttlSeconds` from now. */
export const goodAccessClaims = (
  nostrPubkey: string | undefined,
  over: Record<string, unknown> = {},
  ttlSeconds = 300
): Record<string, unknown> => {
  const now = Math.floor(Date.now() / 1000)
  return {
    iss: TEST_ISSUER,
    sub: "user-1",
    aud: TEST_AUDIENCE,
    iat: now,
    exp: now + ttlSeconds,
    scope: "openid nostr:relay",
    azp: "relay-client",
    ...(nostrPubkey !== undefined ? { nostr_pubkey: nostrPubkey } : {}),
    ...over,
  }
}

/** A `fetch` that serves the JWKS for the given keys and counts calls. */
export const fakeJwksFetch = (keys: readonly TestIdpKey[]) => {
  const state = { calls: 0 }
  const fetchFn: typeof fetch = async () => {
    state.calls++
    return Response.json({ keys: keys.map(jwkOf) })
  }
  return { fetch: fetchFn, state }
}

/** A throwaway Nostr identity: hex secret key and its x-only pubkey. */
export const newNostrIdentity = () => {
  const sk = bytesToHex(schnorr.utils.randomPrivateKey())
  return { sk, pk: bytesToHex(schnorr.getPublicKey(hexToBytes(sk))) }
}
