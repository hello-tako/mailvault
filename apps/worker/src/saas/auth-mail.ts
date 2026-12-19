import type { EmailLang } from "@mailvault/shared";
import type { Env } from "../env";
import { authEmailFrom } from "../env";
import { isAddressSuppressed } from "../db/suppressions";
import { log, redactEmailForLog } from "../lib/logging";
import { Elapsed, writeMetric } from "../lib/metrics";
import {
  renderTransactionalEmail,
  renderTransactionalText,
  type TransactionalTemplateInput,
} from "../mail/templates";

export type { EmailLang };

export function resolveEmailLang(opts: {
  lang?: string | null;
  acceptLanguage?: string | null;
  currency?: string | null;
  amountLabel?: string | null;
  defaultLang?: EmailLang;
} = {}): EmailLang {
  const explicit = opts.lang?.trim().toLowerCase();
  if (explicit === "en" || explicit === "vi") return explicit;
  if (explicit?.startsWith("en-")) return "en";
  if (explicit?.startsWith("vi-")) return "vi";

  const accept = opts.acceptLanguage?.trim();
  if (accept) {
    const parsed = accept
      .split(",")
      .map((part, idx) => {
        const [rawTag, ...params] = part.trim().split(";");
        const tag = (rawTag ?? "").trim().toLowerCase();
        let q = 1;
        for (const p of params) {
          const m = /^q=([0-9.]+)$/i.exec(p.trim());
          if (m) {
            const v = Number(m[1]);
            if (Number.isFinite(v)) q = v;
          }
        }
        return { tag, q, idx };
      })
      .filter((x) => x.tag && x.tag !== "*" && x.q > 0)
      .sort((a, b) => (b.q !== a.q ? b.q - a.q : a.idx - b.idx));

    for (const item of parsed) {
      if (item.tag === "vi" || item.tag.startsWith("vi-")) return "vi";
      if (item.tag === "en" || item.tag.startsWith("en-")) return "en";
    }
    if (parsed.length > 0) return "en";
  }

  const currency = opts.currency?.trim().toUpperCase();
  if (currency === "USD") return "en";
  if (currency === "VND") return "vi";

  const amount = opts.amountLabel ?? "";
  if (/\$|\bUSD\b/i.test(amount)) return "en";
  if (/\bVND\b|₫/i.test(amount)) return "vi";

  return opts.defaultLang ?? "vi";
}

function renderBrandedPair(
  opts: TransactionalTemplateInput,
  lang: EmailLang,
): { text: string; html: string } {
  const localized: TransactionalTemplateInput = {
    ...opts,
    ctaFallbackHint:
      opts.ctaFallbackHint ??
      (lang === "en"
        ? "Or paste this link into your browser:"
        : "Hoặc dán liên kết sau vào trình duyệt:"),
  };
  return {
    text: renderTransactionalText(localized),
    html: renderTransactionalEmail(localized),
  };
}

async function resolveVerifiedSenderAddress(
  env: Env,
): Promise<{ sendingAddress: string; replyTo: string }> {
  const configured = authEmailFrom(env);
  const atIdx = configured.lastIndexOf("@");
  if (atIdx <= 0) {
    return { sendingAddress: configured, replyTo: configured };
  }
  const local = configured.slice(0, atIdx);
  const host = configured.slice(atIdx + 1).toLowerCase();

  // If AUTH_EMAIL_FROM already specifies a `send.<apex>` sending subdomain (e.g. noreply@send.tung.codes),
  // send directly from it and point Reply-To at the apex domain (`noreply@tung.codes`).
  if (host.startsWith("send.")) {
    return {
      sendingAddress: `${local}@${host}`,
      replyTo: `${local}@${host.slice("send.".length)}`,
    };
  }

  // Otherwise inspect host D1 `domains` to see whether an active `sending_via` subdomain exists.
  const domainRow = env.DB
    ? await env.DB.prepare(
        `SELECT sending_via FROM domains WHERE LOWER(name) = ?1 AND sending_status = 'ENABLED' LIMIT 1`,
      )
        .bind(host)
        .first<{ sending_via: string | null }>()
        .catch(() => null)
    : null;

  const via = domainRow?.sending_via?.trim();
  if (via) {
    return {
      sendingAddress: `${local}@${via}`,
      replyTo: `${local}@${host}`,
    };
  }
  return { sendingAddress: configured, replyTo: configured };
}

