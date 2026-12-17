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

function renderBrandedPair(opts: TransactionalTemplateInput): { text: string; html: string } {
  return {
    text: renderTransactionalText(opts),
    html: renderTransactionalEmail(opts),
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

export async function sendVerificationEmail(
  env: Env,
  input: { to: string; displayName: string | null; verifyUrl: string },
): Promise<boolean> {
  const name = input.displayName?.trim() || input.to.split("@")[0] || "bạn";
  const subject = "Xác minh địa chỉ email MailVault của bạn";
  const { text, html } = renderBrandedPair({
    preheader: "Liên kết xác minh tài khoản MailVault có hiệu lực trong 24 giờ.",
    heading: "Xác minh tài khoản MailVault",
    greeting: `Xin chào ${name},`,
    bodyLines: [
      "Cảm ơn bạn đã tạo không gian làm việc trên MailVault BYOC Sovereign Cloud.",
      "Nhấn nút bên dưới để xác minh email và kích hoạt đầy đủ tính năng bảo mật tài khoản (liên kết có hiệu lực trong 24 giờ).",
    ],
    cta: { label: "Xác minh Email ngay", url: input.verifyUrl },
    footnote: "Nếu bạn không tạo tài khoản MailVault, bạn có thể an toàn bỏ qua email này.",
  });
  return dispatchTransactionalEmail(env, {
    template: "verify_email",
    to: input.to,
    subject,
    text,
    html,
    bypassInboundDsnSuppression: true,
  });
}

export async function sendPasswordResetEmail(
  env: Env,
  input: { to: string; displayName: string | null; resetUrl: string },
): Promise<boolean> {
  const name = input.displayName?.trim() || input.to.split("@")[0] || "bạn";
  const subject = "Đặt lại mật khẩu MailVault (hết hạn sau 30 phút)";
  const { text, html } = renderBrandedPair({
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
  });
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

/** Sends an immediate live verification email to a customer's newly provisioned BYOC mailbox (never includes access keys). */
export async function sendByocWelcomeTestEmail(
  env: Env,
  input: { to: string; domainName: string; mailboxUrl: string | null },
): Promise<boolean> {
  const targetUrl = stripSecretQuery(input.mailboxUrl, `https://mail.${input.domainName}`);
  const subject = `[MailVault] Hộp thư ${input.to} trên Cloudflare đã sẵn sàng`;
  const { text, html } = renderBrandedPair({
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
  });
  return dispatchTransactionalEmail(env, {
    template: "byoc_welcome",
    to: input.to,
    subject,
    text,
    html,
  });
}

export async function sendWorkspaceInviteEmail(
  env: Env,
  input: { to: string; workspaceName: string; inviterEmail: string; role: string; inviteUrl: string },
): Promise<boolean> {
  const subject = `[MailVault] Bạn được mời tham gia workspace ${input.workspaceName}`;
  const { text, html } = renderBrandedPair({
    preheader: `Lời mời tham gia ${input.workspaceName} với vai trò ${input.role} (hết hạn sau 72 giờ).`,
    heading: `Lời mời tham gia ${input.workspaceName}`,
    greeting: "Xin chào,",
    bodyLines: [
      `${input.inviterEmail} đã mời bạn tham gia workspace "${input.workspaceName}" trên MailVault với vai trò ${input.role}.`,
      "Nhấn nút bên dưới để chấp nhận lời mời và thiết lập quyền truy cập. Liên kết có hiệu lực trong 72 giờ.",
    ],
    cta: { label: "Chấp nhận lời mời", url: input.inviteUrl },
    footnote: "Nếu bạn không mong đợi lời mời này, hãy bỏ qua email này.",
  });
  return dispatchTransactionalEmail(env, {
    template: "workspace_invite",
    to: input.to,
    subject,
    text,
    html,
    bypassInboundDsnSuppression: true,
  });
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
  },
): Promise<boolean> {
  const copy = {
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

  const { text, html } = renderBrandedPair({
    preheader: copy.heading,
    heading: copy.heading,
    greeting: "Xin chào,",
    bodyLines: copy.lines,
    cta: { label: "Mở trang Thanh toán", url: input.billingUrl },
    footnote: "Dữ liệu hộp thư BYOC trên Cloudflare của bạn không bao giờ bị xóa khi thay đổi gói.",
  });
  return dispatchTransactionalEmail(env, {
    template: `billing_${input.event}`,
    to: input.to,
    subject: copy.subject,
    text,
    html,
    bypassInboundDsnSuppression: true,
  });
}
