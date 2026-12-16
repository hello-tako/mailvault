/**
 * Phase 6: Zero-Dependency Browser WebCrypto End-to-End Armored Encryption Engine
 * (`RSA-OAEP-2048/SHA-256` + `AES-256-GCM` hybrid envelope with PBKDF2 passphrase-protected
 * private key backup). All decryption runs strictly in browser RAM; private keys never leave
 * the device unencrypted.
 */

const PUB_HEADER = "-----BEGIN PGP PUBLIC KEY BLOCK-----";
const PUB_FOOTER = "-----END PGP PUBLIC KEY BLOCK-----";
const MSG_HEADER = "-----BEGIN PGP MESSAGE-----";
const MSG_FOOTER = "-----END PGP MESSAGE-----";

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function wrapLines(s: string, width = 64): string {
  const lines: string[] = [];
  for (let i = 0; i < s.length; i += width) lines.push(s.slice(i, i + width));
  return lines.join("\n");
}

function stripArmor(armored: string, header: string, footer: string): string {
  const start = armored.indexOf(header);
  const end = armored.indexOf(footer);
  if (start < 0 || end <= start) throw new Error("Invalid ASCII-armored PGP block");
  const inner = armored.slice(start + header.length, end).trim();
  // Skip optional Version:/Comment: header lines separated by a blank line
  const blank = inner.indexOf("\n\n");
  return (blank >= 0 ? inner.slice(blank + 2) : inner).replace(/\s+/g, "");
}

async function derivePassphraseKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: toArrayBuffer(salt), iterations: 120_000, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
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
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(spki)));
  const fingerprint = [...digest]
    .slice(0, 20)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapKey = await derivePassphraseKey(passphrase, salt);
  const cipherPriv = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: toArrayBuffer(iv) }, wrapKey, toArrayBuffer(pkcs8)),
  );

  const armoredPublicKey = [
    PUB_HEADER,
    "Version: MailVault-E2E-v1",
    "",
    wrapLines(toBase64(spki)),
    PUB_FOOTER,
  ].join("\n");

  const encryptedPrivateKey = JSON.stringify({
    v: 1,
    kdf: "PBKDF2-SHA256-120000",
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
  const spki = fromBase64(stripArmor(armoredPublicKey, PUB_HEADER, PUB_FOOTER));
  const pubKey = await crypto.subtle.importKey(
    "spki",
    toArrayBuffer(spki),
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["encrypt"],
  );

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
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      aesKey,
      new TextEncoder().encode(plaintext),
    ),
  );

  const envelope = JSON.stringify({
    v: 1,
    ek: toBase64(wrappedKey),
    iv: toBase64(iv),
    ct: toBase64(ciphertext),
  });
  return [
    MSG_HEADER,
    "Version: MailVault-E2E-v1",
    "",
    wrapLines(toBase64(new TextEncoder().encode(envelope))),
    MSG_FOOTER,
  ].join("\n");
}

export async function decryptArmoredMessage(
  encryptedPrivateKeyJson: string,
  passphrase: string,
  armoredMessage: string,
): Promise<string> {
  const backup = JSON.parse(encryptedPrivateKeyJson) as { salt: string; iv: string; ct: string };
  const wrapKey = await derivePassphraseKey(passphrase, fromBase64(backup.salt));
  const pkcs8 = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(fromBase64(backup.iv)) },
      wrapKey,
      toArrayBuffer(fromBase64(backup.ct)),
    ),
  );
  const privKey = await crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(pkcs8),
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["decrypt"],
  );

  const rawEnv = new TextDecoder().decode(fromBase64(stripArmor(armoredMessage, MSG_HEADER, MSG_FOOTER)));
  const env = JSON.parse(rawEnv) as { ek: string; iv: string; ct: string };
  const sessionKeyRaw = new Uint8Array(
    await crypto.subtle.decrypt({ name: "RSA-OAEP" }, privKey, toArrayBuffer(fromBase64(env.ek))),
  );
  const aesKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(sessionKeyRaw),
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  );
  const plainBytes = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(fromBase64(env.iv)) },
    aesKey,
    toArrayBuffer(fromBase64(env.ct)),
  );
  return new TextDecoder().decode(plainBytes);
}

export function hasArmoredPgpMessage(text: string | null | undefined): boolean {
  return Boolean(text && text.includes(MSG_HEADER) && text.includes(MSG_FOOTER));
}
