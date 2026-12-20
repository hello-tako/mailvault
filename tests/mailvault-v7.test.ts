import test from "node:test";
import assert from "node:assert/strict";
import {
  createSessionToken,
  verifyCookieCsrf,
  verifySessionToken,
} from "../apps/sovereign-worker/src/auth";
import {
  extractAuthVerdict,
  isTrustedAuthReporter,
  sanitizeEmailHtmlStrict,
} from "../apps/sovereign-worker/src/security";
import { verifyFleetReleaseSignature } from "../apps/worker/src/saas/fleet";
import {
  assertSafeWebhookUrl,
  extractStructuredEmailData,
  signWebhookPayload,
} from "../apps/worker/src/mail/programmable";
import {
  countSplitStreams,
  matchesSplitStream,
} from "../apps/web/src/lib/splitInbox";
import {
  decryptAndVerifyArmoredMessage,
  encryptAndSignArmoredMessage,
  generateE2eKeyPair,
  generateE2eSigningKeyPair,
  unwrapPrivateKeyWithPrf,
  wrapPrivateKeyWithPrf,
} from "../apps/web/src/lib/pgp";
import { AuthVerdict, MessageDirection } from "../packages/shared/src/enums";
import type { MessageSummary } from "../packages/shared/src/message";

test("Sovereign V4 HMAC session cookies validate, detect tamper, and expire", async () => {
  const secret = "super-secret-sovereign-key-32bytes";
  const token = await createSessionToken(secret, 60);
  assert.ok(token.startsWith("sess_v1."));
  assert.equal(await verifySessionToken(token, secret), true);
  assert.equal(await verifySessionToken(`${token}x`, secret), false);
  assert.equal(await verifySessionToken(token, "wrong-secret"), false);
  assert.equal(await verifySessionToken(`sess_v1.1.${"0".repeat(64)}`, secret), false);
});

test("Sovereign V4 verifyCookieCsrf allows same-origin CSRF header and blocks cross-origin", () => {
  const safeGet = new Request("https://mail.example.com/api/messages", { method: "GET" });
  assert.equal(verifyCookieCsrf(safeGet).ok, true);

  const validPost = new Request("https://mail.example.com/api/send", {
    method: "POST",
    headers: {
      origin: "https://mail.example.com",
      "x-mailvault-csrf": "1",
    },
  });
  assert.equal(verifyCookieCsrf(validPost).ok, true);

  const missingHeader = new Request("https://mail.example.com/api/send", {
    method: "POST",
    headers: { origin: "https://mail.example.com" },
  });
  assert.equal(verifyCookieCsrf(missingHeader).ok, false);

  const crossOrigin = new Request("https://mail.example.com/api/send", {
    method: "POST",
    headers: {
      origin: "https://evil.attacker.test",
      "x-mailvault-csrf": "1",
    },
  });
  assert.equal(verifyCookieCsrf(crossOrigin).ok, false);
});

test("Sovereign V4 strict HTML sanitizer strips active XSS and blocks remote images by default", () => {
  const dirty =
    '<p>Hello</p><script>alert(1)</script><img src="https://track.evil.com/px.gif" onerror="alert(2)"><a href="javascript:alert(3)">click</a>';
  const blocked = sanitizeEmailHtmlStrict(dirty, { allowRemoteImages: false });
  assert.equal(blocked.html.includes("<script"), false);
  assert.equal(blocked.html.includes("onerror"), false);
  assert.equal(blocked.html.includes("javascript:"), false);
  assert.equal(blocked.remoteImagesBlocked, 1);

  const allowed = sanitizeEmailHtmlStrict(dirty, { allowRemoteImages: true });
  assert.equal(allowed.remoteImagesBlocked, 0);
  assert.equal(allowed.html.includes("https://track.evil.com/px.gif"), true);
});

test("Sovereign V4 auth verdict ignores forged Authentication-Results from untrusted reporters", () => {
  assert.equal(isTrustedAuthReporter("evil.attacker.com; spf=pass; dkim=pass; dmarc=pass"), false);
  assert.equal(isTrustedAuthReporter("mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass"), true);

  const forgedVerdict = extractAuthVerdict([
    {
      key: "Authentication-Results",
      value: "evil.attacker.com; spf=pass; dkim=pass; dmarc=pass",
    },
  ]);
  assert.equal(forgedVerdict, "UNVERIFIED");

  const trustedVerdict = extractAuthVerdict([
    {
      key: "Authentication-Results",
      value: "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass",
    },
  ]);
  assert.equal(trustedVerdict, "PASS");
});