async function dispatchTransactionalEmail(
  env: Env,
  params: { template: string; to: string; subject: string; text: string; html: string; bypassInboundDsnSuppression?: boolean },
): Promise<boolean> {
  const recipientDomain = redactEmailForLog(params.to);
  if (!env.EMAIL) {
    log.warn("auth_email_binding_missing", { template: params.template, recipientDomain });
    return false;
  }
  const suppressed = await isAddressSuppressed(env.DB, params.to).catch(() => null);
  if (suppressed && !(params.bypassInboundDsnSuppression && suppressed.source === "INBOUND_DSN")) {
    writeMetric(env, "sending_auth", { outcome: "suppressed", reason: suppressed.reason });
    log.warn("auth_email_suppressed", {
      template: params.template,
      recipientDomain,
      reason: suppressed.reason,
    });
    return false;
  }
  const { sendingAddress, replyTo } = await resolveVerifiedSenderAddress(env);
  const timer = new Elapsed();
  try {
    await env.EMAIL.send({
      from: { email: sendingAddress, name: "MailVault" },
      to: [params.to],
      replyTo,
      subject: params.subject,
      text: params.text,
      html: params.html,
    });
    const dispatchMs = timer.stop();
    writeMetric(env, "sending_auth", { outcome: "accepted", reason: params.template, commitMs: dispatchMs });
    log.info("auth_email_sent", {
      template: params.template,
      senderDomain: redactEmailForLog(sendingAddress),
      recipientDomain,
      dispatchMs,
    });
    return true;
  } catch (err) {
    const dispatchMs = timer.stop();
    writeMetric(env, "sending_auth", { outcome: "failed", reason: params.template, commitMs: dispatchMs });
    log.error("auth_email_send_failed", {
      template: params.template,
      senderDomain: redactEmailForLog(sendingAddress),
      recipientDomain,
      dispatchMs,
      error: err instanceof Error ? err.message : "send_failed",
    });
    return false;
  }
}

export function buildVerificationEmail(input: {
  to: string;
  displayName: string | null;
  verifyUrl: string;
  lang?: EmailLang;
}): { subject: string; text: string; html: string; lang: EmailLang } {
  const lang = resolveEmailLang({ lang: input.lang, defaultLang: "vi" });
  const fallbackName = lang === "en" ? "there" : "bạn";
  const name = input.displayName?.trim() || input.to.split("@")[0] || fallbackName;
  const subject =
    lang === "en"
      ? "Verify your MailVault email address"
      : "Xác minh địa chỉ email MailVault của bạn";
  const { text, html } = renderBrandedPair(
    lang === "en"
      ? {
          preheader: "Your MailVault verification link is valid for 24 hours.",
          heading: "Verify your MailVault account",
          greeting: `Hello ${name},`,
          bodyLines: [
            "Thank you for creating a workspace on MailVault BYOC Sovereign Cloud.",
            "Click the button below to verify your email address and unlock full account security features (valid for 24 hours).",
          ],
          cta: { label: "Verify Email Now", url: input.verifyUrl },
          footnote: "If you did not create a MailVault account, you can safely ignore this email.",
        }
      : {
          preheader: "Liên kết xác minh tài khoản MailVault có hiệu lực trong 24 giờ.",
          heading: "Xác minh tài khoản MailVault",
          greeting: `Xin chào ${name},`,
          bodyLines: [
            "Cảm ơn bạn đã tạo không gian làm việc trên MailVault BYOC Sovereign Cloud.",
            "Nhấn nút bên dưới để xác minh email và kích hoạt đầy đủ tính năng bảo mật tài khoản (liên kết có hiệu lực trong 24 giờ).",
          ],
          cta: { label: "Xác minh Email ngay", url: input.verifyUrl },
          footnote: "Nếu bạn không tạo tài khoản MailVault, bạn có thể an toàn bỏ qua email này.",
        },
    lang,
  );
  return { subject, text, html, lang };
}

export async function sendVerificationEmail(
  env: Env,
  input: { to: string; displayName: string | null; verifyUrl: string; lang?: EmailLang },
): Promise<boolean> {
  const { subject, text, html } = buildVerificationEmail(input);
  return dispatchTransactionalEmail(env, {
    template: "verify_email",
    to: input.to,
    subject,
    text,
    html,
    bypassInboundDsnSuppression: true,
  });
}

