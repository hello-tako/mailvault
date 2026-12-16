import { describe, expect, it } from "vitest";
import {
  decryptArmoredMessage,
  encryptArmoredMessage,
  generateE2eKeyPair,
  hasArmoredPgpMessage,
} from "./pgp";

describe("Browser WebCrypto OpenPGP E2E Encryption", () => {
  it("generates an RSA-OAEP/AES-GCM keypair, encrypts an armored PGP message, and decrypts with passphrase", async () => {
    const keys = await generateE2eKeyPair("correct-horse-battery-staple");
    expect(keys.fingerprint).toHaveLength(40);
    expect(keys.armoredPublicKey).toContain("-----BEGIN PGP PUBLIC KEY BLOCK-----");

    const secretText = "Confidential Vietnamese contract: Chốt hợp đồng 2 tỷ VND.";
    const armored = await encryptArmoredMessage(keys.armoredPublicKey, secretText);
    expect(hasArmoredPgpMessage(armored)).toBe(true);
    expect(armored).not.toContain("Confidential");

    const decrypted = await decryptArmoredMessage(
      keys.encryptedPrivateKey,
      "correct-horse-battery-staple",
      armored,
    );
    expect(decrypted).toBe(secretText);

    await expect(
      decryptArmoredMessage(keys.encryptedPrivateKey, "wrong-passphrase-123", armored),
    ).rejects.toThrow();
  });
});
