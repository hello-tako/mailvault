/*
 * MailVault service worker: offline shell + new-mail notifications.
 *
 * Nothing under /api/ is ever cached — an inbox left in the browser cache would be a
 * second, unaccessed copy of private mail. Navigations are network-first and fall back
 * to the cached shell only when offline.
 */
const CACHE = "mailvault-shell-v10";
const SHELL_URLS = ["/", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL_URLS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function shouldCache(request, response) {
  if (!response || !response.ok || response.type !== "basic") return false;
  const ct = ((response.headers && response.headers.get("content-type")) || "").toLowerCase();
  if (request.mode === "navigate") return ct.includes("text/html");
  // Never let an SPA HTML fallback poison cached JS/CSS/static subresources.
  if (ct.includes("text/html")) return false;
  return true;
}

async function putInCache(request, response) {
  const cache = await caches.open(CACHE);
  await cache.put(request, response);
}

function cacheLater(event, request, response) {
  if (!shouldCache(request, response)) return;
  // Clone synchronously before returning `response` or awaiting anything.
  const copy = response.clone();
  const write = putInCache(request, copy).catch(() => undefined);
  if (event && typeof event.waitUntil === "function") event.waitUntil(write);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname === "/sw.js" ||
    url.pathname === "/api" ||
    url.pathname.startsWith("/api/") ||
    url.pathname === "/c" ||
    url.pathname.startsWith("/c/") ||
    url.pathname.startsWith("/.well-known/")
  ) {
    return;
  }

  if (request.mode === "navigate") {
    // no-store: a deploy must reach an installed client on the next open. Without it the
    // HTTP cache can answer with the previous index.html, which points at the previous
    // hashed bundle — i.e. the app silently runs an old UI. Offline still falls back.
    event.respondWith(
      fetch(request, { cache: "no-store" })
        .then((response) => {
          cacheLater(event, request, response);
          return response;
        })
        .catch(async () => (await caches.match(request)) || (await caches.match("/")) || Response.error()),
    );
    return;
  }

  // Immutable content-hashed build assets: cache-first.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(request).then((hit) => {
        if (hit) return hit;
        return fetch(request).then((response) => {
          cacheLater(event, request, response);
          return response;
        });
      }),
    );
    return;
  }

  // Unhashed same-origin static files (/icons/*, /theme-init.js, /manifest.webmanifest, /images/*):
  // stale-while-revalidate so deploys propagate without stalling offline-ready loads.
  event.respondWith(
    caches.match(request).then((hit) => {
      const network = fetch(request)
        .then((response) => {
          cacheLater(event, request, response);
          return response;
        })
        .catch(() => hit || Response.error());
      if (hit) {
        if (typeof event.waitUntil === "function") event.waitUntil(network.then(() => undefined));
        return hit;
      }
      return network;
    }),
  );
});

/*
 * New-mail notification.
 *
 * The push itself stays payload-free: the device is told "something arrived", never what
 * it says. The content is fetched afterwards through the authenticated API, so it crosses
 * the Access gate exactly like the inbox does and a push service sees only an empty POST.
 *
 * Three rules keep that useful rather than leaking:
 * - a SPOOFED sender is never quoted, because a message choosing its own lock-screen text is
 *   precisely the attack. UNVERIFIED is quoted: it only means MailVault could not prove the
 *   sender itself, and Cloudflare refuses to deliver mail that passes neither SPF nor DKIM —
 *   withholding every notification on that basis would have the owner mute the channel;
 * - only sender and subject — never the body, and a code or URL inside the subject is
 *   masked, because "Your verification code is 55905149" is a real subject line;
 * - only mail that arrived in the last few minutes, so a ping delivered after a laptop
 *   wakes does not surface an old message as if it were new.
 * Anything missing (signed out, no session, odd response) falls back to the generic note.
 */
const NEW_MAIL_WINDOW_MS = 15 * 60 * 1000;

/*
 * The strings the worker writes onto a lock screen. It shares no code with the app bundle
 * and cannot read localStorage, so the app pushes its language choice in a message; until
 * one arrives the worker falls back to the browser language, which is what the app itself
 * would have started with.
 */
