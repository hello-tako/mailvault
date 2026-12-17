/**
 * MailVault E2E (RSA-OAEP-2048): Zero-Dependency Browser WebCrypto Armored Encryption Engine
 * (`RSA-OAEP-2048/SHA-256` + `AES-256-GCM` hybrid envelope with PBKDF2 passphrase-protected
 * private key backup). This is MailVault's own JSON/WebCrypto envelope — NOT RFC 4880 OpenPGP
 * (not interoperable with GPG, Thunderbird, or ProtonMail). All decryption runs strictly in
 * browser RAM; private keys never leave the device unencrypted.
 */

const PUB_HEADER = "-----BEGIN MAILVAULT E2E PUBLIC KEY-----";
const PUB_FOOTER = "-----END MAILVAULT E2E PUBLIC KEY-----";
const MSG_HEADER = "-----BEGIN MAILVAULT E2E MESSAGE-----";
const MSG_FOOTER = "-----END MAILVAULT E2E MESSAGE-----";

const LEGACY_PUB_HEADER = "-----BEGIN PGP PUBLIC KEY BLOCK-----";
const LEGACY_PUB_FOOTER = "-----END PGP PUBLIC KEY BLOCK-----";
const LEGACY_MSG_HEADER = "-----BEGIN PGP MESSAGE-----";
const LEGACY_MSG_FOOTER = "-----END PGP MESSAGE-----";

const ARMOR_COMMENT = "Comment: MailVault E2E (RSA-OAEP-2048/AES-256-GCM, not RFC 4880 OpenPGP)";

const PUB_MARKERS: ReadonlyArray<readonly [string, string]> = [
  [PUB_HEADER, PUB_FOOTER],
  [LEGACY_PUB_HEADER, LEGACY_PUB_FOOTER],
];

const MSG_MARKERS: ReadonlyArray<readonly [string, string]> = [
  [MSG_HEADER, MSG_FOOTER],
  [LEGACY_MSG_HEADER, LEGACY_MSG_FOOTER],
];

export const PBKDF2_ITERATIONS_V1 = 120_000;
export const PBKDF2_ITERATIONS_V2 = 600_000;
const PRIVKEY_AAD_V2 = "mailvault-e2e-privkey-v2";
const MSG_AAD_V2_PREFIX = "mailvault-e2e-msg-v2:";
const MAX_PBKDF2_ITERATIONS = 5_000_000;

export type E2eDecryptErrorCode =
  | "INVALID_ARMOR"
  | "EXTERNAL_OPENPGP"
  | "WRONG_PASSPHRASE"
  | "WRONG_KEY";

export class E2eDecryptError extends Error {
  constructor(
    readonly code: E2eDecryptErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "E2eDecryptError";
  }
}

interface ParsedArmor {
  body: string;
  isLegacyPgp: boolean;
}

interface MessageEnvelope {
  v: 1 | 2;
  kid?: string;
  aad?: string;
  ek: string;
  iv: string;
  ct: string;
}

interface PrivateKeyBackup {
  v?: number;
  kdf?: string;
  iterations?: number;
  aad?: string;
  salt: string;
  iv: string;
  ct: string;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  let bin: string;
  try {
    bin = atob(b64.replace(/\s+/g, ""));
  } catch {
    throw new E2eDecryptError("INVALID_ARMOR", "Invalid base64 payload in armored block.");
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function utf8Buffer(value: string): ArrayBuffer {
  return toArrayBuffer(new TextEncoder().encode(value));
}

function wrapLines(s: string, width = 64): string {
  const lines: string[] = [];
  for (let i = 0; i < s.length; i += width) lines.push(s.slice(i, i + width));
  return lines.join("\n");
}

function stripArmor(armored: string, markers: ReadonlyArray<readonly [string, string]>): ParsedArmor {
  const normalized = armored.replace(/\r\n?/g, "\n");
  for (const [header, footer] of markers) {
    const start = normalized.indexOf(header);
    if (start < 0) continue;
    const end = normalized.indexOf(footer, start + header.length);
    if (end <= start) continue;
    const inner = normalized.slice(start + header.length, end).trim();
    // Skip optional Version:/Comment: header lines separated by a blank line.
    const blank = inner.indexOf("\n\n");
    const body = (blank >= 0 ? inner.slice(blank + 2) : inner)
      .split("\n")
      .map((line) => line.trim())
      // Ignore optional OpenPGP CRC24 checksum lines (e.g. `=abcd`) so external messages
      // decode cleanly and are reported as EXTERNAL_OPENPGP rather than malformed base64.
      .filter((line) => line.length > 0 && !line.startsWith("="))
      .join("")
      .replace(/\s+/g, "");
    if (!body) {
      throw new E2eDecryptError("INVALID_ARMOR", "Armored block contains no payload.");
    }
    return {
      body,
      isLegacyPgp: header === LEGACY_PUB_HEADER || header === LEGACY_MSG_HEADER,
    };
  }
  throw new E2eDecryptError("INVALID_ARMOR", "Invalid ASCII-armored MailVault E2E block.");
}

async function computeFingerprint(spki: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(spki)));
  return [...digest]
    .slice(0, 20)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

async function derivePassphraseKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: toArrayBuffer(salt), iterations, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function parseArmoredEnvelope(armoredMessage: string): MessageEnvelope {
  const parsed = stripArmor(armoredMessage, MSG_MARKERS);
  const rawBytes = fromBase64(parsed.body);
  let candidate: unknown;
  try {
    candidate = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    if (parsed.isLegacyPgp) {
      throw new E2eDecryptError(
        "EXTERNAL_OPENPGP",
        "This block is an external RFC 4880 OpenPGP message, not a MailVault E2E envelope.",
      );
    }
    throw new E2eDecryptError("INVALID_ARMOR", "Invalid MailVault E2E message envelope.");
  }

  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new E2eDecryptError(
      parsed.isLegacyPgp ? "EXTERNAL_OPENPGP" : "INVALID_ARMOR",
      parsed.isLegacyPgp
        ? "This block is an external RFC 4880 OpenPGP message, not a MailVault E2E envelope."
        : "Invalid MailVault E2E message envelope.",
    );
  }
  const obj = candidate as Record<string, unknown>;
  if (typeof obj.ek !== "string" || typeof obj.iv !== "string" || typeof obj.ct !== "string") {
    throw new E2eDecryptError(
      parsed.isLegacyPgp ? "EXTERNAL_OPENPGP" : "INVALID_ARMOR",
      parsed.isLegacyPgp
        ? "This block is an external RFC 4880 OpenPGP message, not a MailVault E2E envelope."
        : "Invalid MailVault E2E message envelope.",
    );
  }

