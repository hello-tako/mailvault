import type { Env } from "../env";
import { authEmailFrom } from "../env";
import { log } from "../lib/logging";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderBrandedEmail(opts: {
  heading: string;
  greeting: string;
  bodyLines: string[];
  ctaLabel: string;
  ctaUrl: string;
  footnote: string;
}): string {
  const safeUrl = escapeHtml(opts.ctaUrl);
  const paragraphs = opts.bodyLines
    .map(
      (line) =>
        `<p style="margin:0 0 14px;color:#334155;font-size:15px;line-height:1.6;">${escapeHtml(line)}</p>`,
    )
    .join("");
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f6f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;">
    <tr>
      <td style="padding:22px 28px;background:#0b0d12;color:#e9edf5;">
        <strong style="font-size:18px;letter-spacing:-0.02em;color:#35d6a4;">MailVault</strong>
        <span style="font-size:12px;color:#97a2b5;margin-left:8px;">BYOC Sovereign Cloud</span>
      </td>
    </tr>
    <tr>
      <td style="padding:28px;">
        <h1 style="margin:0 0 14px;font-size:20px;color:#0f172a;">${escapeHtml(opts.heading)}</h1>
        <p style="margin:0 0 14px;color:#0f172a;font-size:15px;">${escapeHtml(opts.greeting)}</p>
        ${paragraphs}
        <p style="margin:22px 0;">
          <a href="${safeUrl}" style="display:inline-block;padding:12px 22px;background:#087455;color:#ffffff;text-decoration:none;border-radius:9px;font-weight:700;font-size:15px;">${escapeHtml(opts.ctaLabel)}</a>
        </p>
        <p style="margin:0 0 10px;color:#64748b;font-size:12px;word-break:break-all;">Hoặc dán liên kết sau vào trình duyệt: ${safeUrl}</p>
        <p style="margin:16px 0 0;padding-top:14px;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;line-height:1.5;">${escapeHtml(opts.footnote)}</p>
      </td>
    </tr>
  </table>
</body></html>`;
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
  params: { to: string; subject: string; text: string; html: string },
): Promise<boolean> {
  if (!env.EMAIL) {
    log.warn("auth_email_binding_missing", { to: params.to, subject: params.subject });
    return false;
  }
  const { sendingAddress, replyTo } = await resolveVerifiedSenderAddress(env);
  try {
    await env.EMAIL.send({
      from: { email: sendingAddress, name: "MailVault" },
      to: [params.to],
      replyTo,
      subject: params.subject,
      text: params.text,
      html: params.html,
    });
    log.info("auth_email_sent", { from: sendingAddress, replyTo, to: params.to, subject: params.subject });
    return true;
  } catch (err) {
    log.error("auth_email_send_failed", {
      from: sendingAddress,
      to: params.to,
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
  const text = [
    `Xin chào ${name},`,
    "",
    "Cảm ơn bạn đã đăng ký tài khoản MailVault BYOC Cloud.",
    "Vui lòng mở liên kết dưới đây trong vòng 24 giờ để xác minh địa chỉ email của bạn:",
    input.verifyUrl,
    "",
    "Nếu bạn không thực hiện yêu cầu này, hãy bỏ qua email này.",
  ].join("\n");
  const html = renderBrandedEmail({
    heading: "Xác minh tài khoản MailVault",
    greeting: `Xin chào ${name},`,
    bodyLines: [
      "Cảm ơn bạn đã tạo không gian làm việc trên MailVault BYOC Sovereign Cloud.",
      "Nhấn nút bên dưới để xác minh email và kích hoạt đầy đủ tính năng bảo mật tài khoản (liên kết có hiệu lực trong 24 giờ).",
    ],
    ctaLabel: "Xác minh Email ngay",
    ctaUrl: input.verifyUrl,
    footnote: "Nếu bạn không tạo tài khoản MailVault, bạn có thể an toàn bỏ qua email này.",
  });
  return dispatchTransactionalEmail(env, { to: input.to, subject, text, html });
}

export async function sendPasswordResetEmail(
  env: Env,
  input: { to: string; displayName: string | null; resetUrl: string },
): Promise<boolean> {
  const name = input.displayName?.trim() || input.to.split("@")[0] || "bạn";
  const subject = "Đặt lại mật khẩu MailVault (hết hạn sau 30 phút)";
  const text = [
    `Xin chào ${name},`,
    "",
    "Chúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản MailVault của bạn.",
    "Mở liên kết dưới đây trong vòng 30 phút để tạo mật khẩu mới:",
    input.resetUrl,
    "",
    "Sau khi đổi mật khẩu, toàn bộ các phiên đăng nhập cũ sẽ tự động bị đăng xuất để bảo vệ tài khoản.",
    "Nếu bạn không yêu cầu đặt lại mật khẩu, hãy bỏ qua email này.",
  ].join("\n");
  const html = renderBrandedEmail({
    heading: "Yêu cầu đặt lại mật khẩu",
    greeting: `Xin chào ${name},`,
    bodyLines: [
      "Chúng tôi nhận được yêu cầu khôi phục mật khẩu cho tài khoản MailVault của bạn.",
      "Nhấn nút bên dưới để đặt mật khẩu mới. Liên kết chỉ sử dụng được một lần và sẽ hết hạn sau 30 phút.",
    ],
    ctaLabel: "Đặt lại mật khẩu",
    ctaUrl: input.resetUrl,
    footnote:
      "Sau khi đổi mật khẩu thành công, toàn bộ phiên đăng nhập cũ sẽ bị thu hồi. Nếu không phải bạn yêu cầu, hãy bỏ qua email này.",
  });
  return dispatchTransactionalEmail(env, { to: input.to, subject, text, html });
}

/** Sends an immediate live verification email to a customer's newly provisioned BYOC mailbox. */
export async function sendByocWelcomeTestEmail(
  env: Env,
  input: { to: string; domainName: string; mailboxUrl: string | null },
): Promise<boolean> {
  const targetUrl = input.mailboxUrl ?? `https://mail.${input.domainName}`;
  const subject = `[MailVault] Hộp thư ${input.to} trên Cloudflare đã sẵn sàng`;
  const text = [
    `Chúc mừng! Tên miền ${input.domainName} đã được cấu hình tự động trên hạ tầng Cloudflare của chính bạn.`,
    "",
    `Địa chỉ hộp thư chính: ${input.to}`,
    `Mở hộp thư riêng: ${targetUrl}`,
    "",
    "Email này được gửi trực tiếp qua Cloudflare Email Sending để xác nhận luồng nhận thư đang hoạt động 100%.",
  ].join("\n");
  const html = renderBrandedEmail({
    heading: `Hộp thư ${input.to} đã hoạt động`,
    greeting: `Chúc mừng chủ sở hữu tên miền ${input.domainName},`,
    bodyLines: [
      "Hệ thống MailVault BYOC Express đã hoàn tất khởi tạo D1 Database, R2 Storage, Cloudflare Queues, Email Routing MX/SPF/DKIM và Worker Data Plane ngay trong tài khoản Cloudflare của bạn.",
      "Nếu bạn đọc được email này ngay trong hộp thư mới, toàn bộ luồng nhận thư thực tế đã vận hành thông suốt.",
    ],
    ctaLabel: "Mở Hộp thư Sovereign",
    ctaUrl: targetUrl,
    footnote:
      "Dữ liệu email, tệp đính kèm R2 và cơ sở dữ liệu D1 thuộc toàn quyền kiểm soát của tài khoản Cloudflare của bạn.",
  });
  return dispatchTransactionalEmail(env, { to: input.to, subject, text, html });
}