export function buildPasswordResetEmail(input: {
  to: string;
  displayName: string | null;
  resetUrl: string;
  lang?: EmailLang;
}): { subject: string; text: string; html: string; lang: EmailLang } {
  const lang = resolveEmailLang({ lang: input.lang, defaultLang: "vi" });
  const fallbackName = lang === "en" ? "there" : "bạn";
  const name = input.displayName?.trim() || input.to.split("@")[0] || fallbackName;
  const subject =
    lang === "en"
      ? "Reset your MailVault password (expires in 30 minutes)"
      : "Đặt lại mật khẩu MailVault (hết hạn sau 30 phút)";
  const { text, html } = renderBrandedPair(
    lang === "en"
      ? {
          preheader: "This one-time password reset link expires in 30 minutes.",
          heading: "Password Reset Request",
          greeting: `Hello ${name},`,
          bodyLines: [
            "We received a request to reset the password for your MailVault account.",
            "Click the button below to choose a new password. This link can only be used once and expires in 30 minutes.",
          ],
          cta: { label: "Reset Password", url: input.resetUrl },
          footnote:
            "Once your password is updated, all existing sessions will be revoked. If you did not request this, you can safely ignore this email.",
        }
      : {
          preheader: "Liên kết đặt lại mật khẩu chỉ dùng một lần và hết hạn sau 30 phút.",
          heading: "Yêu cầu đặt lại mật khẩu",
          greeting: `Xin chào ${name},`,
          bodyLines: [
            "Chúng tôi nhận được yêu cầu khôi phục mật khẩu cho tài khoản MailVault của bạn.",
            "Nhấn nút bên dưới để đặt mật khẩu mới. Liên kết chỉ sử dụng được một lần và sẽ hết hạn sau 30 phút.",
          ],
          cta: { label: "Đặt lại mật khẩu", url: input.resetUrl },
          footnote:
            "Sau khi đổi mật khẩu thành công, toàn bộ phiên đăng nhập cũ sẽ bị thu hồi. Nếu không phải bạn yêu cầu, hãy bỏ qua email này.",
        },
    lang,
  );
  return { subject, text, html, lang };
}

export async function sendPasswordResetEmail(
  env: Env,
  input: { to: string; displayName: string | null; resetUrl: string; lang?: EmailLang },
): Promise<boolean> {
  const { subject, text, html } = buildPasswordResetEmail(input);
  return dispatchTransactionalEmail(env, {
    template: "password_reset",
    to: input.to,
    subject,
    text,
    html,
    bypassInboundDsnSuppression: true,
  });
}

function stripSecretQuery(url: string | null, fallback: string): string {
  if (!url) return fallback;
  try {
    const parsed = new URL(url);
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return fallback;
  }
}

export function buildByocWelcomeTestEmail(input: {
  to: string;
  domainName: string;
  mailboxUrl: string | null;
  lang?: EmailLang;
}): { subject: string; text: string; html: string; lang: EmailLang } {
  const lang = resolveEmailLang({ lang: input.lang, defaultLang: "vi" });
  const targetUrl = stripSecretQuery(input.mailboxUrl, `https://mail.${input.domainName}`);
  const subject =
    lang === "en"
      ? `[MailVault] Your mailbox ${input.to} on Cloudflare is ready`
      : `[MailVault] Hộp thư ${input.to} trên Cloudflare đã sẵn sàng`;
  const { text, html } = renderBrandedPair(
    lang === "en"
      ? {
          preheader: `Domain ${input.domainName} is now live and receiving mail on Cloudflare.`,
          heading: `Mailbox ${input.to} is live`,
          greeting: `Congratulations, ${input.domainName} owner,`,
          bodyLines: [
            "MailVault BYOC Express has finished provisioning your sovereign email infrastructure inside your own Cloudflare account.",
            "If you are reading this message inside your new inbox, live inbound mail delivery is working end-to-end.",
            "For your security, this email never includes your node access key. Open your inbox from the MailVault Console or enter your saved key.",
          ],
          metaRows: [
            { label: "Domain", value: input.domainName },
            { label: "Primary Address", value: input.to },
          ],
          cta: { label: "Open Sovereign Mailbox", url: targetUrl },
          footnote:
            "All email data, R2 attachments, and D1 tables remain 100% under your own Cloudflare account.",
        }
      : {
          preheader: `Tên miền ${input.domainName} đã sẵn sàng nhận thư trên Cloudflare.`,
          heading: `Hộp thư ${input.to} đã hoạt động`,
          greeting: `Chúc mừng chủ sở hữu tên miền ${input.domainName},`,
          bodyLines: [
            "Hệ thống MailVault BYOC Express đã hoàn tất khởi tạo hạ tầng trên tài khoản Cloudflare của chính bạn.",
            "Nếu bạn đọc được email này ngay trong hộp thư mới, toàn bộ luồng nhận thư thực tế đã vận hành thông suốt.",
            "Vì lý do bảo mật, email này không chứa khóa truy cập node. Hãy mở hộp thư từ trang quản trị MailVault hoặc nhập khóa đã lưu.",
          ],
          metaRows: [
            { label: "Tên miền", value: input.domainName },
            { label: "Địa chỉ chính", value: input.to },
          ],
          cta: { label: "Mở Hộp thư Sovereign", url: targetUrl },
          footnote:
            "Dữ liệu email, tệp đính kèm R2 và cơ sở dữ liệu D1 thuộc toàn quyền kiểm soát của tài khoản Cloudflare của bạn.",
        },
    lang,
  );
  return { subject, text, html, lang };
}