  if (obj.v === 2) {
    if (
      typeof obj.kid !== "string" ||
      !/^[0-9A-F]{40}$/i.test(obj.kid) ||
      obj.aad !== `${MSG_AAD_V2_PREFIX}${obj.kid.toUpperCase()}`
    ) {
      throw new E2eDecryptError("INVALID_ARMOR", "Invalid MailVault E2E v2 envelope metadata.");
    }
    return {
      v: 2,
      kid: obj.kid.toUpperCase(),
      aad: obj.aad,
      ek: obj.ek,
      iv: obj.iv,
      ct: obj.ct,
    };
  }

  if (obj.v === 1 || obj.v === undefined) {
    return { v: 1, ek: obj.ek, iv: obj.iv, ct: obj.ct };
  }

  throw new E2eDecryptError("INVALID_ARMOR", "Unsupported MailVault E2E envelope version.");
}

export interface GeneratedE2eKeyPair {
  fingerprint: string;
  armoredPublicKey: string;
  encryptedPrivateKey: string;
}

export async function generateE2eKeyPair(passphrase: string): Promise<GeneratedE2eKeyPair> {
  if (passphrase.length < 8) {
    throw new Error("Passphrase must be at least 8 characters.");
  }
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSA-OAEP",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["encrypt", "decrypt"],
  );

  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const fingerprint = await computeFingerprint(spki);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapKey = await derivePassphraseKey(passphrase, salt, PBKDF2_ITERATIONS_V2);
  const cipherPriv = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: utf8Buffer(PRIVKEY_AAD_V2),
      },
      wrapKey,
      toArrayBuffer(pkcs8),
    ),
  );

  const armoredPublicKey = [
    PUB_HEADER,
    "Version: MailVault-E2E-v2",
    ARMOR_COMMENT,
    "",
    wrapLines(toBase64(spki)),
    PUB_FOOTER,
  ].join("\n");

  const encryptedPrivateKey = JSON.stringify({
    v: 2,
    kdf: "PBKDF2-SHA256-600000",
    iterations: PBKDF2_ITERATIONS_V2,
    aad: PRIVKEY_AAD_V2,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ct: toBase64(cipherPriv),
  });

  return { fingerprint, armoredPublicKey, encryptedPrivateKey };
}

export async function encryptArmoredMessage(
  armoredPublicKey: string,
  plaintext: string,
): Promise<string> {
  const parsed = stripArmor(armoredPublicKey, PUB_MARKERS);
  const spki = fromBase64(parsed.body);
  let pubKey: CryptoKey;
  try {
    pubKey = await crypto.subtle.importKey(
      "spki",
      toArrayBuffer(spki),
      { name: "RSA-OAEP", hash: "SHA-256" },
      false,
      ["encrypt"],
    );
  } catch {
    throw new E2eDecryptError(
      parsed.isLegacyPgp ? "EXTERNAL_OPENPGP" : "INVALID_ARMOR",
      parsed.isLegacyPgp
        ? "External RFC 4880 OpenPGP public keys are not supported; use a MailVault E2E public key."
        : "Invalid MailVault E2E public key.",
    );
  }

  const kid = await computeFingerprint(spki);
  const aad = `${MSG_AAD_V2_PREFIX}${kid}`;
  const sessionKeyRaw = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(sessionKeyRaw),
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );

  const wrappedKey = new Uint8Array(
    await crypto.subtle.encrypt({ name: "RSA-OAEP" }, pubKey, toArrayBuffer(sessionKeyRaw)),
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: utf8Buffer(aad),
      },
      aesKey,
      new TextEncoder().encode(plaintext),
    ),
  );

  const envelope = JSON.stringify({
    v: 2,
    kid,
    ek: toBase64(wrappedKey),
    iv: toBase64(iv),
    ct: toBase64(ciphertext),
    aad,
  });
  return [
    MSG_HEADER,
    "Version: MailVault-E2E-v2",
    ARMOR_COMMENT,
    "",
    wrapLines(toBase64(new TextEncoder().encode(envelope))),
    MSG_FOOTER,
  ].join("\n");
}

