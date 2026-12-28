import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TempMailCard } from "./TempMailCard";
import { importSealPublic, sealer } from "../../lib/tempSeal";

/** Minimal WebSocket double: records the URL + subprotocols, lets the test push frames. */
class FakeWS {
  static last: FakeWS | null = null;
  static OPEN = 1;
  readyState = 1;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onopen: (() => void) | null = null;
  sent: string[] = [];
  constructor(
    public url: string,
    public protocols: string[],
  ) {
    FakeWS.last = this;
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.readyState = 3;
  }
  push(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const enc = new TextEncoder();
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

describe("TempMailCard (landing)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv("VITE_TEMP_SITEKEY", ""); // dev token instead of the Turnstile widget
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    FakeWS.last = null;
  });

  test("creates a sealed inbox, decrypts the live mail in the browser, one-tap OTP, way-out claim path", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/api/v1/claim")) return new Response(JSON.stringify({ path: "/register?src=temp&w=keep&claim=T1" }), { status: 200 });
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<TempMailCard lang="vi" />);
    await waitFor(() => expect(FakeWS.last).not.toBeNull());
    const ws = FakeWS.last!;
    const u = new URL(ws.url);
    expect(u.pathname).toBe("/api/v1/inbox/connect");
    expect(u.searchParams.get("cf")).toBeTruthy();
    const pub = fromB64url(u.searchParams.get("seal")!);
    expect(pub.length).toBe(65);

    const address = "mint.otter.7xk2q9@cskh.dev";
    await act(async () => {
      ws.push({ t: "hello", address, token: "mvt1.abc.def", createdAt: Date.now(), expiresAt: Date.now() + 600_000, domains: ["cskh.dev", "pool-two.com"], messages: [], sealed: true });
    });
    await screen.findByTestId("temp-address");
    expect(screen.getByTestId("temp-address").textContent).toBe("mint.otter.7xk2q9");
    expect(screen.getByTestId("temp-sealed")).toBeTruthy();
    // the key is kept locally for resume / QR hand-off, never sent anywhere else
    expect(JSON.parse(localStorage.getItem("mvt.card.v1")!).key).toMatch(/\./);

    // the DO side: seal a summary with the public key the card sent
    const sl = await sealer(await importSealPublic(pub), address);
    const head = await sl.seal("head", enc.encode(JSON.stringify({ fromName: "Notion", fromAddr: "notify@mail.notion.so", subject: "Mã đăng nhập", preview: "", otp: { code: "482913", conf: 0.9 }, links: [] })));
    await act(async () => {
      ws.push({ t: "mail", m: { id: 1, at: Date.now(), from: { name: null, addr: "@mail.notion.so" }, subject: "", preview: "", otp: null, links: [], auth: { dkim: "pass" }, hidden: null, spoof: false, sealed: b64(head) } });
    });
    const chip = await screen.findByTestId("temp-otp");
    expect(chip.textContent).toBe("482 913");
    expect(screen.getByText("Notion")).toBeTruthy();
    fireEvent.click(chip);
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith("482913"));

    fireEvent.click(screen.getByTestId("temp-keep"));
    await waitFor(() => expect(window.location.hash).toBe("#/register?src=temp&w=keep&claim=T1"));
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/api/v1/claim?w=keep"))).toBe(true);
  });

  test("a summary that cannot be decrypted says so instead of showing garbage", async () => {
    render(<TempMailCard lang="en" />);
    await waitFor(() => expect(FakeWS.last).not.toBeNull());
    const ws = FakeWS.last!;
    await act(async () => {
      ws.push({ t: "hello", address: "a.b.123456@cskh.dev", token: "mvt1.x.y", createdAt: Date.now(), expiresAt: Date.now() + 600_000, domains: ["cskh.dev"], messages: [{ id: 1, at: Date.now(), from: { name: null, addr: "@x.com" }, subject: "", preview: "", otp: null, links: [], auth: { dkim: null }, hidden: null, spoof: false, sealed: b64(new Uint8Array(140).fill(1)) }], sealed: true });
    });
    await screen.findByText(/can't be decrypted/);
  });

  test("expired frame → self-destructed state with a new-inbox button", async () => {
    render(<TempMailCard lang="ja" />);
    await waitFor(() => expect(FakeWS.last).not.toBeNull());
    await act(async () => {
      FakeWS.last!.push({ t: "hello", address: "a.b.123456@cskh.dev", token: "mvt1.x.y", createdAt: Date.now(), expiresAt: Date.now() + 600_000, domains: ["cskh.dev"], messages: [], sealed: false });
    });
    await act(async () => FakeWS.last!.push({ t: "expired" }));
    await screen.findByText("受信箱は自動削除されました");
    expect(localStorage.getItem("mvt.card.v1")).toBeNull();
  });
});
