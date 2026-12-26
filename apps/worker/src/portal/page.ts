/**
 * The customer's page: one number, nothing else.
 *
 * It is served as one HTML document with no build step, no service worker and no session —
 * the token in the URL is the whole credential. Everything readable comes from
 * `GET /c/:token/code`, and the page writes it with `textContent` only, because the string it
 * is about to display came out of somebody's email.
 */

/**
 * Every string is data, never code: the labels go out as one JSON object and the page formats
 * the age of a code by substituting into `{s}` / `{m}` rather than by shipping a function.
 */
const STRINGS = {
  vi: {
    title: "Mã xác nhận",
    codeLabel: "Mã của bạn",
    waiting: "Đang chờ mã… trang sẽ tự cập nhật",
    copy: "Sao chép",
    copied: "Đã sao chép",
    ageSeconds: "{s} giây trước",
    ageMinutes: "{m} phút trước",
    alias: "Email nhận mã",
    expires: "Link hết hạn lúc",
    expired: "Link này đã hết hạn. Hãy liên hệ nơi bạn mua để lấy link mới.",
    spent: "Link này đã được xem đủ số lần. Hãy liên hệ nơi bạn mua để lấy link mới.",
    invalid: "Link không hợp lệ. Hãy kiểm tra lại đường dẫn bạn được đưa.",
    note: "Trang chỉ hiện mã mới nhất trong 30 phút, và chỉ từ thư đã được xác thực.",
  },
  en: {
    title: "Verification code",
    codeLabel: "Your code",
    waiting: "Waiting for the code… this page refreshes itself",
    copy: "Copy",
    copied: "Copied",
    ageSeconds: "{s}s ago",
    ageMinutes: "{m}m ago",
    alias: "Code goes to",
    expires: "Link expires at",
    expired: "This link has expired. Ask the seller for a new one.",
    spent: "This link has been viewed enough times. Ask the seller for a new one.",
    invalid: "This link is not valid. Check the address you were given.",
    note: "Only the newest code from the last 30 minutes is shown, and only from verified mail.",
  },
} as const;

const CSS = `
:root { color-scheme: light dark; --page:#12352b; --fg:#14201b; --muted:#55635c; --line:#dcded6; --card:#fff; --accent:#c2381a; --on-accent:#fff; --tint:#fdeee8; }
@media (prefers-color-scheme: dark) { :root { --page:#0a100e; --fg:#eaf0ec; --muted:#aebdb5; --line:#2e3c36; --card:#151d1a; --accent:#ff8a66; --on-accent:#2a0a02; --tint:#2f1a13; } }
* { box-sizing: border-box }
body { margin:0; min-height:100svh; display:grid; place-items:center; background:var(--page); color:var(--fg);
  font:16px/1.5 "Be Vietnam Pro",system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif; padding:24px 16px }
main { width:100%; max-width:420px; background:var(--card); border-radius:24px; padding:32px 24px; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,.3) }
h1 { margin:0; font-size:22px; font-weight:750; letter-spacing:-.02em }
#code { margin:20px 0 8px; padding:22px 8px; border:2px dashed var(--accent); border-radius:16px; background:var(--tint); color:var(--accent);
  font:600 clamp(40px,13vw,60px)/1.1 "IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing:.08em; word-break:break-all }
#code.empty { border-color:var(--line); background:transparent; color:var(--muted); font-weight:400 }
#age { color:var(--muted); font-size:14px; min-height:20px }
#status { color:var(--muted); font-size:15px; margin:12px 0 0 }
button { width:100%; margin-top:16px; min-height:52px; padding:0 20px; font:700 16px/1 system-ui,sans-serif; color:var(--on-accent); background:var(--accent);
  border:0; border-radius:999px; cursor:pointer }
button[hidden] { display:none }
button:hover { filter:brightness(1.07) }
button:focus-visible { outline:3px solid var(--fg); outline-offset:2px }
dl { margin:24px 0 0; padding-top:16px; border-top:1px solid var(--line); display:grid; gap:4px; font-size:13px; color:var(--muted) }
dd { margin:0 0 8px; font-family:"IBM Plex Mono",ui-monospace,Menlo,monospace; color:var(--fg); word-break:break-all }
footer { margin-top:8px; font-size:12px; color:var(--muted) }
`;