const NOTE_COPY = {
  en: {
    arrived: "New mail arrived",
    noSubject: "(no subject)",
    markRead: "Mark read",
    archive: "File",
    approvalTitle: "An agent wants to send an email",
    approvalBody: "Review and approve in MailVault",
  },
  vi: {
    arrived: "Thư mới đã tới",
    noSubject: "(không có chủ đề)",
    markRead: "Đánh dấu đã đọc",
    archive: "Lưu trữ",
    approvalTitle: "Agent muốn gửi một thư",
    approvalBody: "Mở MailVault để xem và duyệt",
  },
};
let uiLang = null;

function noteCopy() {
  if (uiLang === "en" || uiLang === "vi") return NOTE_COPY[uiLang];
  const browser = (self.navigator && self.navigator.language) || "en";
  return String(browser).toLowerCase().startsWith("vi") ? NOTE_COPY.vi : NOTE_COPY.en;
}

function genericNote() {
  return { title: "MailVault", body: noteCopy().arrived, tag: "mailvault-new-mail", renotify: true, url: "/#/inbox" };
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data && data.type === "mailvault-lang" && (data.value === "en" || data.value === "vi")) uiLang = data.value;
});

function setNoteLang(value) {
  uiLang = value === "en" || value === "vi" ? value : null;
}

function senderLabel(item) {
  const raw = item.headerFrom || item.envelopeFrom || "";
  const quoted = /^\s*([^<]*?)\s*</.exec(raw);
  const name = quoted && quoted[1] ? quoted[1].replace(/^"|"$/g, "").trim() : "";
  return name || raw.split("@")[0] || "MailVault";
}

function pickNewMail(items, now) {
  let best = null;
  let bestAt = 0;
  for (const item of items || []) {
    if (!item || item.isRead || item.authVerdict === "SPOOFED") continue;
    const at = Date.parse(item.receivedAt || "");
    if (!Number.isFinite(at) || now - at > NEW_MAIL_WINDOW_MS || at > now + 60_000) continue;
    if (at > bestAt) {
      best = item;
      bestAt = at;
    }
  }
  return best;
}

/*
 * The subject is the useful part of a notification and also where senders put the secret:
 * "Your GitHub verification code is 55905149" is a real subject line. So the code the server
 * already identified is masked, URLs become a word rather than a truncated address you
 * could be tempted to tap, and long subjects stop at a reasonable length.
 */
function safeSubject(item) {
  let subject = String(item.subject || "").replace(/\s+/g, " ").trim();
  if (!subject) return noteCopy().noSubject;
  subject = subject.replace(/https?:\/\/\S+/gi, "[link]");
  const code = item.primaryCode;
  if (code && typeof code === "string" && subject.indexOf(code) !== -1) {
    subject = subject.split(code).join("••••••");
  }
  return subject.length > 120 ? subject.slice(0, 119) + "…" : subject;
}

async function newMailNote() {
  let response;
  try {
    response = await fetch("/api/messages?filter=unread&limit=10", { credentials: "same-origin", cache: "no-store" });
  } catch {
    return genericNote(); // offline, or the network refused
  }
  if (!response.ok) return genericNote(); // signed out, or Access answered instead of the API
  let body;
  try {
    body = await response.json();
  } catch {
    return genericNote();
  }
  const picked = pickNewMail(body && body.items, Date.now());
  if (!picked) return genericNote();
  return {
    title: senderLabel(picked),
    body: safeSubject(picked),
    // One stack rather than a spiral (D3): renotify replaces the previous notification,
    // while the deep link still opens this exact message.
    tag: "mailvault-new-mail",
    renotify: true,
    url: "/#/messages/" + picked.id,
    messageId: picked.id,
  };
}

/*
 * Agent send approvals ride the same payload-free push. When a request was filed in the last
 * few minutes and this worker has not announced it yet, the notification is about the approval
 * (who asked is the key's own label, never message content); otherwise it is new mail as usual.
 */
const APPROVAL_WINDOW_MS = 10 * 60 * 1000;
const announcedApprovals = new Set();

