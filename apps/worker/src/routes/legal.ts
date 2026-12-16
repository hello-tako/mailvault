import { Hono } from "hono";
import type { AppEnv } from "../app-env";

function legalPageHtml(opts: { title: string; subtitle: string; sections: Array<{ heading: string; body: string }> }): string {
  const blocks = opts.sections
    .map(
      (s) => `
      <section style="margin:24px 0;">
        <h2 style="margin:0 0 8px;font-size:18px;color:#0f172a;">${s.heading}</h2>
        <p style="margin:0;color:#334155;font-size:15px;line-height:1.65;">${s.body}</p>
      </section>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${opts.title} — MailVault</title>
</head>
<body style="margin:0;padding:32px 16px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
  <main style="max-width:720px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;box-shadow:0 8px 30px rgba(15,23,42,0.06);">
    <header style="padding:24px 32px;background:#0b0d12;color:#e9edf5;">
      <div style="font-weight:700;font-size:20px;color:#35d6a4;">MailVault BYOC Cloud</div>
      <div style="margin-top:4px;font-size:13px;color:#97a2b5;">mail.tung.codes</div>
    </header>
    <article style="padding:32px;">
      <h1 style="margin:0 0 6px;font-size:26px;color:#0f172a;">${opts.title}</h1>
      <p style="margin:0 0 24px;color:#64748b;font-size:14px;">${opts.subtitle}</p>
      ${blocks}
      <footer style="margin-top:32px;padding-top:18px;border-top:1px solid #e2e8f0;font-size:13px;color:#64748b;">
        Contact: <a href="mailto:support@tung.codes" style="color:#087455;">support@tung.codes</a> &middot;
        <a href="/privacy" style="color:#087455;">Privacy Policy</a> &middot;
        <a href="/terms" style="color:#087455;">Terms of Service</a> &middot;
        <a href="/" style="color:#087455;">Open MailVault</a>
      </footer>
    </article>
  </main>
</body>
</html>`;
}

/** Public legal routes required for Google OAuth In-Production verification and commercial SaaS checkout. */
export const legalRoute = new Hono<AppEnv>()
  .get("/privacy", (c) =>
    c.html(
      legalPageHtml({
        title: "Privacy Policy / Chính sách Bảo mật",
        subtitle: "Effective Date: December 2026 — MailVault BYOC Sovereign Cloud (mail.tung.codes)",
        sections: [
          {
            heading: "1. Sovereign BYOC Architecture / Kiến trúc BYOC Chủ quyền",
            body: "MailVault is a Bring-Your-Own-Cloudflare orchestration control plane. Customer email bodies, MIME archives (.eml), attachments, and mailbox databases reside inside the customer's own Cloudflare account (D1, R2, Queues, and Workers).",
          },
          {
            heading: "2. Account & Google OAuth Data / Dữ liệu Tài khoản & Google OAuth",
            body: "When you register or sign in with Google on mail.tung.codes, MailVault requests only minimal OpenID Connect scopes (openid, email, profile) to verify identity, display your profile name/avatar, and manage workspace sessions. We never access your external Gmail inbox or Google Drive.",
          },
          {
            heading: "3. Cloudflare API Tokens / Mã token Cloudflare",
            body: "Customers may run in Zero-Retention (Ephemeral) mode, where Cloudflare API tokens are used in memory for provisioning and immediately discarded, or Managed mode, where tokens are encrypted at rest with per-workspace AES-256-GCM envelope keys.",
          },
          {
            heading: "4. Billing & Contact / Thanh toán & Liên hệ",
            body: "Subscription payments are processed securely by Dodo Payments (Selinow.com) and SePay VietQR. MailVault stores only subscription tier status and invoice metadata. For privacy inquiries or deletion requests, email support@tung.codes.",
          },
        ],
      }),
    ),
  )

  .get("/terms", (c) =>
    c.html(
      legalPageHtml({
        title: "Terms of Service / Điều khoản Dịch vụ",
        subtitle: "Effective Date: December 2026 — MailVault BYOC Sovereign Cloud (mail.tung.codes)",
        sections: [
          {
            heading: "1. Service Scope / Phạm vi Dịch vụ",
            body: "MailVault provides automated provisioning, Worker bundle deployment, DNS/Email Routing/Email Sending configuration, and billing orchestration for domains hosted on your Cloudflare account.",
          },
          {
            heading: "2. Customer Responsibilities / Trách nhiệm Khách hàng",
            body: "You must own or be authorized to administer the Cloudflare account and domains you connect, comply with applicable anti-spam regulations (SPF/DKIM/DMARC, CAN-SPAM, GDPR), and protect your Cloudflare API tokens and workspace credentials.",
          },
          {
            heading: "3. Subscriptions & Cancellations / Gói cước & Hủy gia hạn",
            body: "Paid subscriptions (Pro, Team, Agency) are billed monthly via Dodo Payments or SePay VietQR. Cancellation takes effect at the end of the active billing period while your existing Cloudflare D1/R2 mailbox data remains 100% intact inside your own Cloudflare account.",
          },
        ],
      }),
    ),
  );