test("Fleet Ed25519 release signature verification validates authentic bundles and rejects tampering", async () => {
  const kp = (await crypto.subtle.generateKey(
    { name: "Ed25519" } as AlgorithmIdentifier,
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const pubB64 = Buffer.from(rawPub).toString("base64");
  const version = "4.0.0-sovereign";
  const sha256 = "a".repeat(64);
  const sigBuf = await crypto.subtle.sign(
    { name: "Ed25519" } as AlgorithmIdentifier,
    kp.privateKey,
    new TextEncoder().encode(`${version}\n${sha256}`),
  );
  const sigB64 = Buffer.from(new Uint8Array(sigBuf)).toString("base64");

  assert.equal(await verifyFleetReleaseSignature(pubB64, sigB64, version, sha256), true);
  assert.equal(await verifyFleetReleaseSignature(pubB64, sigB64, version, "b".repeat(64)), false);
});

test("Smart Split Inbox classifies VIP, OTP/Tx, Newsletters, and Spoof Guard accurately", () => {
  const base = (overrides: Partial<MessageSummary>): MessageSummary => ({
    id: "m1",
    aliasId: "a1",
    aliasAddress: "me@example.com",
    aliasLabel: "Me",
    domainName: "example.com",
    direction: MessageDirection.In,
    envelopeFrom: "sender@example.com",
    headerFrom: "Sender <sender@example.com>",
    headerTo: "me@example.com",
    subject: "Hello",
    preview: "Preview text",
    receivedAt: "2026-12-20T00:00:00Z",
    isRead: false,
    starred: false,
    archived: false,
    ruleTag: null,
    hasAttachments: false,
    attachmentCount: 0,
    primaryCode: null,
    codeCount: 0,
    linkCount: 0,
    threadRootId: "m1",
    sendStatus: null,
    cc: null,
    authVerdict: AuthVerdict.Trusted,
    aiCategory: null,
    aiPhishingProb: null,
    aiUrgency: null,
    aiNeedsReply: null,
    ...overrides,
  });

  const items: MessageSummary[] = [
    base({ id: "otp", primaryCode: "882190", codeCount: 1, subject: "Your verification code 882190" }),
    base({ id: "vip", aiUrgency: 3, aiNeedsReply: true, subject: "Contract sign-off needed today" }),
    base({ id: "news", aiCategory: "promotions", subject: "Weekly tech digest" }),
    base({ id: "spoof", authVerdict: AuthVerdict.Spoofed, subject: "Reset bank password" }),
  ];

  assert.equal(matchesSplitStream(items[0]!, "otp_tx"), true);
  assert.equal(matchesSplitStream(items[1]!, "vip_action"), true);
  assert.equal(matchesSplitStream(items[2]!, "newsletters"), true);
  assert.equal(matchesSplitStream(items[3]!, "spoof_guard"), true);

  const counts = countSplitStreams(items);
  assert.equal(counts.all, 4);
  assert.equal(counts.otp_tx, 1);
  assert.equal(counts.vip_action, 1);
  assert.equal(counts.newsletters, 1);
  assert.equal(counts.spoof_guard, 1);
});

test("Programmable Mail SSRF guard blocks private/metadata/non-HTTPS URLs and accepts public HTTPS", () => {
  const ok = assertSafeWebhookUrl("https://hooks.example.com/mailvault");
  assert.equal(ok.hostname, "hooks.example.com");

  const badUrls = [
    "http://hooks.example.com/mailvault",
    "https://127.0.0.1/hook",
    "https://localhost/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.12/internal",
    "https://192.168.1.5/hook",
    "https://[::1]/hook",
    "https://user:pass@hooks.example.com/hook",
  ];
  for (const u of badUrls) {
    assert.throws(() => assertSafeWebhookUrl(u), /Webhook URL/);
  }
});

test("Programmable Mail structured extraction and HMAC webhook signing produce deterministic output", async () => {
  const otp = extractStructuredEmailData("otp_and_links", {
    subject: "Verification code 492018",
    text: "Enter 492018 or visit https://app.example.com/verify?token=xyz987",
    from: "auth@example.com",
  });
  assert.equal(otp.type, "otp_and_links");
  assert.ok(Array.isArray(otp.codes) && (otp.codes as unknown[]).length >= 1);

  const inv = extractStructuredEmailData("invoice_json", {
    subject: "Invoice #INV-2026-991 from Acme Cloud",
    text: "Total amount: $199.50 USD. Due date: 2026-12-31.",
    from: "Acme Billing <billing@acme.io>",
  });
  assert.equal(inv.invoiceNumber, "INV-2026-991");
  assert.equal(inv.amount, "199.50");
  assert.equal(inv.currency, "USD");

  const sig = await signWebhookPayload("whsec_test_123", 1700000000, '{"ok":true}');
  assert.match(sig, /^t=1700000000,v1=[0-9a-f]{64}$/);
});

test("E2EE v3 ECDSA-P256 authenticated encryption and Passkey PRF key wrapping round-trip", async () => {
  const encPair = await generateE2eKeyPair("strong-passphrase-123");
  const sigPair = await generateE2eSigningKeyPair();
  const wrongSigPair = await generateE2eSigningKeyPair();

  const armored = await encryptAndSignArmoredMessage(
    encPair.armoredPublicKey,
    "Top secret MailVault v3 payload",
    sigPair.privateKeyB64,
  );
  assert.ok(armored.includes("Version: MailVault-E2E-v3"));

  const ok = await decryptAndVerifyArmoredMessage(
    encPair.encryptedPrivateKey,
    "strong-passphrase-123",
    armored,
    sigPair.publicKeyB64,
  );
  assert.equal(ok.plaintext, "Top secret MailVault v3 payload");
  assert.equal(ok.signatureValid, true);

  await assert.rejects(
    () =>
      decryptAndVerifyArmoredMessage(
        encPair.encryptedPrivateKey,
        "strong-passphrase-123",
        armored,
        wrongSigPair.publicKeyB64,
      ),
    /signature verification failed/i,
  );

  // WebAuthn Passkey PRF HKDF + AES-256-GCM wrapping round-trip
  const prfSecret = crypto.getRandomValues(new Uint8Array(32));
  const wrongPrf = crypto.getRandomValues(new Uint8Array(32));
  const wrapped = await wrapPrivateKeyWithPrf(encPair.encryptedPrivateKey, prfSecret);
  const unwrapped = await unwrapPrivateKeyWithPrf(wrapped, prfSecret);
  assert.equal(unwrapped, encPair.encryptedPrivateKey);

  await assert.rejects(() => unwrapPrivateKeyWithPrf(wrapped, wrongPrf), /PRF secret/);
});
