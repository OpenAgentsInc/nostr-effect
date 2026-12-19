/**
 * NIP-49: Private Key Encryption Tests
 */
import { describe, test, expect } from "vite-plus/test"
import { decrypt, decryptAsync, encrypt, encryptAsync, MAX_LOG_N, type KeySecurityByte } from "./Nip49.js"
import { bytesToHex, hexToBytes } from "@noble/hashes/utils"
import { bech32 } from "@scure/base"

describe("NIP-49: Private Key Encryption", () => {
  describe("encrypt and decrypt", () => {
    test("should encrypt and decrypt with test vectors", () => {
      for (const [password, secret, logn, ksb, ncryptsec] of vectors) {
        const sec = hexToBytes(secret)
        const there = encrypt(sec, password, logn, ksb)
        const back = decrypt(there, password)
        const again = decrypt(ncryptsec, password)
        expect(back).toEqual(again)
        expect(again).toEqual(sec)
      }
    })

    test("should handle empty password", () => {
      const sec = hexToBytes("f7f2f77f98890885462764afb15b68eb5f69979c8046ecb08cad7c4ae6b221ab")
      const encrypted = encrypt(sec, "", 1, 0x00)
      const decrypted = decrypt(encrypted, "")
      expect(decrypted).toEqual(sec)
    })

    test("should handle unicode passwords", () => {
      const sec = hexToBytes("11b25a101667dd9208db93c0827c6bdad66729a5b521156a7e9d3b22b3ae8944")
      const password = "ÅΩẛ̣"
      const encrypted = encrypt(sec, password, 1, 0x01)
      const decrypted = decrypt(encrypted, password)
      expect(decrypted).toEqual(sec)
    })

    test("should throw on invalid bech32 string", () => {
      // "nsec1invalid" contains 'i' which is not a valid bech32 character
      expect(() => decrypt("nsec1invalid", "password")).toThrow("Unknown letter")
    })
  })

  describe("NIP-49 spec test data", () => {
    // Verbatim from the Decryption section of nips/49.md (password 'nostr', log_n 16).
    const SPEC_NCRYPTSEC =
      "ncryptsec1qgg9947rlpvqu76pj5ecreduf9jxhselq2nae2kghhvd5g7dgjtcxfqtd67p9m0w57lspw8gsq6yphnm8623nsl8xn9j4jdzz84zm3frztj3z7s35vpzmqf6ksu8r89qk5z2zxfmu5gv8th8wclt0h4p"
    const SPEC_SECRET = "3501454135014541350145413501453fefb02227e449e57cf4d3a3ce05378683"

    test("decrypts the spec's published vector", () => {
      expect(bytesToHex(decrypt(SPEC_NCRYPTSEC, "nostr"))).toBe(SPEC_SECRET)
    })

    test("decryptAsync agrees with decrypt on the spec vector", async () => {
      expect(bytesToHex(await decryptAsync(SPEC_NCRYPTSEC, "nostr"))).toBe(SPEC_SECRET)
    })

    test("the spec's NFKC example normalizes to the same key", () => {
      const sec = hexToBytes(SPEC_SECRET)
      const decomposed = "\u212B\u2126\u1E9B\u0323"
      const composed = "\u00C5\u03A9\u1E69"
      expect(decomposed).not.toBe(composed)
      const ncryptsec = encrypt(sec, decomposed, 1)
      expect(decrypt(ncryptsec, composed)).toEqual(sec)
    })

    test("output is 91 bytes before bech32, version 0x02", () => {
      const out = encrypt(hexToBytes(SPEC_SECRET), "pw", 1)
      const bytes = new Uint8Array(bech32.fromWords(bech32.decode(out as `${string}1${string}`, 5000).words))
      expect(bytes.length).toBe(91)
      expect(bytes[0]).toBe(0x02)
      expect(bytes[1]).toBe(1)
    })
  })

  describe("failure behaviour", () => {
    const sec = hexToBytes("f7f2f77f98890885462764afb15b68eb5f69979c8046ecb08cad7c4ae6b221ab")
    const good = encrypt(sec, "correct horse", 1)

    function mutate(ncryptsec: string, edit: (b: Uint8Array) => void): string {
      const b = new Uint8Array(bech32.fromWords(bech32.decode(ncryptsec as `${string}1${string}`, 5000).words))
      edit(b)
      return bech32.encode("ncryptsec", bech32.toWords(b), 5000)
    }

    test("a wrong password fails and never returns key bytes", () => {
      expect(() => decrypt(good, "correct horse battery")).toThrow()
    })

    test("a flipped ciphertext byte is rejected (AEAD)", () => {
      expect(() => decrypt(mutate(good, (b) => { b[60] = b[60]! ^ 0x01 }), "correct horse")).toThrow()
    })

    test("a changed key security byte is rejected (it is the AAD)", () => {
      const ksbIndex = 2 + 16 + 24
      expect(() => decrypt(mutate(good, (b) => { b[ksbIndex] = b[ksbIndex] === 0x01 ? 0x00 : 0x01 }), "correct horse")).toThrow()
    })

    test("rejects a wrong version byte", () => {
      expect(() => decrypt(mutate(good, (b) => { b[0] = 0x01 }), "correct horse")).toThrow("invalid version")
    })

    test("rejects a truncated payload", () => {
      const short = bech32.encode("ncryptsec", bech32.toWords(new Uint8Array([0x02, 1, 0, 0])), 5000)
      expect(() => decrypt(short, "correct horse")).toThrow("invalid ncryptsec length")
    })

    test("rejects an unknown key security byte", () => {
      const ksbIndex = 2 + 16 + 24
      expect(() => decrypt(mutate(good, (b) => { b[ksbIndex] = 0x07 }), "correct horse")).toThrow("key security byte")
    })

    test("rejects a wrong bech32 prefix", () => {
      const wrong = bech32.encode("nsec", bech32.toWords(new Uint8Array(91)), 5000)
      expect(() => decrypt(wrong, "x")).toThrow("invalid prefix")
    })

    test("rejects a hostile log_n before running scrypt", () => {
      const hostile = mutate(good, (b) => { b[1] = 40 })
      expect(() => decrypt(hostile, "correct horse")).toThrow("invalid log_n")
      expect(() => decrypt(mutate(good, (b) => { b[1] = MAX_LOG_N + 1 }), "correct horse")).toThrow("invalid log_n")
      expect(() => decrypt(mutate(good, (b) => { b[1] = 0 }), "correct horse")).toThrow("invalid log_n")
    })

    test("maxLogN lets a caller bound memory below the default", () => {
      const heavy = mutate(good, (b) => { b[1] = 20 })
      expect(() => decrypt(heavy, "correct horse", 18)).toThrow("invalid log_n")
    })

    test("encrypt rejects a secret that is not 32 bytes and an out-of-range log_n", () => {
      expect(() => encrypt(new Uint8Array(31), "pw", 1)).toThrow("secret key length")
      expect(() => encrypt(sec, "pw", 23)).toThrow("invalid log_n")
      expect(() => encrypt(sec, "pw", 0)).toThrow("invalid log_n")
    })

    test("two encryptions of one key differ (random salt and nonce)", () => {
      expect(encrypt(sec, "pw", 1)).not.toBe(encrypt(sec, "pw", 1))
    })
  })

  describe("async variants", () => {
    test("encryptAsync round-trips through decrypt and decryptAsync", async () => {
      const sec = hexToBytes("11b25a101667dd9208db93c0827c6bdad66729a5b521156a7e9d3b22b3ae8944")
      const ncryptsec = await encryptAsync(sec, "pw", 2, 0x01)
      expect(decrypt(ncryptsec, "pw")).toEqual(sec)
      expect(await decryptAsync(ncryptsec, "pw")).toEqual(sec)
    })

    test("decryptAsync rejects a wrong password", async () => {
      const ncryptsec = await encryptAsync(new Uint8Array(32).fill(7), "pw", 1)
      await expect(decryptAsync(ncryptsec, "nope")).rejects.toThrow()
    })
  })
})

