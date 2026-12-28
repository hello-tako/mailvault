import { describe, expect, it } from "vitest";
import { SNIPPET_TABS, snippet } from "./agentSnippets";

describe("agent SDK snippets", () => {
  const rest = "https://mail.example.com/api/agent/v1";
  const mcp = `${rest}/mcp`;

  it("fills the real endpoints into every tab and never embeds a key", () => {
    for (const tab of SNIPPET_TABS) {
      const text = snippet(tab.id, rest, mcp);
      expect(text.length).toBeGreaterThan(100);
      expect(text).not.toMatch(/mv_agent_[A-Za-z0-9_-]{20,}/);
      if (tab.id === "ts" || tab.id === "py") expect(text).toContain(rest);
      if (tab.id === "mcp") expect(text).toContain(mcp);
    }
  });

  it("documents waitForOtp and the signature format", () => {
    expect(snippet("ts", rest, mcp)).toContain("waitForOtp");
    expect(snippet("py", rest, mcp)).toContain("def wait_for_otp");
    expect(snippet("webhook", rest, mcp)).toContain("X-MailVault-Signature");
  });
});
