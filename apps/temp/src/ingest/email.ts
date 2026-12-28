import { type Env, isDev } from "../env";
import { LIMITS, addressMaxAgeMs, isForbiddenPoolDomain, secret } from "../config";
import { getBans, getControl, getDomains, meter } from "../state";
import { rateLimit } from "../guard/guards";
import { verifyAddress } from "./address";
import { mimeLite } from "./mime-lite";
import { FLAG, classifySender } from "./sender-policy";
import type { DeliverInput } from "../inbox/protocol";
import { acceptedSite, noteDelivered } from "../acceptance";

export type EmailOutcome =
  | "delivered"
  | "too_large"
  | "foreign_domain"
  | "bad_address"
  | "expired_address"
  | "black"
  | "rate_limited"
  | "banned"
  | "no_mailbox"
  | "mailbox_full";

const REASON: Record<Exclude<EmailOutcome, "delivered">, string> = {
  too_large: "Message too large",
  foreign_domain: "No such domain",
  bad_address: "No such mailbox",
  expired_address: "Mailbox expired",
  black: "Temporarily unavailable, try later",
  rate_limited: "Too many messages, try later",
  banned: "Sender not accepted",
  no_mailbox: "No such mailbox",
  mailbox_full: "Mailbox full",
};

/**
 * email() (DESIGN.md §2 steps 1–5). Cheap rejections first: size, then HMAC + slot age
 * (zero subrequests, no DO), then mode, rate limit, bans; only a verified live address
 * reaches the Durable Object. Inbound is receive-only: there is no send_email binding.
 */
export async function handleEmail(message: ForwardableEmailMessage, env: Env, _ctx?: ExecutionContext): Promise<EmailOutcome> {
  const reject = async (o: Exclude<EmailOutcome, "delivered">): Promise<EmailOutcome> => {
    // Native setReject is synchronous; under Miniflare it is an RPC stub returning a
    // promise, which must settle before the handler returns.
    const r = message.setReject(REASON[o]) as unknown;
    if (r && typeof (r as Promise<void>).then === "function") await r;
    return o;
  };
  meter({ workerReq: 1 });
  if (message.rawSize > LIMITS.maxRawBytes) return reject("too_large");
  const rcpt = message.to.toLowerCase();
  const domain = rcpt.split("@")[1] ?? "";
  if (isForbiddenPoolDomain(domain)) return reject("foreign_domain");

  const check = await verifyAddress(secret(env, "ADDR_KEY"), rcpt, addressMaxAgeMs(env));
  if (!check.ok) return reject(check.reason === "expired" ? "expired_address" : "bad_address");

  const pool = await getDomains(env);
  // Fail closed: with no receiving pool configured, production accepts nothing (REVIEW.md L4).
  if ((pool.receiving.size || !isDev(env)) && !pool.receiving.has(check.domain)) return reject("foreign_domain");

  const control = await getControl(env);
  if (control.mode === "BLACK" || control.killSwitch) return reject("black");
  if (!(await rateLimit(env.TEMP_MAIL, `m:${check.address}`))) return reject("rate_limited");

  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  if (raw.byteLength > LIMITS.maxRawBytes) return reject("too_large");
  const s = mimeLite(raw);
  const senderDomain = (s.fromAddr || message.from || "").split("@")[1]?.toLowerCase() ?? "";
  const bans = await getBans(env);
  if (senderDomain && bans.has(senderDomain)) return reject("banned");

  const hidden = classifySender(s.fromAddr || message.from, s.auth.dkimDomain);
  let flags = 0;
  if (s.spoof) flags |= FLAG.spoof;
  if (hidden === "bank") flags |= FLAG.hiddenBank;
  if (hidden === "gov") flags |= FLAG.hiddenGov;
  if (s.needsClientParse) flags |= FLAG.needsClientParse;

  const input: DeliverInput = hidden
    ? {
        // sensitive sender: metadata only, never the raw, never the code (D5)
        at: Date.now(),
        fromAddr: s.fromAddr ? `@${senderDomain}` : null,
        fromName: senderDomain || null,
        subject: "",
        preview: "",
        otp: null,
        links: [],
        auth: { spf: s.auth.spf, dkim: s.auth.dkim, dmarc: s.auth.dmarc },
        flags,
        size: raw.byteLength,
        raw: null,
        senderDomain,
      }
    : {
        at: Date.now(),
        fromAddr: s.fromAddr,
        fromName: s.fromName,
        subject: s.subject,
        preview: s.preview,
        otp: s.otp,
        links: s.links,
        auth: { spf: s.auth.spf, dkim: s.auth.dkim, dmarc: s.auth.dmarc },
        flags,
        size: raw.byteLength,
        raw,
        senderDomain,
      };

  meter({ doReq: 1 });
  const res = await env.TEMP_INBOX.get(env.TEMP_INBOX.idFromName(check.address)).deliver(input);
  if (!res.ok) return reject(res.code === "rate_limited" ? "mailbox_full" : "no_mailbox");
  meter({ rowsWritten: res.rowsWritten, purgeReserve: res.purgeRows, mails: 1 });
  // Sealed Inbox cost in production (DO-side wall ms of ECDH + HKDF + AES-GCM), for SETUP §CPU
  if (res.sealedMs !== undefined) env.TEMP_EVENTS?.writeDataPoint({ blobs: ["seal_ms"], doubles: [res.sealedMs, raw.byteLength], indexes: ["seal_ms"] });
  // Acceptance Map (T2): authenticated, non-sensitive senders only; buffered, no content.
  if (!hidden) {
    const site = acceptedSite(s.fromAddr, s.auth, s.spoof);
    if (site) noteDelivered(site, check.domain, res.firstFromSender);
  }
  return "delivered";
}
