/**
 * NIP-49: Private Key Encryption
 * https://github.com/nostr-protocol/nips/blob/master/49.md
 *
 * Encrypted private key format (ncryptsec)
 *
 * Layout before bech32 (91 bytes):
 *   version(1)=0x02 | log_n(1) | salt(16) | nonce(24) | key_security_byte(1) | ciphertext(32 + 16 tag)
 */
import { scrypt, scryptAsync } from "@noble/hashes/scrypt"
import { xchacha20poly1305 } from "@noble/ciphers/chacha"
import { concatBytes, randomBytes } from "@noble/hashes/utils"
import { bech32 } from "@scure/base"

const BECH32_MAX_SIZE = 5000

const VERSION = 0x02
const SALT_LEN = 16
const NONCE_LEN = 24
const KEY_LEN = 32
const TAG_LEN = 16
const PAYLOAD_LEN = 1 + 1 + SALT_LEN + NONCE_LEN + 1 + KEY_LEN + TAG_LEN // 91

/**
 * Upper bound for `log_n` accepted by `decrypt`. The spec's table stops at 22
 * (4 GiB). An `ncryptsec` is untrusted input (it may come from a server or a
 * pasted string), so an unbounded `log_n` would let it demand arbitrary memory.
 */
export const MAX_LOG_N = 22

/** Key security byte options */
export type KeySecurityByte = 0x00 | 0x01 | 0x02

function deriveParams(logn: number) {
  return { N: 2 ** logn, r: 8, p: 1, dkLen: KEY_LEN } as const
}

function assertLogN(logn: number, max: number): void {
  if (!Number.isInteger(logn) || logn < 1 || logn > max) {
    throw new Error(`invalid log_n ${logn}, expected an integer from 1 to ${max}`)
  }
}

function assertSecret(sec: Uint8Array): void {
  if (sec.length !== KEY_LEN) {
    throw new Error(`invalid secret key length ${sec.length}, expected ${KEY_LEN}`)
  }
}

function seal(
  sec: Uint8Array,
  key: Uint8Array,
  logn: number,
  salt: Uint8Array,
  ksb: KeySecurityByte
): string {
  const nonce = randomBytes(NONCE_LEN)
  const aad = Uint8Array.from([ksb])
  const ciphertext = xchacha20poly1305(key, nonce, aad).encrypt(sec)
  key.fill(0)
  const b = concatBytes(
    Uint8Array.from([VERSION]),
    Uint8Array.from([logn]),
    salt,
    nonce,
    aad,
    ciphertext
  )
  return encodeBytes("ncryptsec", b)
}

interface Parsed {
  readonly logn: number
  readonly salt: Uint8Array
  readonly nonce: Uint8Array
  readonly aad: Uint8Array
  readonly ciphertext: Uint8Array
}

function parse(ncryptsec: string, maxLogN: number): Parsed {
  const decoded = bech32.decode(ncryptsec as `${string}1${string}`, BECH32_MAX_SIZE)
  if (decoded.prefix !== "ncryptsec") {
    throw new Error(`invalid prefix ${decoded.prefix}, expected 'ncryptsec'`)
  }
  const b = new Uint8Array(bech32.fromWords(decoded.words))

  if (b[0] !== VERSION) {
    throw new Error(`invalid version ${b[0]}, expected 0x02`)
  }
  if (b.length !== PAYLOAD_LEN) {
    throw new Error(`invalid ncryptsec length ${b.length}, expected ${PAYLOAD_LEN}`)
  }
  const logn = b[1]!
  assertLogN(logn, maxLogN)

  const ksbOffset = 2 + SALT_LEN + NONCE_LEN
  const ksb = b[ksbOffset]!
  if (ksb > 0x02) {
    throw new Error(`invalid key security byte ${ksb}, expected 0x00, 0x01 or 0x02`)
  }

  return {
    logn,
    salt: b.slice(2, 2 + SALT_LEN),
    nonce: b.slice(2 + SALT_LEN, ksbOffset),
    aad: Uint8Array.from([ksb]),
    ciphertext: b.slice(ksbOffset + 1),
  }
}

function open(p: Parsed, key: Uint8Array): Uint8Array {
  try {
    return xchacha20poly1305(key, p.nonce, p.aad).decrypt(p.ciphertext)
  } finally {
    key.fill(0)
  }
}

/**
 * Encrypt a private key with a password
 * @param sec - The 32-byte secret key
 * @param password - The password to encrypt with
 * @param logn - Log2 of the scrypt N parameter (default: 16)
 * @param ksb - Key security byte (default: 0x02)
 * @returns ncryptsec bech32-encoded string
 */
export function encrypt(
  sec: Uint8Array,
  password: string,
  logn: number = 16,
  ksb: KeySecurityByte = 0x02
): string {
  assertSecret(sec)
  assertLogN(logn, MAX_LOG_N)
  const salt = randomBytes(SALT_LEN)
  const key = scrypt(password.normalize("NFKC"), salt, deriveParams(logn))
  return seal(sec, key, logn, salt, ksb)
}

/**
 * Decrypt an ncryptsec-encoded private key
 * @param ncryptsec - The ncryptsec bech32-encoded string
 * @param password - The password to decrypt with
 * @param maxLogN - Highest `log_n` to accept (default: {@link MAX_LOG_N}); lower it to bound memory
 * @returns The 32-byte secret key
 * @throws on a malformed blob, a `log_n` above `maxLogN`, or a wrong password
 */
export function decrypt(ncryptsec: string, password: string, maxLogN: number = MAX_LOG_N): Uint8Array {
  const p = parse(ncryptsec, maxLogN)
  const key = scrypt(password.normalize("NFKC"), p.salt, deriveParams(p.logn))
  return open(p, key)
}

/**
 * Like {@link encrypt}, but yields to the event loop while scrypt runs so a
 * browser unlock page stays responsive.
 */
export async function encryptAsync(
  sec: Uint8Array,
  password: string,
  logn: number = 16,
  ksb: KeySecurityByte = 0x02
): Promise<string> {
  assertSecret(sec)
  assertLogN(logn, MAX_LOG_N)
  const salt = randomBytes(SALT_LEN)
  const key = await scryptAsync(password.normalize("NFKC"), salt, deriveParams(logn))
  return seal(sec, key, logn, salt, ksb)
}

/** Like {@link decrypt}, but yields to the event loop while scrypt runs. */
export async function decryptAsync(
  ncryptsec: string,
  password: string,
  maxLogN: number = MAX_LOG_N
): Promise<Uint8Array> {
  const p = parse(ncryptsec, maxLogN)
  const key = await scryptAsync(password.normalize("NFKC"), p.salt, deriveParams(p.logn))
  return open(p, key)
}

/**
 * Encode bytes to bech32
 */
function encodeBytes(prefix: string, data: Uint8Array): string {
  const words = bech32.toWords(data)
  return bech32.encode(prefix, words, BECH32_MAX_SIZE)
}
