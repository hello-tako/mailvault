import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * The notification content is chosen by the service worker, not the server: the push is
 * payload-free and the worker fetches through the authenticated API. These are the rules
 * that decide what appears on a lock screen, so they are tested directly against the
 * worker's own code (public/sw.js exposes a seam for this and nothing reads it at runtime).
 */

type Summary = Record<string, unknown>;

interface NoteCopy {
  arrived: string;
  noSubject: string;
  markRead: string;
  archive: string;
}

interface Notify {
  newMailNote: () => Promise<{ title: string; body: string; tag: string; url: string; renotify?: boolean }>;
  pickNewMail: (items: Array<Summary | null> | null, now: number) => Summary | null;
  senderLabel: (item: Summary) => string;
  safeSubject: (item: Summary) => string;
  genericNote: () => { title: string; body: string; tag: string; url: string };
  setNoteLang: (value: string | null) => void;
  noteCopy: () => NoteCopy;
}

const listeners = new Map<string, Array<(event: unknown) => void>>();

function api(): Notify {
  const holder = globalThis as unknown as { __mailvaultNotify?: Notify };
  if (!holder.__mailvaultNotify) throw new Error("service worker seam is missing");
  return holder.__mailvaultNotify;
}

const MINUTE = 60_000;
const NOW = Date.parse("2026-09-19T15:00:00.000Z");

function mail(id: string, over: Summary = {}): Summary {
  return {
    id,
    isRead: false,
    authVerdict: "TRUSTED",
    headerFrom: "GitHub <noreply@github.com>",
    envelopeFrom: "noreply@github.com",
    subject: "Your verification code",
    receivedAt: new Date(NOW - MINUTE).toISOString(),
    primaryCode: "55905149",
    ...over,
  };
}

beforeAll(async () => {
  const origAdd = globalThis.addEventListener.bind(globalThis);
  const spy = vi.spyOn(globalThis, "addEventListener").mockImplementation((type, listener, options) => {
    if (typeof listener === "function") {
      const list = listeners.get(String(type)) ?? [];
      list.push(listener as (event: unknown) => void);
      listeners.set(String(type), list);
    }
    return origAdd(type, listener as EventListenerOrEventListenerObject, options);
  });
  try {
    const path = "../../public/sw.js";
    await import(/* @vite-ignore */ path);
  } finally {
    spy.mockRestore();
  }
});

describe("sender label", () => {
  it("uses the display name, and falls back to the mailbox", () => {
    expect(api().senderLabel(mail("a", { headerFrom: '"Example Cloud Security" <no-reply@cloud.example>' }))).toBe(
      "Example Cloud Security",
    );
    expect(api().senderLabel(mail("b", { headerFrom: null }))).toBe("noreply");
  });
});

describe("which message may be quoted", () => {
  it("picks the newest trusted unread message inside the window", () => {
    const items = [
      mail("old", { receivedAt: new Date(NOW - 40 * MINUTE).toISOString() }),
      mail("new", { receivedAt: new Date(NOW - 30 * 1000).toISOString() }),
      mail("mid", { receivedAt: new Date(NOW - 3 * MINUTE).toISOString() }),
    ];
    expect(api().pickNewMail(items, NOW)?.id).toBe("new");
  });

  it("never quotes a message that failed sender authentication", () => {
    const spoofed = mail("x", { authVerdict: "SPOOFED", subject: "Your account will close" });
    expect(api().pickNewMail([spoofed], NOW)).toBeNull();
    expect(api().pickNewMail([spoofed, mail("y")], NOW)?.id).toBe("y");
  });

  it("quotes an unverified sender, because that verdict is not an accusation", () => {
    // Cloudflare refuses to deliver mail that passes neither SPF nor DKIM, so "MailVault could
    // not prove it" is not grounds to stay silent — it would silence every notification.
    const unverified = mail("u", { authVerdict: "UNVERIFIED", subject: "Your code" });
    expect(api().pickNewMail([unverified], NOW)?.id).toBe("u");
  });

  it("ignores read mail, clock-skewed futures, and junk rows", () => {
    expect(api().pickNewMail([mail("r", { isRead: true })], NOW)).toBeNull();
    expect(api().pickNewMail([mail("f", { receivedAt: new Date(NOW + 10 * MINUTE).toISOString() })], NOW)).toBeNull();
    expect(api().pickNewMail([null, {}, mail("z", { receivedAt: "not a date" })], NOW)).toBeNull();
    expect(api().pickNewMail(null, NOW)).toBeNull();
  });

  it("uses a 15-minute window (accepts 10 min old, rejects 20 min old)", () => {
    const tenMin = mail("m10m", { receivedAt: new Date(NOW - 10 * MINUTE).toISOString() });
    const twentyMin = mail("m20m", { receivedAt: new Date(NOW - 20 * MINUTE).toISOString() });
    expect(api().pickNewMail([tenMin], NOW)?.id).toBe("m10m");
    expect(api().pickNewMail([twentyMin], NOW)).toBeNull();
  });
});