async function approvalNote() {
  try {
    const response = await fetch("/api/agent-inbox/send-requests?status=PENDING", { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) return null;
    const body = await response.json();
    const now = Date.now();
    const fresh = ((body && body.items) || []).filter((r) => {
      const at = Date.parse((r && r.createdAt) || "");
      return r && r.id && Number.isFinite(at) && now - at <= APPROVAL_WINDOW_MS && !announcedApprovals.has(r.id);
    });
    if (fresh.length === 0) return null;
    for (const r of fresh) announcedApprovals.add(r.id);
    const copy = noteCopy();
    const who = String(fresh[0].keyLabel || "").slice(0, 40);
    return {
      title: copy.approvalTitle,
      body: (who ? who + " · " : "") + copy.approvalBody,
      tag: "mailvault-approval",
      renotify: true,
      url: "/#/settings/agents",
    };
  } catch {
    return null;
  }
}

/*
 * Ledger reminders and the daily briefing (M4) ride the same payload-free push. After a
 * ping the worker asks whether the server left a notice for it ("Spotify: trial ends
 * tomorrow", "Your morning briefing"); the text comes over the authenticated API, exactly
 * like the new-mail lookup. No notice means it was new mail.
 */
async function ledgerNote() {
  let response;
  try {
    response = await fetch("/api/notices/take", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json", "x-mailvault": "1" },
      body: "{}",
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  let body;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  const n = body && body.notice;
  if (!n || typeof n.title !== "string" || typeof n.url !== "string") return null;
  // Only in-app routes: a notice can never send the device somewhere else.
  const url = n.url.startsWith("/#/") ? n.url : "/#/ledger";
  return {
    title: n.title.slice(0, 120),
    body: String(n.body || "").slice(0, 240),
    tag: "mailvault-" + (n.kind === "briefing" ? "briefing" : "ledger"),
    renotify: true,
    url,
  };
}

async function pushNote() {
  return (await approvalNote()) || (await ledgerNote()) || newMailNote();
}

self.addEventListener("push", (event) => {
  event.waitUntil(
    pushNote().then((note) => {
      const copy = noteCopy();
      return self.registration.showNotification(note.title, {
        ...(note.messageId
          ? {
              actions: [
                { action: "read", title: copy.markRead },
                { action: "archive", title: copy.archive },
              ],
            }
          : {}),
        body: note.body,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        tag: note.tag,
        renotify: Boolean(note.renotify),
        data: { url: note.url, messageId: note.messageId || null },
      });
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  const note = event.notification;
  const id = note.data && note.data.messageId ? String(note.data.messageId) : null;
  if (event.action === "read" || event.action === "archive") {
    // D3: act without opening anything. Same-origin fetches carry the CSRF header the app
    // itself uses; a failed action is a no-op — the app remains the source of truth.
    event.waitUntil(
      (async () => {
        try {
          if (event.action === "read" && id) {
            await fetch(`/api/messages/${encodeURIComponent(id)}/read`, {
              method: "PATCH",
              headers: { "content-type": "application/json", "x-mailvault": "1" },
              body: JSON.stringify({ isRead: true }),
            });
          } else if (event.action === "archive" && id) {
            await fetch("/api/messages/bulk", {
              method: "POST",
              headers: { "content-type": "application/json", "x-mailvault": "1" },
              body: JSON.stringify({ action: "archive", ids: [id] }),
            });
          }
        } catch {
          /* no-op: the app stays the source of truth */
        }
        note.close();
      })(),
    );
    return;
  }
  note.close();
  const target = (event.notification.data && event.notification.data.url) || "/";
  const targetUrl = new URL(target, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: false }).then((clients) => {
      for (const client of clients) {
        if ("navigate" in client) {
          return client
            .navigate(targetUrl)
            .then(() => client.focus())
            .catch(() => self.clients.openWindow(targetUrl));
        }
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});

/*
 * Seam for tests only (src/lib/notify.test.ts, plus the phone E2E which runs newMailNote()
 * inside the real worker): the runtime never reads this. The push path cannot be driven
 * from a page, and these decisions are the security-relevant part of it.
 */
self.__mailvaultNotify = { newMailNote, ledgerNote, pushNote, pickNewMail, senderLabel, safeSubject, genericNote, setNoteLang, noteCopy };
