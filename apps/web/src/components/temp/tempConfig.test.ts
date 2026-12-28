import { describe, expect, it } from "vitest";
import { resolveTempApi, resolveTempSitekey } from "./tempClient";

const LIVE = "https://mailvault-temp.netungnguyen.workers.dev";

describe("temp card config guard (prod incident 2026-12-28)", () => {
  it("never uses a loopback temp API from a real host", () => {
    expect(resolveTempApi("http://127.0.0.1:8790", "mail.tung.codes")).toBe(LIVE);
    expect(resolveTempApi("http://localhost:8790/", "mail.tungjp.store")).toBe(LIVE);
    expect(resolveTempApi("http://example.com", "mail.tung.codes")).toBe(LIVE);
    expect(resolveTempApi("", "mail.tung.codes")).toBe(LIVE);
    expect(resolveTempApi(undefined, "mail.tung.codes")).toBe(LIVE);
    expect(resolveTempApi("https://temp.example.net/", "mail.tung.codes")).toBe("https://temp.example.net");
  });
  it("keeps the loopback API for local/e2e pages", () => {
    expect(resolveTempApi("http://127.0.0.1:8790", "127.0.0.1")).toBe("http://127.0.0.1:8790");
    expect(resolveTempApi("http://127.0.0.1:8790", "localhost")).toBe("http://127.0.0.1:8790");
  });
  it("never sends the dev Turnstile token from a real host", () => {
    expect(resolveTempSitekey("", "mail.tung.codes")).toBe("0x4AAAAAAHEykG1XqXKn26kI");
    expect(resolveTempSitekey(undefined, "mail.tung.codes")).toBe("0x4AAAAAAHEykG1XqXKn26kI");
    expect(resolveTempSitekey("", "127.0.0.1")).toBe("");
    expect(resolveTempSitekey("0xABC", "mail.tung.codes")).toBe("0xABC");
  });
});