const APP = `
const T = STRINGS[LANG];
const codeEl = document.getElementById('code');
const ageEl = document.getElementById('age');
const statusEl = document.getElementById('status');
const copyEl = document.getElementById('copy');
let timer = 0;

function ageText(s) {
  return (s < 60 ? T.ageSeconds : T.ageMinutes).replace(s < 60 ? '{s}' : '{m}', s < 60 ? s : Math.round(s / 60));
}

function render(o) {
  if (o.state === 'code') {
    statusEl.textContent = '';
    codeEl.classList.remove('empty');
    codeEl.textContent = o.code;
    ageEl.textContent = ageText(o.ageSeconds);
    copyEl.hidden = false;
    document.getElementById('alias').textContent = o.alias;
  } else if (o.state === 'waiting') {
    codeEl.classList.add('empty');
    codeEl.textContent = '······';
    ageEl.textContent = '';
    copyEl.hidden = true;
    statusEl.textContent = T.waiting;
    document.getElementById('alias').textContent = o.alias;
  } else {
    clearInterval(timer);
    codeEl.classList.add('empty');
    codeEl.textContent = '';
    ageEl.textContent = '';
    copyEl.hidden = true;
    statusEl.textContent = o.state === 'expired' ? T.expired : o.state === 'spent' ? T.spent : T.invalid;
  }
}

async function poll() {
  try {
    const headers = VIEW_TICKET ? { 'x-portal-view': VIEW_TICKET } : undefined;
    const r = await fetch('/c/' + TOKEN + '/code', { cache: 'no-store', headers });
    render(await r.json());
  } catch (e) {
    statusEl.textContent = T.waiting;
  }
}

copyEl.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(codeEl.textContent || '');
    copyEl.textContent = T.copied;
  } catch (e) { /* no clipboard permission: the number is on screen and selectable */ }
  setTimeout(() => { copyEl.textContent = T.copy; }, 1400);
});

if (INITIAL_STATE && INITIAL_STATE !== 'open') {
  render({ state: INITIAL_STATE });
} else {
  poll();
  timer = setInterval(poll, 5000);
}

if (EXPIRES) {
  const at = Date.parse(EXPIRES);
  document.getElementById('expires').textContent =
    Number.isNaN(at) ? EXPIRES : new Date(at).toLocaleString(LANG === 'vi' ? 'vi-VN' : 'en-GB');
}
`;

export function portalPage(input: {
  token: string;
  lang: string;
  expiresAt: string | null;
  viewTicket?: string | null;
  initialState?: "open" | "invalid" | "expired" | "spent";
}): string {
  const key: keyof typeof STRINGS = input.lang === "en" ? "en" : "vi";
  const t = STRINGS[key];
  const bootstrap = `const TOKEN = ${JSON.stringify(input.token)}; const LANG = ${JSON.stringify(key)}; const EXPIRES = ${JSON.stringify(
    input.expiresAt,
  )}; const VIEW_TICKET = ${JSON.stringify(input.viewTicket ?? null)}; const INITIAL_STATE = ${JSON.stringify(
    input.initialState ?? "open",
  )}; const STRINGS = ${JSON.stringify({ vi: STRINGS.vi, en: STRINGS.en })};`;
  return `<!doctype html><html lang="${key}"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<meta name="referrer" content="no-referrer">
<title>${t.title}</title>
<style>${CSS}</style>
</head><body>
<main>
  <h1>${t.codeLabel}</h1>
  <div id="code" class="empty">······</div>
  <div id="age"></div>
  <p id="status">${t.waiting}</p>
  <button id="copy" type="button" hidden>${t.copy}</button>
  <dl>
    <dt>${t.alias}</dt><dd id="alias"></dd>
    ${input.expiresAt ? `<dt>${t.expires}</dt><dd id="expires"></dd>` : ""}
  </dl>
  <footer>${t.note}</footer>
</main>
<script>${bootstrap}${APP}</script>
</body></html>`;
}
