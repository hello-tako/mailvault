import { beforeAll, describe, expect, it } from "vitest";
import {
  E2eDecryptError,
  PBKDF2_ITERATIONS_V1,
  PBKDF2_ITERATIONS_V2,
  decryptArmoredMessage,
  encryptArmoredMessage,
  extractArmoredKeyId,
  generateE2eKeyPair,
  hasArmoredPgpMessage,
  type GeneratedE2eKeyPair,
} from "./pgp";

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected E2eDecryptError(${code}) but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(E2eDecryptError);
    expect((err as E2eDecryptError).code).toBe(code);
  }
}

async function buildLegacyV1Fixture(passphrase: string, plaintext: string) {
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

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const privIv = crypto.getRandomValues(new Uint8Array(12));
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  const wrapKey = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS_V1, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const privCt = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: privIv }, wrapKey, pkcs8));

  const sessionKeyRaw = crypto.getRandomValues(new Uint8Array(32));
  const msgIv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await crypto.subtle.importKey("raw", sessionKeyRaw, { name: "AES-GCM" }, false, ["encrypt"]);
  const wrappedKey = new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP" }, pair.publicKey, sessionKeyRaw));
  const msgCt = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: msgIv }, aesKey, new TextEncoder().encode(plaintext)),
  );

  const envelope = JSON.stringify({
    v: 1,
    ek: toBase64(wrappedKey),
    iv: toBase64(msgIv),
    ct: toBase64(msgCt),
  });
  return {
    legacyPublicKey: [
      "-----BEGIN PGP PUBLIC KEY BLOCK-----",
      "Version: MailVault-E2E-v1",
      "",
      toBase64(spki),
      "-----END PGP PUBLIC KEY BLOCK-----",
    ].join("\n"),
    legacyEncryptedPrivateKey: JSON.stringify({
      v: 1,
      kdf: "PBKDF2-SHA256-120000",
      salt: toBase64(salt),
      iv: toBase64(privIv),
      ct: toBase64(privCt),
    }),
    legacyArmoredMessage: [
      "-----BEGIN PGP MESSAGE-----",
      "Version: MailVault-E2E-v1",
      "",
      toBase64(new TextEncoder().encode(envelope)),
      "-----END PGP MESSAGE-----",
    ].join("\n"),
  };
}