/** Sends an immediate live verification email to a customer's newly provisioned BYOC mailbox (never includes access keys). */
export async function sendByocWelcomeTestEmail(
  env: Env,
  input: { to: string; domainName: string; mailboxUrl: string | null; lang?: EmailLang },
): Promise<boolean> {
  const { subject, text, html } = buildByocWelcomeTestEmail(input);
  return dispatchTransactionalEmail(env, {
    template: "byoc_welcome",
    to: input.to,
    subject,
    text,
    html,
  });
}

export function buildWorkspaceInviteEmail(input: {
  to: string;
  workspaceName: string;
  inviterEmail: string;
  role: string;
  inviteUrl: string;
  lang?: EmailLang;
}): { subject: string; text: string; html: string; lang: EmailLang } {
  const lang = resolveEmailLang({ lang: input.lang, defaultLang: "vi" });
  const subject =
    lang === "en"
      ? `[MailVault] You're invited to join workspace ${input.workspaceName}`
      : `[MailVault] Bạn được mời tham gia workspace ${input.workspaceName}`;
  const { text, html } = renderBrandedPair(
    lang === "en"
      ? {
          preheader: `Invitation to join ${input.workspaceName} as ${input.role} (expires in 72 hours).`,
          heading: `You're invited to ${input.workspaceName}`,
          greeting: "Hello,",
          bodyLines: [
            `${input.inviterEmail} invited you to join the "${input.workspaceName}" workspace on MailVault as ${input.role}.`,
            "Click the button below to accept the invitation and set up your access. This link expires in 72 hours.",
          ],
          cta: { label: "Accept Invitation", url: input.inviteUrl },
          footnote: "If you were not expecting this invitation, you can safely ignore this email.",
        }
      : {
          preheader: `Lời mời tham gia ${input.workspaceName} với vai trò ${input.role} (hết hạn sau 72 giờ).`,
          heading: `Lời mời tham gia ${input.workspaceName}`,
          greeting: "Xin chào,",
          bodyLines: [
            `${input.inviterEmail} đã mời bạn tham gia workspace "${input.workspaceName}" trên MailVault với vai trò ${input.role}.`,
            "Nhấn nút bên dưới để chấp nhận lời mời và thiết lập quyền truy cập. Liên kết có hiệu lực trong 72 giờ.",
          ],
          cta: { label: "Chấp nhận lời mời", url: input.inviteUrl },
          footnote: "Nếu bạn không mong đợi lời mời này, hãy bỏ qua email này.",
        },
    lang,
  );
  return { subject, text, html, lang };
}

export async function sendWorkspaceInviteEmail(
  env: Env,
  input: {
    to: string;
    workspaceName: string;
    inviterEmail: string;
    role: string;
    inviteUrl: string;
    lang?: EmailLang;
  },
): Promise<boolean> {
  const { subject, text, html } = buildWorkspaceInviteEmail(input);
  return dispatchTransactionalEmail(env, {
    template: "workspace_invite",
    to: input.to,
    subject,
    text,
    html,
    bypassInboundDsnSuppression: true,
  });
}

