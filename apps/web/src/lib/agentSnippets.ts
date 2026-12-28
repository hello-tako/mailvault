/**
 * Copy-paste SDK snippets for Settings › Hộp thư cho AI agent & kiểm thử. Zero-dependency on
 * purpose: a CI job can paste them without adding a package. The same text is in
 * docs/agent-inbox/README.md.
 */
export type SnippetId = "ts" | "py" | "mcp" | "webhook";

export const SNIPPET_TABS: Array<{ id: SnippetId; label: string }> = [
  { id: "ts", label: "TypeScript" },
  { id: "py", label: "Python" },
  { id: "mcp", label: "MCP" },
  { id: "webhook", label: "Webhook" },
];

export function snippet(id: SnippetId, rest: string, mcp: string): string {
  switch (id) {
    case "ts":
      return `// mailvault-agent.ts — no dependencies (Node 18+, Bun, Deno)
const BASE = "${rest}";
const KEY = process.env.MAILVAULT_AGENT_KEY!;

async function mv<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { authorization: \`Bearer \${KEY}\`, "content-type": "application/json" },
  });
  if (!res.ok) throw new Error(\`MailVault \${res.status}: \${await res.text()}\`);
  return res.json() as Promise<T>;
}

/** A fresh plus-address for one test run; stops receiving when it expires. */
export const createNamespace = (ttlMinutes = 30) =>
  mv<{ id: string; address: string }>("/namespaces", {
    method: "POST",
    body: JSON.stringify({ ttlMinutes }),
  });

/** Long-polls until a mail with a one-time code arrives (max 60 s per call). */
export async function waitForOtp(o: { to?: string; from?: string; timeout?: number } = {}) {
  const q = new URLSearchParams({ timeout: String(o.timeout ?? 30) });
  if (o.to) q.set("to", o.to);
  if (o.from) q.set("from", o.from);
  const r = await mv<{ timedOut: boolean; code: string | null }>(\`/wait/otp?\${q}\`);
  if (r.timedOut || !r.code) throw new Error("No OTP before timeout");
  return r.code;
}

// Playwright
test("sign-up with an email code", async ({ page }) => {
  const { address } = await createNamespace();
  await page.getByLabel("Email").fill(address);
  await page.getByRole("button", { name: "Send code" }).click();
  await page.getByLabel("Code").fill(await waitForOtp({ to: address }));
});`;
    case "py":
      return `# mailvault_agent.py — needs only \`requests\`
import os, requests

BASE = "${rest}"
S = requests.Session()
S.headers["Authorization"] = f"Bearer {os.environ['MAILVAULT_AGENT_KEY']}"

def create_namespace(ttl_minutes=30) -> str:
    r = S.post(f"{BASE}/namespaces", json={"ttlMinutes": ttl_minutes})
    r.raise_for_status()
    return r.json()["address"]

def wait_for_otp(to=None, sender=None, timeout=30) -> str:
    r = S.get(f"{BASE}/wait/otp", params={"to": to, "from": sender, "timeout": timeout},
              timeout=timeout + 10)
    r.raise_for_status()
    body = r.json()
    if body["timedOut"]:
        raise TimeoutError("no OTP before timeout")
    return body["code"]

def request_send(to, subject, text, reason=None) -> dict:
    """Files the email for a person to approve in MailVault. Nothing is sent until then."""
    r = S.post(f"{BASE}/send-requests",
               json={"to": to, "subject": subject, "text": text, "reason": reason})
    r.raise_for_status()
    return r.json()  # {"id": ..., "status": "PENDING"}`;
    case "mcp":
      return `// Claude Desktop, Cursor, VS Code … (Streamable HTTP)
{
  "mcpServers": {
    "mailvault": {
      "type": "http",
      "url": "${mcp}",
      "headers": { "Authorization": "Bearer \${MAILVAULT_AGENT_KEY}" }
    }
  }
}

# Claude Code
claude mcp add --transport http mailvault ${mcp} \\
  --header "Authorization: Bearer $MAILVAULT_AGENT_KEY"

# Tools: whoami · list_messages · read_message · wait_for_message
#        wait_for_otp · create_namespace · request_send · get_send_request`;
    case "webhook":
      return `// X-MailVault-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyMailVault(secret: string, header: string, rawBody: string) {
  const { t, v1 } = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const mac = createHmac("sha256", secret).update(\`\${t}.\${rawBody}\`).digest("hex");
  return mac.length === v1.length && timingSafeEqual(Buffer.from(mac), Buffer.from(v1));
}

// Body: { id, type: "message.received", createdAt,
//         data: { messageId, alias, to, from, subject, codes, primaryCode, quarantine } }
// Retries: 1m, 2m, 4m … up to 8 attempts — dedupe on X-MailVault-Delivery.`;
  }
}
