import {
  AuthVerdict,
  type MessageDetail,
  type UnsubscribeOutcome,
} from "@mailvault/shared";
import { AppError, badRequest, forbidden } from "../lib/errors";
import { nowIso } from "../lib/util";

export function extractRfc8058HttpsUrl(listUnsubscribe: string | null): URL | null {
  if (!listUnsubscribe) return null;
  const matches = [...listUnsubscribe.matchAll(/<\s*([^>\s]+)\s*>/g)].map((m) => m[1] ?? "");
  const httpsRaw = matches.find((u) => /^https:\/\//i.test(u));
  if (!httpsRaw) return null;
  try {
    return new URL(httpsRaw);
  } catch {
    return null;
  }
}

export function assertSafePublicHttpsTarget(target: URL): void {
  if (target.protocol !== "https:") {
    throw badRequest("RFC 8058 One-Click Unsubscribe requires an HTTPS endpoint.");
  }
  if (target.username || target.password) {
    throw badRequest("Unsubscribe URL must not contain embedded credentials.");
  }
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host.startsWith("::ffff:") ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    /^(?:fc|fd)[0-9a-f]{2}:/i.test(host) ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
  ) {
    throw new AppError(
      400,
      "FORBIDDEN_UNSUBSCRIBE_HOST",
      "Unsubscribe endpoint points to a private or reserved network host.",
    );
  }
}

/**
 * Execute an RFC 8058 One-Click Unsubscribe POST request from the Worker on behalf of the owner.
 *
 * Security gates:
 * 1. Sender MUST have `AuthVerdict.Trusted` (aligned cryptographic DKIM/DMARC or trusted ARC).
 * 2. Sender MUST NOT be flagged for Homograph spoofing or high-probability phishing by TypeSafe Jev.
 * 3. Target URL MUST be `https:` on a public hostname, dispatched with `redirect: "manual"` so a
 *    307 redirect can never pivot the POST onto an internal address.
 */
export async function executeOneClickUnsubscribe(
  db: D1Database,
  detail: Pick<
    MessageDetail,
    | "id"
    | "authVerdict"
    | "auth"
    | "aiPhishingProb"
    | "listUnsubscribe"
    | "oneClickUnsubscribe"
    | "unsubscribedAt"
  >,
  fetchImpl: typeof fetch = fetch,
): Promise<UnsubscribeOutcome> {
  if (detail.unsubscribedAt) {
    return {
      ok: true,
      mode: "rfc8058-one-click",
      upstreamStatus: 200,
      unsubscribedAt: detail.unsubscribedAt,
    };
  }

  if (detail.authVerdict !== AuthVerdict.Trusted) {
    throw forbidden(
      "One-Click Unsubscribe is blocked because this sender did not pass cryptographic authentication.",
      { code: "UNSUBSCRIBE_UNTRUSTED" },
    );
  }

  if (detail.auth?.homograph?.suspicious || (detail.aiPhishingProb ?? 0) >= 0.6) {
    throw forbidden(
      "One-Click Unsubscribe is blocked because anti-spoofing / TypeSafe Jev flagged phishing risk.",
      { code: "UNSUBSCRIBE_SUSPICIOUS" },
    );
  }

  if (!detail.oneClickUnsubscribe) {
    throw badRequest(
      "This sender did not declare RFC 8058 List-Unsubscribe-Post: List-Unsubscribe=One-Click.",
    );
  }

  const target = extractRfc8058HttpsUrl(detail.listUnsubscribe);
  if (!target) {
    throw badRequest("List-Unsubscribe header contains no valid HTTPS endpoint.");
  }
  assertSafePublicHttpsTarget(target);

  let res: Response;
  try {
    res = await fetchImpl(target.toString(), {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "MailVault-RFC8058/2.0",
      },
      body: "List-Unsubscribe=One-Click",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new AppError(
      502,
      "UNSUBSCRIBE_NETWORK_FAILED",
      err instanceof Error ? err.message : "Could not reach sender's unsubscribe server.",
    );
  }

  if (res.status < 200 || res.status >= 300) {
    throw new AppError(
      502,
      "UNSUBSCRIBE_REJECTED",
      `Sender's unsubscribe endpoint returned HTTP ${res.status}.`,
    );
  }

  const unsubscribedAt = nowIso();
  await db
    .prepare(`UPDATE messages SET unsubscribed_at = ?2 WHERE id = ?1`)
    .bind(detail.id, unsubscribedAt)
    .run();

  return {
    ok: true,
    mode: "rfc8058-one-click",
    upstreamStatus: res.status,
    unsubscribedAt,
  };
}
