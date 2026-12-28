import { expect, test, type Page } from "@playwright/test";
import { mockReaderFixtures, READER_FIXTURES } from "./reader-fixtures";

/*
 * The reading frame, on a corpus of real-world mail (reader-fixtures/) that has been through the
 * Worker's own sanitizer. These pin what the reader rework is for: the frame is exactly as tall
 * as the letter, nothing pans sideways on a phone, blocked images are said once and can be
 * shown, quoted history folds, dark mode never puts a sender's dark text on a dark page, and the
 * frame stays script-less.
 */

const fixture = (key: string) => {
  const f = READER_FIXTURES.find((x) => x.key === key);
  if (!f) throw new Error(`no reader fixture ${key}`);
  return f;
};
const HTML_KEYS = READER_FIXTURES.filter((f) => f.html).map((f) => f.key);

async function openFixture(page: Page, key: string) {
  await mockReaderFixtures(page);
  await page.goto(`/#/messages/${fixture(key).id}`);
  const frame = page.locator("iframe.email-frame");
  await expect(frame).toBeVisible();
  // The parent sizes the frame once its document has loaded.
  await expect(frame).toHaveAttribute("data-fitted", "1");
  return frame;
}

/** Frame box vs. the document inside it, measured from the parent (allow-same-origin). */
async function frameMetrics(page: Page) {
  return page.locator("iframe.email-frame").evaluate((el) => {
    const fr = el as HTMLIFrameElement;
    const d = fr.contentDocument!;
    return {
      frameH: fr.clientHeight,
      frameW: fr.clientWidth,
      docH: d.documentElement.scrollHeight,
      docW: d.documentElement.scrollWidth,
    };
  });
}

test.describe("reader rendering at 390", () => {
  test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });

  for (const key of ["github", "stripe", "newsletter", "vn-bank", "rtl", "simple-html"]) {
    test(`${key}: the frame is as tall as the letter, with no scroll inside it`, async ({
      page,
    }) => {
      await openFixture(page, key);
      await expect
        .poll(async () => {
          const m = await frameMetrics(page);
          return m.docH - m.frameH;
        })
        .toBeLessThanOrEqual(1);
      const m = await frameMetrics(page);
      // Not a blank void either: the frame ends with the letter.
      expect(m.frameH).toBeGreaterThan(40);
      expect(Math.abs(m.docH - m.frameH)).toBeLessThanOrEqual(2);
    });
  }

  for (const key of HTML_KEYS) {
    test(`${key}: nothing pans sideways on a phone`, async ({ page }) => {
      await openFixture(page, key);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
        .toBeLessThanOrEqual(0);
      const m = await frameMetrics(page);
      expect(m.docW - m.frameW).toBeLessThanOrEqual(1);
    });
  }

  test("a wide data table scrolls in its own box instead of turning to glyph soup", async ({
    page,
  }) => {
    await openFixture(page, "wide-table");
    const frame = page.frameLocator("iframe.email-frame");
    await expect(frame.locator(".mv-scroll")).toHaveCount(1);
    const cellWrap = await frame
      .locator(".mv-scroll td")
      .first()
      .evaluate((td) => td.getBoundingClientRect().width);
    expect(cellWrap).toBeGreaterThan(24);
  });

  test("blocked remote images are said once, and Show images loads them", async ({ page }) => {
    await openFixture(page, "github");
    const bar = page.locator(".rd-imgbar");
    await expect(bar).toContainText(/remote images? blocked/);
    const frame = page.frameLocator("iframe.email-frame");
    await expect(frame.locator(".mv-ph").first()).toBeVisible();
    await expect(frame.locator("img[src^='https:']")).toHaveCount(0);

    await bar.getByRole("button", { name: "Show images" }).click();
    await expect(page.locator(".rd-imgbar.is-on")).toBeVisible();
    await expect(frame.locator(".mv-ph")).toHaveCount(0);
    await expect(frame.locator("img[src^='https:']").first()).toBeAttached();
    await expect(page.locator("iframe.email-frame")).toHaveAttribute("data-fitted", "1");
  });

  test("mail without remote images says nothing about images", async ({ page }) => {
    await openFixture(page, "code-alert");
    await expect(page.locator(".rd-imgbar")).toHaveCount(0);
  });

  test("quoted history folds behind ••• and unfolds, and the frame grows with it", async ({
    page,
  }) => {
    await openFixture(page, "reply-html");
    const frame = page.frameLocator("iframe.email-frame");
    const quote = frame.locator("details.mv-quote");
    await expect(quote).toHaveCount(1);
    await expect(quote).not.toHaveAttribute("open", /.*/);
    const before = (await frameMetrics(page)).frameH;

    await quote.locator("> summary").click();
    await expect(quote).toHaveAttribute("open", /.*/);
    await expect.poll(async () => (await frameMetrics(page)).frameH).toBeGreaterThan(before + 40);
    await expect
      .poll(async () => {
        const m = await frameMetrics(page);
        return m.docH - m.frameH;
      })
      .toBeLessThanOrEqual(1);
  });
});

