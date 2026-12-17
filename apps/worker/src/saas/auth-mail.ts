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
  params: { template: string; to: string; subject: string; text: string; html: string },
): Promise<boolean> {
  const recipientDomain = redactEmailForLog(params.to);
  if (!env.EMAIL) {
    log.warn("auth_email_binding_missing", { template: params.template, recipientDomain });
    return false;
  }
  const suppressed = await isAddressSuppressed(env.DB, params.to);
  if (suppressed) {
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
  });
}

/** Sends an immediate live verification email to a customer's newly provisioned BYOC mailbox. */
export async function sendByocWelcomeTestEmail(
  env: Env,
  input: { to: string; domainName: string; mailboxUrl: string | null },
): Promise<boolean> {
  const targetUrl = input.mailboxUrl ?? `https://mail.${input.domainName}`;
  const subject = `[MailVault] Hộp thư ${input.to} trên Cloudflare đã sẵn sàng`;
  const { text, html } = renderBrandedPair({
    preheader: `Tên miền ${input.domainName} đã sẵn sàng nhận thư trên Cloudflare.`,
    heading: `Hộp thư ${input.to} đã hoạt động`,
    greeting: `Chúc mừng chủ sở hữu tên miền ${input.domainName},`,
    bodyLines: [
      "Hệ thống MailVault BYOC Express đã hoàn tất khởi tạo hạ tầng trên tài khoản Cloudflare của chính bạn.",
      "Nếu bạn đọc được email này ngay trong hộp thư mới, toàn bộ luồng nhận thư thực tế đã vận hành thông suốt.",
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