describe("subject hygiene", () => {
  it("collapses the sender's line wrapping, and leaves a plain subject alone", () => {
    expect(api().safeSubject(mail("s", { subject: "Re:   your\n  ticket #4417" }))).toBe("Re: your ticket #4417");
  });

  it("masks only the code the server identified, not any number", () => {
    expect(api().safeSubject(mail("s", { subject: "Order 4417 shipped", primaryCode: "55905149" }))).toBe(
      "Order 4417 shipped",
    );
    expect(api().safeSubject(mail("s", { subject: "Code 55905149", primaryCode: null }))).toBe("Code 55905149");
  });

  it("truncates a subject long enough to fill a lock screen", () => {
    const long = api().safeSubject(mail("s", { subject: "x".repeat(400) }));
    expect(long.length).toBe(120);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("building the notification", () => {
  const note = async (impl: () => Response | Promise<Response>) => {
    globalThis.fetch = vi.fn(impl) as unknown as typeof fetch;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      return await api().newMailNote();
    } finally {
      vi.useRealTimers();
    }
  };

  it("asks the authenticated API, and deep-links to that message", async () => {
    const items = [mail("m7", { receivedAt: new Date(NOW - 20_000).toISOString() })];
    const result = await note(() => Response.json({ items, total: 1 }));
    expect(result.title).toBe("GitHub");
    expect(result.body).toBe("Your verification code");
    expect(result.url).toBe("/#/messages/m7");
    // D3: one stack, not a spiral — renotify replaces, the deep link still lands on m7.
    expect(result.tag).toBe("mailvault-new-mail");
    expect(result.renotify).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledWith("/api/messages?filter=unread&limit=10", expect.objectContaining({ cache: "no-store" }));
  });

  it("masks a code or URL that the sender put in the subject", async () => {
    const items = [mail("m8", { subject: "Code 55905149 open https://github.com/login?token=abc now" })];
    const result = await note(() => Response.json({ items }));
    expect(result.body).toBe("Code •••••• open [link] now");
    expect(JSON.stringify(result)).not.toContain("55905149");
    expect(JSON.stringify(result)).not.toContain("github.com/login");
  });

  it("falls back to the generic note when signed out, offline, or holding nothing new", async () => {
    const generic = api().genericNote();
    expect(generic.body).toBe("New mail arrived");
    expect(await note(() => new Response("nope", { status: 403 }))).toEqual(generic);
    expect(await note(() => Promise.reject(new Error("offline")))).toEqual(generic);
    expect(await note(() => Response.json({ items: [mail("m9", { authVerdict: "SPOOFED" })] }))).toEqual(generic);
    expect(await note(() => new Response("<html>Access</html>"))).toEqual(generic);
  });

  it("says (no subject) rather than showing an empty notification", async () => {
    const items = [mail("m10", { subject: null })];
    expect((await note(() => Response.json({ items }))).body).toBe("(no subject)");
  });

  /*
   * The worker cannot read localStorage, so a language the owner picked in Settings reaches
   * it only as a message. Both notes a push can produce are checked here in each language.
   */
  describe("in the language the app was told", () => {
    afterEach(() => api().setNoteLang(null));

    it("writes the generic note in Vietnamese", async () => {
      api().setNoteLang("vi");
      expect((await note(() => new Response("nope", { status: 403 }))).body).toBe("Thư mới đã tới");
    });

    it("translates the empty-subject placeholder, but never the message's own subject", async () => {
      api().setNoteLang("vi");
      const empty = await note(() => Response.json({ items: [mail("m11", { subject: null })] }));
      expect(empty.body).toBe("(không có chủ đề)");
      const titled = await note(() =>
        Response.json({ items: [mail("m12", { subject: "Invoice from the shop", receivedAt: new Date(NOW - 20_000).toISOString() })] }),
      );
      expect(titled.body).toBe("Invoice from the shop");
    });

    it("an unrecognized value falls back to the browser language, not to nothing", async () => {
      api().setNoteLang("fr");
      expect((await note(() => new Response("nope", { status: 403 }))).body).toBe("New mail arrived");
    });

    it("localizes notification action titles in noteCopy and push events", async () => {
      const pushListener = listeners.get("push")?.[0];
      expect(pushListener).toBeTypeOf("function");
      const showNotification = vi.fn(async () => undefined);
      Object.defineProperty(globalThis, "registration", {
        value: { showNotification },
        configurable: true,
        writable: true,
      });

      const items = [mail("m13", { receivedAt: new Date(NOW - 20_000).toISOString() })];
      globalThis.fetch = vi.fn(async () => Response.json({ items })) as unknown as typeof fetch;
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      try {
        api().setNoteLang("en");
        expect(api().noteCopy().markRead).toBe("Mark read");
        expect(api().noteCopy().archive).toBe("File");
        let pendingEn: Promise<unknown> | undefined;
        pushListener!({ waitUntil: (p: Promise<unknown>) => void (pendingEn = p) });
        await pendingEn;
        expect(showNotification).toHaveBeenLastCalledWith(
          "GitHub",
          expect.objectContaining({
            actions: [
              { action: "read", title: "Mark read" },
              { action: "archive", title: "File" },
            ],
          }),
        );

        api().setNoteLang("vi");
        expect(api().noteCopy().markRead).toBe("Đánh dấu đã đọc");
        expect(api().noteCopy().archive).toBe("Lưu trữ");
        let pendingVi: Promise<unknown> | undefined;
        pushListener!({ waitUntil: (p: Promise<unknown>) => void (pendingVi = p) });
        await pendingVi;
        expect(showNotification).toHaveBeenLastCalledWith(
          "GitHub",
          expect.objectContaining({
            actions: [
              { action: "read", title: "Đánh dấu đã đọc" },
              { action: "archive", title: "Lưu trữ" },
            ],
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("fetch interception boundaries", () => {
  it("ignores /api/, /c/, /.well-known/, and /sw.js requests", () => {
    const fetchListener = listeners.get("fetch")?.[0];
    expect(fetchListener).toBeTypeOf("function");
    const origin = self.location.origin;

    for (const path of ["/api/messages", "/c/secret-portal-token", "/.well-known/jmap", "/sw.js"]) {
      const respondWith = vi.fn();
      const waitUntil = vi.fn();
      fetchListener!({
        request: { method: "GET", url: `${origin}${path}`, mode: "cors" },
        respondWith,
        waitUntil,
      });
      expect(respondWith, path).not.toHaveBeenCalled();
    }
  });

  it("never caches text/html responses on non-navigate asset requests", async () => {
    const fetchListener = listeners.get("fetch")?.[0];
    const origin = self.location.origin;
    const put = vi.fn(async () => undefined);
    vi.stubGlobal("caches", {
      match: vi.fn(async () => undefined),
      open: vi.fn(async () => ({ put })),
    });
    const htmlFallback = new Response("<html>SPA</html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
    Object.defineProperty(htmlFallback, "type", { value: "basic" });
    globalThis.fetch = vi.fn(async () => htmlFallback) as unknown as typeof fetch;

    let responsePromise: Promise<Response> | undefined;
    const waits: Promise<unknown>[] = [];
    fetchListener!({
      request: { method: "GET", url: `${origin}/assets/missing-chunk.js`, mode: "no-cors" },
      respondWith: (p: Promise<Response>) => void (responsePromise = p),
      waitUntil: (p: Promise<unknown>) => void waits.push(p),
    });
    await responsePromise;
    await Promise.all(waits);
    expect(put).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("ledger and briefing notices (M4)", () => {
  type Ledger = {
    ledgerNote: () => Promise<{ title: string; body: string; url: string; tag: string } | null>;
    pushNote: () => Promise<{ title: string; url: string }>;
  };
  const ledgerApi = () => api() as unknown as Ledger;

  it("shows the server's notice when one is waiting, and only ever links inside the app", async () => {
    globalThis.fetch = vi.fn(async () =>
      Response.json({ notice: { kind: "trial", title: "Spotify: trial ends tomorrow", body: "Open to review", url: "/#/ledger?sub=s1" } }),
    ) as unknown as typeof fetch;
    expect(await ledgerApi().ledgerNote()).toMatchObject({
      title: "Spotify: trial ends tomorrow",
      url: "/#/ledger?sub=s1",
      tag: "mailvault-ledger",
    });
    globalThis.fetch = vi.fn(async () =>
      Response.json({ notice: { kind: "briefing", title: "Briefing", body: "", url: "https://evil.example/" } }),
    ) as unknown as typeof fetch;
    expect(await ledgerApi().ledgerNote()).toMatchObject({ url: "/#/ledger", tag: "mailvault-briefing" });
  });

  it("falls back to the new-mail note when there is no notice or the call fails", async () => {
    globalThis.fetch = vi.fn(async () => Response.json({ notice: null })) as unknown as typeof fetch;
    expect(await ledgerApi().ledgerNote()).toBeNull();
    globalThis.fetch = vi.fn(async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    expect(await ledgerApi().ledgerNote()).toBeNull();
    expect((await ledgerApi().pushNote()).url).toBe("/#/inbox");
  });
});