export function extractArmoredKeyId(armoredMessage: string): string | null {
  try {
    const env = parseArmoredEnvelope(armoredMessage);
    return env.v === 2 && env.kid ? env.kid : null;
  } catch {
    return null;
  }
}

export async function decryptArmoredMessage(
  encryptedPrivateKeyJson: string,
  passphrase: string,
  armoredMessage: string,
): Promise<string> {
  // Parse the envelope before running PBKDF2 so invalid or external OpenPGP blocks fail fast.
  const env = parseArmoredEnvelope(armoredMessage);

  let backup: PrivateKeyBackup;
  try {
    const parsed: unknown = JSON.parse(encryptedPrivateKeyJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    backup = parsed as PrivateKeyBackup;
  } catch {
    throw new E2eDecryptError("INVALID_ARMOR", "Invalid encrypted private key backup.");
  }
  if (typeof backup.salt !== "string" || typeof backup.iv !== "string" || typeof backup.ct !== "string") {
    throw new E2eDecryptError("INVALID_ARMOR", "Invalid encrypted private key backup.");
  }

  const version = backup.v ?? 1;
  let iterations = PBKDF2_ITERATIONS_V1;
  let privAad: ArrayBuffer | undefined;
  if (version === 2) {
    if (backup.aad !== PRIVKEY_AAD_V2) {
      throw new E2eDecryptError("INVALID_ARMOR", "Invalid private key backup metadata.");
    }
    if (
      typeof backup.iterations === "number" &&
      Number.isInteger(backup.iterations) &&
      backup.iterations >= PBKDF2_ITERATIONS_V1 &&
      backup.iterations <= MAX_PBKDF2_ITERATIONS
    ) {
      iterations = backup.iterations;
    } else {
      iterations = PBKDF2_ITERATIONS_V2;
    }
    privAad = utf8Buffer(PRIVKEY_AAD_V2);
  } else if (version !== 1) {
    throw new E2eDecryptError("INVALID_ARMOR", "Unsupported private key backup version.");
  }

  const salt = fromBase64(backup.salt);
  const privIv = fromBase64(backup.iv);
  const privCt = fromBase64(backup.ct);
  const wrapKey = await derivePassphraseKey(passphrase, salt, iterations);

  let pkcs8: Uint8Array;
  try {
    pkcs8 = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: toArrayBuffer(privIv),
          ...(privAad ? { additionalData: privAad } : {}),
        },
        wrapKey,
        toArrayBuffer(privCt),
      ),
    );
  } catch {
    throw new E2eDecryptError("WRONG_PASSPHRASE", "Incorrect passphrase for this private key.");
  }

  let privKey: CryptoKey;
  try {
    privKey = await crypto.subtle.importKey(
      "pkcs8",
      toArrayBuffer(pkcs8),
      { name: "RSA-OAEP", hash: "SHA-256" },
      false,
      ["decrypt"],
    );
  } catch {
    throw new E2eDecryptError("INVALID_ARMOR", "Decrypted private key could not be imported.");
  }

  let sessionKeyRaw: Uint8Array;
  try {
    sessionKeyRaw = new Uint8Array(
      await crypto.subtle.decrypt({ name: "RSA-OAEP" }, privKey, toArrayBuffer(fromBase64(env.ek))),
    );
  } catch {
    throw new E2eDecryptError("WRONG_KEY", "This message was encrypted for a different key.");
  }

  let plainBytes: ArrayBuffer;
  try {
    const aesKey = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(sessionKeyRaw),
      { name: "AES-GCM" },
      false,
      ["decrypt"],
    );
    plainBytes = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(fromBase64(env.iv)),
        ...(env.v === 2 && env.kid ? { additionalData: utf8Buffer(`${MSG_AAD_V2_PREFIX}${env.kid}`) } : {}),
      },
      aesKey,
      toArrayBuffer(fromBase64(env.ct)),
    );
  } catch {
    throw new E2eDecryptError("INVALID_ARMOR", "Encrypted message failed integrity verification.");
  }
  return new TextDecoder().decode(plainBytes);
}

export function hasArmoredPgpMessage(text: string | null | undefined): boolean {
  if (!text) return false;
  return MSG_MARKERS.some(([header, footer]) => {
    const start = text.indexOf(header);
    return start >= 0 && text.indexOf(footer, start + header.length) > start;
  });
}