// Test vectors from nostr-tools
const vectors: [string, string, number, KeySecurityByte, string][] = [
  [
    ".ksjabdk.aselqwe",
    "14c226dbdd865d5e1645e72c7470fd0a17feb42cc87b750bab6538171b3a3f8a",
    1,
    0x00,
    "ncryptsec1qgqeya6cggg2chdaf48s9evsr0czq3dw059t2khf5nvmq03yeckywqmspcc037l9ajjsq2p08480afuc5hq2zq3rtt454c2epjqxcxll0eff3u7ln2t349t7rc04029q63u28mkeuj4tdazsqqk6p5ky",
  ],
  [
    "skjdaklrnçurbç l",
    "f7f2f77f98890885462764afb15b68eb5f69979c8046ecb08cad7c4ae6b221ab",
    2,
    0x01,
    "ncryptsec1qgp86t7az0u5w0wp8nrjnxu9xhullqt39wvfsljz8289gyxg0thrlzv3k40dsqu32vcqza3m7srzm27mkg929gmv6hv5ctay59jf0h8vsj5pjmylvupkdtvy7fy88et3fhe6m3d84t9m8j2umq0j75lw",
  ],
  [
    "777z7z7z7z7z7z7z",
    "11b25a101667dd9208db93c0827c6bdad66729a5b521156a7e9d3b22b3ae8944",
    3,
    0x02,
    "ncryptsec1qgpc7jmmzmds376r8slazywlagrm5eerlrx7njnjenweggq2atjl0h9vmpk8f9gad0tqy3pwch8e49kyj5qtehp4mjwpzlshx5f5cce8feukst08w52zf4a7gssdqvt3eselup7x4zzezlme3ydxpjaf",
  ],
]
