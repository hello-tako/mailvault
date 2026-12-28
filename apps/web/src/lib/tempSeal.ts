/**
 * Sealed Inbox envelope (T3). Shared by the TempInbox DO (encrypt) and the MailVault landing
 * card (decrypt; byte-identical copy in apps/web/src/lib/tempSeal.ts, pinned by a test). WebCrypto only, so it runs in workerd, browsers and Node.
 *
 *   browser:  ECDH P-256 key pair per inbox; the public key goes up on create, the private
 *             key never leaves the browser (localStorage, and the #k= fragment of the QR
 *             phone hand-off link, which browsers never send to a server).
 *   DO:       per message, one ephemeral P-256 key → ECDH with the inbox key → HKDF-SHA256 →
 *             AES-256-GCM. Each part (head, raw) gets its own random IV and its own AAD.
 *
 * Envelope bytes: 0x01 | ephemeral public key (65) | salt (16) | iv (12) | ciphertext+tag.
 * P-256 rather than X25519 because every browser in the audience has it (X25519 in WebCrypto
 * is still new on older Android WebViews); the envelope's version byte leaves room to move.
 */
const subtle = (): SubtleCrypto => crypto.subtle;
const te = new TextEncoder();
export const SEAL_VERSION = 1;
const HEAD = 1 + 65 + 16 + 12;
/** ECDH params (cast: workers-types and lib.dom disagree on the `public` field's name) */
const ecdhWith = (pub: CryptoKey) => ({ name: "ECDH", public: pub }) as unknown as Parameters<SubtleCrypto["deriveBits"]>[0];
const INFO = te.encode("mvtemp seal v1");
export type SealPart = "head" | "raw";

function rnd(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

function aad(part: SealPart, address: string): Uint8Array {
  return te.encode(`mvtemp|${part}|${address.toLowerCase()}`);
}

/** Valid uncompressed P-256 point bytes (0x04 | X | Y). Curve membership is checked by importKey. */
export function isRawP256(b: Uint8Array | null | undefined): b is Uint8Array {
  return !!b && b.length === 65 && b[0] === 4;
}

export function importSealPublic(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("raw", raw as BufferSource, { name: "ECDH", namedCurve: "P-256" }, false, []);
}

async function hkdfKey(shared: ArrayBuffer, salt: Uint8Array, usage: ("encrypt" | "decrypt")[]): Promise<CryptoKey> {
  const ikm = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: INFO as BufferSource }, ikm, { name: "AES-GCM", length: 256 }, false, usage);
}

/** One sealing context per message: a single ECDH + HKDF shared by all its parts. */
export interface Sealer {
  seal(part: SealPart, plaintext: Uint8Array): Promise<Uint8Array>;
}

export async function sealer(inboxPublic: CryptoKey, address: string): Promise<Sealer> {
  const eph = (await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const ephRaw = new Uint8Array((await subtle().exportKey("raw", eph.publicKey)) as ArrayBuffer);
  const shared = await subtle().deriveBits(ecdhWith(inboxPublic), eph.privateKey, 256);
  const salt = rnd(16);
  const key = await hkdfKey(shared, salt, ["encrypt"]);
  return {
    async seal(part, plaintext) {
      const iv = rnd(12);
      const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv: iv as BufferSource, additionalData: aad(part, address) as BufferSource }, key, plaintext as BufferSource));
      const out = new Uint8Array(HEAD + ct.length);
      out[0] = SEAL_VERSION;
      out.set(ephRaw, 1);
      out.set(salt, 66);
      out.set(iv, 82);
      out.set(ct, HEAD);
      return out;
    },
  };
}

/** Browser/service-worker side. Derived keys are cached per (ephemeral key, salt). */
export class Opener {
  private cache = new Map<string, Promise<CryptoKey>>();
  constructor(
    private privateKey: CryptoKey,
    private address: string,
  ) {}

  async open(part: SealPart, env: Uint8Array): Promise<Uint8Array> {
    if (env.length < HEAD + 16 || env[0] !== SEAL_VERSION) throw new Error("seal_format");
    const ephRaw = env.subarray(1, 66);
    const salt = env.subarray(66, 82);
    const iv = env.subarray(82, HEAD);
    const id = Array.from(env.subarray(1, 82), (b) => b.toString(16).padStart(2, "0")).join("");
    let k = this.cache.get(id);
    if (!k) {
      k = (async () => {
        const pub = await importSealPublic(ephRaw.slice());
        const shared = await subtle().deriveBits(ecdhWith(pub), this.privateKey, 256);
        return hkdfKey(shared, salt.slice(), ["decrypt"]);
      })();
      this.cache.set(id, k);
    }
    const pt = await subtle().decrypt({ name: "AES-GCM", iv: iv.slice() as BufferSource, additionalData: aad(part, this.address) as BufferSource }, await k, env.subarray(HEAD) as BufferSource);
    return new Uint8Array(pt);
  }

  async openJson<T>(part: SealPart, env: Uint8Array): Promise<T> {
    return JSON.parse(new TextDecoder().decode(await this.open(part, env))) as T;
  }
}

/** Browser: a fresh inbox key pair. Extractable, because the phone hand-off link carries it. */
export async function newInboxKey(): Promise<{ privateJwk: JsonWebKey; publicRaw: Uint8Array; privateKey: CryptoKey }> {
  const kp = (await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const publicRaw = new Uint8Array((await subtle().exportKey("raw", kp.publicKey)) as ArrayBuffer);
  const privateJwk = (await subtle().exportKey("jwk", kp.privateKey)) as JsonWebKey;
  return { privateJwk, publicRaw, privateKey: kp.privateKey };
}

export function importInboxPrivate(jwk: JsonWebKey): Promise<CryptoKey> {
  return subtle().importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
}

/** Compact private key for the hand-off fragment: just `d` (the public part is rebuilt from x,y). */
export function packPrivate(jwk: JsonWebKey): string {
  return `${jwk.d}.${jwk.x}.${jwk.y}`;
}
export function unpackPrivate(s: string): JsonWebKey | null {
  const [d, x, y] = s.split(".");
  if (!d || !x || !y || d.length > 64 || x.length > 64 || y.length > 64) return null;
  return { kty: "EC", crv: "P-256", d, x, y, ext: true };
}

/** The sealed summary the DO encrypts as the `head` part (what the list view needs). */
export interface SealedHead {
  fromName: string | null;
  fromAddr: string | null;
  subject: string;
  preview: string;
  otp: { code: string; conf: number } | null;
  links: { host: string; url: string }[];
}