export function buildBillingNotificationEmail(input: {
  to: string;
  event: "receipt" | "renewed" | "payment_failed" | "cancelled";
  plan: string;
  amountLabel?: string;
  periodEnd?: string | null;
  billingUrl: string;
  lang?: EmailLang;
}): { subject: string; text: string; html: string; lang: EmailLang } {
  const lang = resolveEmailLang({
    lang: input.lang,
    amountLabel: input.amountLabel,
    defaultLang: "vi",
  });

  const copy =
    lang === "en"
      ? {
          receipt: {
            subject: `[MailVault] Payment receipt for ${input.plan} plan`,
            heading: `${input.plan} plan activated`,
            lines: [
              `Thank you for upgrading to MailVault ${input.plan}.`,
              input.amountLabel
                ? `Amount paid: ${input.amountLabel}.`
                : "Your payment has been confirmed.",
            ],
          },
          renewed: {
            subject: `[MailVault] Your ${input.plan} plan has been renewed`,
            heading: `${input.plan} plan renewed`,
            lines: [
              `Your MailVault ${input.plan} subscription has been renewed successfully.`,
              input.periodEnd ? `Current billing period ends on ${input.periodEnd.slice(0, 10)}.` : "",
            ].filter(Boolean),
          },
          payment_failed: {
            subject: `[MailVault] Payment failed for your ${input.plan} plan`,
            heading: "Action required: update your payment method",
            lines: [
              `We could not process your renewal payment for the ${input.plan} plan. You have a 3-day grace period to update your payment method before your workspace reverts to FREE.`,
            ],
          },
          cancelled: {
            subject: `[MailVault] Cancellation confirmation for ${input.plan} plan`,
            heading: `${input.plan} plan cancelled`,
            lines: [
              input.periodEnd
                ? `Your ${input.plan} subscription is scheduled to cancel and will end on ${input.periodEnd.slice(0, 10)}.`
                : `Your ${input.plan} subscription has ended and your workspace has returned to the FREE plan.`,
            ],
          },
        }[input.event]
      : {
          receipt: {
            subject: `[MailVault] Biên lai thanh toán gói ${input.plan}`,
            heading: `Gói ${input.plan} đã được kích hoạt`,
            lines: [
              `Cảm ơn bạn đã nâng cấp lên MailVault ${input.plan}.`,
              input.amountLabel ? `Số tiền thanh toán: ${input.amountLabel}.` : "Thanh toán của bạn đã được xác nhận.",
            ],
          },
          renewed: {
            subject: `[MailVault] Gia hạn thành công gói ${input.plan}`,
            heading: `Đã gia hạn gói ${input.plan}`,
            lines: [
              `Gói đăng ký MailVault ${input.plan} của bạn đã được gia hạn thành công.`,
              input.periodEnd ? `Chu kỳ hiện tại đến hết ngày ${input.periodEnd.slice(0, 10)}.` : "",
            ].filter(Boolean),
          },
          payment_failed: {
            subject: `[MailVault] Thanh toán gia hạn gói ${input.plan} không thành công`,
            heading: "Cần cập nhật phương thức thanh toán",
            lines: [
              `Giao dịch gia hạn gói ${input.plan} không thể hoàn tất. Bạn có 3 ngày ân hạn để cập nhật thẻ trước khi workspace chuyển về gói FREE.`,
            ],
          },
          cancelled: {
            subject: `[MailVault] Xác nhận hủy gói ${input.plan}`,
            heading: `Gói ${input.plan} đã được hủy`,
            lines: [
              input.periodEnd
                ? `Gói ${input.plan} đã được đặt lịch hủy và sẽ kết thúc vào ngày ${input.periodEnd.slice(0, 10)}.`
                : `Gói ${input.plan} của bạn đã kết thúc và workspace đã chuyển về gói FREE.`,
            ],
          },
        }[input.event];

  const { text, html } = renderBrandedPair(
    {
      preheader: copy.heading,
      heading: copy.heading,
      greeting: lang === "en" ? "Hello," : "Xin chào,",
      bodyLines: copy.lines,
      cta: {
        label: lang === "en" ? "Open Billing Settings" : "Mở trang Thanh toán",
        url: input.billingUrl,
      },
      footnote:
        lang === "en"
          ? "Your BYOC mailbox data on Cloudflare is never deleted when your plan changes."
          : "Dữ liệu hộp thư BYOC trên Cloudflare của bạn không bao giờ bị xóa khi thay đổi gói.",
    },
    lang,
  );
  return { subject: copy.subject, text, html, lang };
}

export async function sendBillingNotificationEmail(
  env: Env,
  input: {
    to: string;
    event: "receipt" | "renewed" | "payment_failed" | "cancelled";
    plan: string;
    amountLabel?: string;
    periodEnd?: string | null;
    billingUrl: string;
    lang?: EmailLang;
  },
): Promise<boolean> {
  const { subject, text, html } = buildBillingNotificationEmail(input);
  return dispatchTransactionalEmail(env, {
    template: `billing_${input.event}`,
    to: input.to,
    subject,
    text,
    html,
    bypassInboundDsnSuppression: true,
  });
}