describe("MailVault E2E (RSA-OAEP-2048 / AES-256-GCM) Encryption", () => {
  let primaryKeys: GeneratedE2eKeyPair;
  let otherKeys: GeneratedE2eKeyPair;

  beforeAll(async () => {
    primaryKeys = await generateE2eKeyPair("correct-horse-battery-staple");
    otherKeys = await generateE2eKeyPair("another-strong-passphrase");
  }, 30_000);

  it("generates a v2 keypair (600k PBKDF2 + AAD) with honest MailVault E2E armor and roundtrips", async () => {
    expect(primaryKeys.fingerprint).toMatch(/^[0-9A-F]{40}$/);
    expect(primaryKeys.armoredPublicKey).toContain("-----BEGIN MAILVAULT E2E PUBLIC KEY-----");
    expect(primaryKeys.armoredPublicKey).toContain("not RFC 4880 OpenPGP");

    const backup = JSON.parse(primaryKeys.encryptedPrivateKey) as Record<string, unknown>;
    expect(backup.v).toBe(2);
    expect(backup.kdf).toBe("PBKDF2-SHA256-600000");
    expect(backup.iterations).toBe(PBKDF2_ITERATIONS_V2);
    expect(backup.iterations).toBe(600_000);
    expect(backup.aad).toBe("mailvault-e2e-privkey-v2");

    const secretText = "Confidential Vietnamese contract: Chốt hợp đồng 2 tỷ VND.";
    const armored = await encryptArmoredMessage(primaryKeys.armoredPublicKey, secretText);
    expect(armored).toContain("-----BEGIN MAILVAULT E2E MESSAGE-----");
    expect(hasArmoredPgpMessage(armored)).toBe(true);
    expect(armored).not.toContain("Confidential");
    expect(extractArmoredKeyId(armored)).toBe(primaryKeys.fingerprint);

    const decrypted = await decryptArmoredMessage(
      primaryKeys.encryptedPrivateKey,
      "correct-horse-battery-staple",
      armored,
    );
    expect(decrypted).toBe(secretText);
  }, 20_000);

  it("handles CRLF-armored public keys and messages", async () => {
    const crlfPub = primaryKeys.armoredPublicKey.replace(/\n/g, "\r\n");
    const armored = await encryptArmoredMessage(crlfPub, "CRLF safe payload");
    const crlfMsg = `Preamble\r\n${armored.replace(/\n/g, "\r\n")}\r\n`;

    expect(hasArmoredPgpMessage(crlfMsg)).toBe(true);
    expect(extractArmoredKeyId(crlfMsg)).toBe(primaryKeys.fingerprint);
    expect(
      await decryptArmoredMessage(primaryKeys.encryptedPrivateKey, "correct-horse-battery-staple", crlfMsg),
    ).toBe("CRLF safe payload");
  }, 20_000);

  it("returns typed errors for external OpenPGP, invalid armor, wrong passphrase, and wrong key", async () => {
    const fakeGpgBytes = new Uint8Array([0x85, 0x01, 0x0c, 0x03, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x07, 0xff]);
    const externalOpenPgp = [
      "-----BEGIN PGP MESSAGE-----",
      "Version: GnuPG v2",
      "",
      toBase64(fakeGpgBytes),
      "=abcd",
      "-----END PGP MESSAGE-----",
    ].join("\r\n");
    expect(hasArmoredPgpMessage(externalOpenPgp)).toBe(true);
    expect(extractArmoredKeyId(externalOpenPgp)).toBeNull();
    await expectErrorCode(
      decryptArmoredMessage(primaryKeys.encryptedPrivateKey, "any-passphrase", externalOpenPgp),
      "EXTERNAL_OPENPGP",
    );

    await expectErrorCode(
      decryptArmoredMessage(primaryKeys.encryptedPrivateKey, "correct-horse-battery-staple", "plain text"),
      "INVALID_ARMOR",
    );

    const armored = await encryptArmoredMessage(primaryKeys.armoredPublicKey, "secret for primary");
    await expectErrorCode(
      decryptArmoredMessage(primaryKeys.encryptedPrivateKey, "wrong-passphrase-123", armored),
      "WRONG_PASSPHRASE",
    );
    await expectErrorCode(
      decryptArmoredMessage(otherKeys.encryptedPrivateKey, "another-strong-passphrase", armored),
      "WRONG_KEY",
    );
  }, 20_000);

  it("remains backward-compatible with legacy v1 (120k PBKDF2, PGP armor, no AAD) keys and envelopes", async () => {
    const legacy = await buildLegacyV1Fixture("legacy-passphrase-123", "Legacy v1 secret body");
    expect(hasArmoredPgpMessage(legacy.legacyArmoredMessage)).toBe(true);
    expect(extractArmoredKeyId(legacy.legacyArmoredMessage)).toBeNull();

    const decrypted = await decryptArmoredMessage(
      legacy.legacyEncryptedPrivateKey,
      "legacy-passphrase-123",
      legacy.legacyArmoredMessage,
    );
    expect(decrypted).toBe("Legacy v1 secret body");

    // Can also encrypt a new v2 message to a legacy-armored SPKI public key.
    const v2ToLegacy = await encryptArmoredMessage(legacy.legacyPublicKey, "Upgraded v2 payload");
    expect(extractArmoredKeyId(v2ToLegacy)).toMatch(/^[0-9A-F]{40}$/);
    expect(
      await decryptArmoredMessage(legacy.legacyEncryptedPrivateKey, "legacy-passphrase-123", v2ToLegacy),
    ).toBe("Upgraded v2 payload");
  }, 20_000);
});
