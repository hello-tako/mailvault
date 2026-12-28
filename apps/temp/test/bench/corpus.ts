/**
 * Synthetic 200-message corpus for the email() CPU benchmark (REVIEW.md §B2).
 * Fully generated from a seeded PRNG: no real personal mail is ever used. The mix is shaped
 * like what a temp inbox receives: OTP mails in VI/EN/JA, HTML newsletters, base64 and
 * quoted-printable bodies, ISO-2022-JP / Shift_JIS subjects, attachments up to ~1.5 MiB,
 * deep multiparts, hostile header floods, bank senders and spoofed mail.
 */

function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua".split(" ");
const VI = "Xin chào bạn mã xác minh của bạn là vui lòng không chia sẻ mã này với bất kỳ ai hiệu lực trong phút".split(" ");
const JA = "認証コード は 以下 の 通り です 有効 期限 は 10 分 です このメール に 心当たり が ない 場合 は 破棄 して ください".split(" ");

export interface CorpusMail {
  kind: string;
  from: string;
  raw: Uint8Array;
}

const b64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64").replace(/.{76}/g, "$&\r\n");
const qp = (s: string) =>
  Buffer.from(s, "utf8")
    .toString("binary")
    .replace(/[^\x20-\x3c\x3e-\x7e]/g, (c: string) => "=" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"))
    .replace(/.{72}/g, "$&=\r\n");
const encWord = (s: string) => `=?utf-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;

export function buildCorpus(to = "mint.otter.7xk2q9@sunbox.example", n = 200, seed = 42): CorpusMail[] {
  const r = prng(seed);
  const pick = <T>(a: readonly T[]) => a[Math.floor(r() * a.length)]!;
  const code = () => String(Math.floor(r() * 900_000) + 100_000);
  const words = (list: readonly string[], k: number) => Array.from({ length: k }, () => pick(list)).join(" ");
  const id = () => Math.floor(r() * 1e12).toString(36);
  const head = (from: string, subject: string, ct: string, extra: string[] = []) =>
    [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      "Date: Mon, 28 Dec 2026 10:43:00 +0900",
      `Message-ID: <${id()}@example.net>`,
      "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=example.net; dkim=pass header.d=example.net; dmarc=pass",
      "MIME-Version: 1.0",
      ...extra,
      `Content-Type: ${ct}`,
    ].join("\r\n");

  const kinds: [string, number, () => { from: string; text: string | Uint8Array }][] = [
    [
      "otp-plain-en",
      30,
      () => {
        const from = "Acme <no-reply@acme.example.net>";
        return { from, text: `${head(from, `Your code is ${code()}`, "text/plain; charset=utf-8")}\r\n\r\nUse ${code()} to sign in.\r\n${words(WORDS, 60)}\r\n` };
      },
    ],
    [
      "otp-qp-vi",
      25,
      () => {
        const from = "Shop <otp@shop.example.vn>";
        const body = `${words(VI, 40)} ${code()}. ${words(VI, 80)}`;
        return { from, text: `${head(from, encWord("Mã xác minh của bạn"), "text/plain; charset=utf-8", ["Content-Transfer-Encoding: quoted-printable"])}\r\n\r\n${qp(body)}\r\n` };
      },
    ],
    [
      "otp-b64-ja",
      20,
      () => {
        const from = "Service <info@service.example.jp>";
        const body = `${words(JA, 30)} 認証コード：${code()} ${words(JA, 60)}`;
        return { from, text: `${head(from, "=?ISO-2022-JP?B?GyRCRy5ESiUzITwlSRsoQg==?=", "text/plain; charset=utf-8", ["Content-Transfer-Encoding: base64"])}\r\n\r\n${b64(body)}\r\n` };
      },
    ],
    [
      "newsletter-html",
      40,
      () => {
        const from = "News <letters@news.example.com>";
        const b = `b${id()}`;
        const rows = Array.from({ length: 150 + Math.floor(r() * 450) }, (_, i) => `<tr><td style="padding:8px;font:14px sans-serif"><a href="https://news.example.com/a/${i}?utm_source=x">${words(WORDS, 12)}</a><img src="https://cdn.example.com/${i}.png" width="80"></td></tr>`).join("");
        const html = `<!doctype html><html><body><table>${rows}</table></body></html>`;
        return {
          from,
          text: `${head(from, "Weekly digest", `multipart/alternative; boundary="${b}"`)}\r\n\r\n--${b}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${words(WORDS, 400)}\r\n--${b}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${qp(html)}\r\n--${b}--\r\n`,
        };
      },
    ],
    [
      "attachment-1.5MiB",
      15,
      () => {
        const from = "Billing <billing@vendor.example.org>";
        const b = `m${id()}`;
        const blob = new Uint8Array(700_000 + Math.floor(r() * 400_000)).map(() => Math.floor(r() * 256));
        return {
          from,
          text: `${head(from, "Invoice attached", `multipart/mixed; boundary="${b}"`)}\r\n\r\n--${b}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nYour invoice ${code()} is attached.\r\n--${b}\r\nContent-Type: application/pdf; name="invoice.pdf"\r\nContent-Disposition: attachment; filename="invoice.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(blob)}\r\n--${b}--\r\n`,
        };
      },
    ],
    [
      "deep-multipart",
      20,
      () => {
        const from = "App <hello@app.example.io>";
        let inner = `Content-Type: text/html; charset=utf-8\r\n\r\n<p>Verification code <b>${code()}</b></p>${"<div>x</div>".repeat(500)}\r\n`;
        for (let d = 0; d < 6; d++) {
          const b = `d${d}${id()}`;
          inner = `Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n--${b}\r\n${inner}--${b}\r\nContent-Type: text/plain\r\n\r\nfiller ${d}\r\n--${b}--\r\n`;
        }
        return { from, text: `${head(from, "Nested", "text/plain").replace(/\r\nContent-Type: text\/plain$/, "")}\r\n${inner}` };
      },
    ],
    [
      "header-flood",
      15,
      () => {
        const from = "Spam <x@spam.example.biz>";
        const flood = Array.from({ length: 1500 }, (_, i) => `X-Junk-${i}: ${words(WORDS, 6)}`).join("\r\n");
        return { from, text: `${head(from, "Hello", "text/plain; charset=utf-8", [flood])}\r\n\r\n${words(WORDS, 30)}\r\n` };
      },
    ],
    [
      "bank-sender",
      15,
      () => {
        const from = "Vietcombank <otp@info.vietcombank.com.vn>";
        return { from, text: `${head(from, `Ma OTP ${code()}`, "text/plain; charset=utf-8")}\r\n\r\nMa OTP cua quy khach la ${code()}\r\n` };
      },
    ],
    [
      "spoofed",
      20,
      () => {
        const from = "Support <help@bigbrand.example.com>";
        return {
          from,
          text: `${head(from, `Code ${code()}`, "text/plain; charset=utf-8").replace("spf=pass", "spf=fail").replace("dkim=pass", "dkim=fail").replace("dmarc=pass", "dmarc=fail")}\r\n\r\nYour code ${code()}\r\n`,
        };
      },
    ],
  ];

  const out: CorpusMail[] = [];
  for (const [kind, count, make] of kinds) {
    for (let i = 0; i < count; i++) {
      const m = make();
      out.push({ kind, from: m.from.replace(/^.*<|>$/g, ""), raw: typeof m.text === "string" ? new Uint8Array(Buffer.from(m.text, "utf8")) : m.text });
    }
  }
  return out.slice(0, n);
}
