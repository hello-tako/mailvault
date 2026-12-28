/** Sample messages for e2e + screenshots, delivered through wrangler dev's local email endpoint. */
export function notionMail(to: string): string {
  const b = "b-" + Math.random().toString(36).slice(2);
  return [
    "From: Notion <notify@mail.notion.so>",
    `To: ${to}`,
    "Subject: =?utf-8?B?" + Buffer.from("Mã đăng nhập Notion của bạn", "utf8").toString("base64") + "?=",
    "Date: " + new Date().toUTCString(),
    `Message-ID: <n-${Math.random().toString(36).slice(2)}@mail.notion.so>`,
    "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=mail.notion.so; dkim=pass header.d=notion.so; dmarc=pass",
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${b}"`,
    "",
    `--${b}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Xin chào, đây là mã đăng nhập tạm thời của bạn: 482913. Mã có hiệu lực trong 10 phút.",
    "https://www.notion.so/loginwithemail?token=demo",
    `--${b}`,
    "Content-Type: text/html; charset=utf-8",
    "",
    '<div style="font-family:sans-serif"><img src="https://www.notion.so/images/logo.png" alt="logo" width="40"><h2>Notion</h2><p>Xin chào,</p><p>Đây là mã đăng nhập tạm thời của bạn. Mã có hiệu lực trong 10 phút:</p><p style="font:700 26px monospace;letter-spacing:.12em;padding:12px;border:1px dashed #bbb;text-align:center">482913</p><p><a href="https://www.notion.so/loginwithemail?token=demo">Đăng nhập bằng link</a></p><p style="color:#888;font-size:12px">Nếu bạn không yêu cầu đăng nhập, hãy bỏ qua thư này.<img src="https://track.example/p.gif" width="1" height="1"></p><script>alert(1)</script></div>',
    `--${b}--`,
    "",
  ].join("\r\n");
}

export function discordMail(to: string): string {
  return [
    "From: Discord <noreply@discord.com>",
    `To: ${to}`,
    "Subject: =?utf-8?B?" + Buffer.from("Xác minh địa chỉ email", "utf8").toString("base64") + "?=",
    "Date: " + new Date().toUTCString(),
    `Message-ID: <d-${Math.random().toString(36).slice(2)}@discord.com>`,
    "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass header.d=discord.com; dmarc=pass",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Nhấn nút “Verify Email” để hoàn tất đăng ký tài khoản: https://discord.com/verify?token=demo",
    "",
  ].join("\r\n");
}

export function bankMail(to: string): string {
  return [
    "From: Vietcombank <otp@info.vietcombank.com.vn>",
    `To: ${to}`,
    "Subject: Ma OTP giao dich",
    "Date: " + new Date().toUTCString(),
    `Message-ID: <v-${Math.random().toString(36).slice(2)}@vietcombank.com.vn>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Ma OTP cua quy khach la 112233",
    "",
  ].join("\r\n");
}

export async function deliver(base: string, to: string, raw: string): Promise<string> {
  const from = /^From:.*<([^>]+)>/m.exec(raw)?.[1] ?? "x@example.com";
  for (const p of ["/cdn-cgi/local/email", "/cdn-cgi/handler/email"]) {
    const r = await fetch(`${base}${p}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { method: "POST", body: raw });
    const text = await r.text();
    if (r.status !== 404) return `${r.status} ${text}`;
  }
  throw new Error("no local email endpoint");
}

/** Hostile HTML for the real-browser XSS check (REVIEW.md §A1); no dialog may ever open. */
export function xssMail(to: string): string {
  const html = [
    "<p>XSS-E2E</p>",
    "<script>alert('script')</script>",
    "<img src=x onerror=\"alert('img')\">",
    "<svg onload=\"alert('svg')\"><circle r=1 /></svg>",
    "<a id=js href=\"javascript:alert('href')\">click</a>",
    "<details open ontoggle=\"alert('toggle')\"><summary>s</summary></details>",
    "<math><mtext><table><mglyph><style><img src=x onerror=\"alert('mxss')\"></style></mglyph></table></mtext></math>",
    "<iframe srcdoc=\"<script>alert('iframe')</script>\"></iframe>",
    "<form action=\"https://evil.example\"><input name=pw></form>",
    "<meta http-equiv=refresh content=\"0;url=https://evil.example\">",
  ].join("");
  return [
    "From: Tester <qa@example.com>",
    `To: ${to}`,
    "Subject: xss corpus",
    `Message-ID: <x-${Math.random().toString(36).slice(2)}@example.com>`,
    "Date: " + new Date().toUTCString(),
    "MIME-Version: 1.0",
    "Content-Type: text/html; charset=utf-8",
    "",
    html,
    "",
  ].join("\r\n");
}