test.describe("reader rendering in dark mode", () => {
  test.use({ colorScheme: "dark" });
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("mailvault-theme", "graphite"));
  });

  test("designed mail keeps its paper; simple mail adopts the theme", async ({ page }) => {
    await openFixture(page, "github");
    const look = () =>
      page.locator("iframe.email-frame").evaluate((el) => {
        const d = (el as HTMLIFrameElement).contentDocument!;
        return {
          adapt: d.documentElement.classList.contains("mv-adapt"),
          bg: getComputedStyle(d.body).backgroundColor,
        };
      });
    expect(await look()).toEqual({ adapt: false, bg: "rgb(255, 255, 255)" });

    await page.goto(`/#/messages/${fixture("simple-html").id}`);
    await expect(page.locator("iframe.email-frame")).toHaveAttribute("data-fitted", "1");
    await expect.poll(async () => (await look()).adapt).toBe(true);
    expect((await look()).bg).not.toBe("rgb(255, 255, 255)");
  });
});

test.describe("reader frame security", () => {
  test("sandbox: same-origin for measuring, but no scripts, forms or top navigation", async ({
    page,
  }) => {
    const frame = await openFixture(page, "github");
    const tokens = ((await frame.getAttribute("sandbox")) ?? "").split(/\s+/).filter(Boolean);
    expect(tokens).toContain("allow-same-origin");
    expect(tokens).toContain("allow-popups");
    for (const banned of [
      "allow-scripts",
      "allow-forms",
      "allow-top-navigation",
      "allow-top-navigation-by-user-activation",
      "allow-modals",
    ]) {
      expect(tokens, banned).not.toContain(banned);
    }
  });

  test("in-frame CSP: no script, no form target, no base", async ({ page }) => {
    await openFixture(page, "github");
    const result = await page.locator("iframe.email-frame").evaluate(async (el) => {
      const fr = el as HTMLIFrameElement;
      const d = fr.contentDocument!;
      const w = fr.contentWindow as Window & { __mvPwned?: boolean };
      const csp =
        d.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") ??
        "";
      const cspIsFirstInHead =
        d.head.querySelector("meta[http-equiv]") ===
        d.head.querySelector('meta[http-equiv="Content-Security-Policy"]');
      // Even if markup slipped past the sanitizer, nothing in the frame may run.
      const s = d.createElement("script");
      s.textContent = "window.__mvPwned = true";
      d.body.appendChild(s);
      const img = d.createElement("img");
      img.setAttribute("src", "x");
      img.setAttribute("onerror", "window.__mvPwned = true");
      d.body.appendChild(img);
      await new Promise((r) => setTimeout(r, 150));
      return {
        csp,
        cspIsFirstInHead,
        pwned: w.__mvPwned === true,
        hasBase: !!d.querySelector("base"),
        hasForm: !!d.querySelector("form, input, button"),
        hasScript: d.querySelectorAll("script").length,
      };
    });
    expect(result.csp).toContain("default-src 'none'");
    expect(result.csp).toContain("script-src 'none'");
    expect(result.csp).toContain("form-action 'none'");
    expect(result.csp).toContain("base-uri 'none'");
    expect(result.csp).not.toMatch(/img-src[^;]*https:/);
    expect(result.cspIsFirstInHead).toBe(true);
    expect(result.pwned).toBe(false);
    expect(result.hasBase).toBe(false);
    expect(result.hasForm).toBe(false);
    // Only the probe this test injected itself.
    expect(result.hasScript).toBe(1);
  });

  test("the sanitized message carries only the server's reader markers", async ({ page }) => {
    await openFixture(page, "reply-html");
    const attrs = await page.locator("iframe.email-frame").evaluate((el) => {
      const d = (el as HTMLIFrameElement).contentDocument!;
      const names = new Set<string>();
      for (const node of d.querySelectorAll("#mv-root *"))
        for (const a of Array.from(node.attributes))
          if (a.name.startsWith("data-")) names.add(a.name);
      return [...names];
    });
    for (const name of attrs) expect(["data-mv-quote", "data-mv-blocked"]).toContain(name);
  });
});
