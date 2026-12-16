import type { Env } from "../env";
import { isDevelopment } from "../env";
import { AppError } from "../lib/errors";

const PBKDF2_ITERATIONS = 100_000;
const DEV_FALLBACK_MASTER = "mailvault-dev-only-envelope-master-key-do-not-use-in-prod";

function utf8Bytes(text: string): Uint8Array<ArrayBuffer> {
  const raw = new TextEncoder().encode(text);
  const out = new Uint8Array(raw.byteLength);
  out.set(raw);
  return out;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(encoded: string): Uint8Array<ArrayBuffer> {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export async function sha256HexToken(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8Bytes(raw));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function mintSessionToken(): string {
  return `mv_sess_${toBase64Url(randomBytes(32))}`;
}

export function maskSecretHint(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

/**
 * Derive a workspace-scoped AES-256-GCM key via HKDF-SHA256 from `ENCRYPTION_MASTER_KEY`.
 * Fails closed in production if `ENCRYPTION_MASTER_KEY` is unset so Managed BYOC tokens
 * can never be stored under a predictable default key.
 */
async function deriveEnvelopeKey(env: Env, aadContext: string): Promise<CryptoKey> {
  const configured = env.ENCRYPTION_MASTER_KEY?.trim();
  const secret = configured || (isDevelopment(env) ? DEV_FALLBACK_MASTER : "");
  if (!secret) {
    throw new AppError(
      503,
      "ENCRYPTION_KEY_UNSET",
      "ENCRYPTION_MASTER_KEY must be configured to store encrypted credentials (or choose EPHEMERAL zero-retention mode).",
    );
  }
  const baseKey = await crypto.subtle.importKey("raw", utf8Bytes(secret), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: utf8Bytes("mailvault-byoc-envelope-v1"),
      info: utf8Bytes(aadContext),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptSecret(
  env: Env,
  plaintext: string,
  aadContext: string,
): Promise<string> {
  const key = await deriveEnvelopeKey(env, aadContext);
  const iv = randomBytes(12);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8Bytes(aadContext) },
    key,
    utf8Bytes(plaintext),
  );
  return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ciphertext))}`;
}

export async function decryptSecret(
  env: Env,
  envelope: string,
  aadContext: string,
): Promise<string> {
  const parts = envelope.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !parts[1] || !parts[2]) {
    throw new AppError(500, "VAULT_CORRUPT", "Malformed encrypted credential envelope.");
  }
  const key = await deriveEnvelopeKey(env, aadContext);
  const iv = fromBase64Url(parts[1]);
  const ciphertext = fromBase64Url(parts[2]);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: utf8Bytes(aadContext) },
      key,
      ciphertext,
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new AppError(403, "VAULT_DECRYPT_FAILED", "Stored credential could not be decrypted.");
  }
}

export async function hashPassword(
  password: string,
  existingSaltB64?: string,
): Promise<{ hash: string; salt: string }> {
  const saltBytes = existingSaltB64 ? fromBase64Url(existingSaltB64) : randomBytes(16);
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    utf8Bytes(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
    },
    keyMaterial,
    256,
  );
  return {
    hash: toBase64Url(new Uint8Array(derived)),
    salt: toBase64Url(saltBytes),
  };
}

export async function verifyPassword(
  password: string,
  expectedHashB64: string,
  saltB64: string,
): Promise<boolean> {
  const { hash } = await hashPassword(password, saltB64);
  return timingSafeEqualBytes(fromBase64Url(hash), fromBase64Url(expectedHashB64));
}
