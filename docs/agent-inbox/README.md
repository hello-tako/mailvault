# Hộp thư cho AI agent & kiểm thử (M3)

Cho agent và CI một hộp thư **trên domain của chính bạn**, có danh tính và giới hạn rõ ràng —
không phải một API tempmail không cần key. Cài đặt nằm ở **Cài đặt › AI & bảo mật › Hộp thư cho AI
agent & kiểm thử** (`/#/settings/agents`).

| Thành phần | Tóm tắt |
|---|---|
| Khoá API theo phạm vi | `mv_agent_…` (256 bit), chỉ lưu SHA-256, hiện đúng một lần. Mỗi khoá mở **một danh sách alias** và có các quyền `read`, `wait`, `send` (chỉ *xin* gửi), `namespaces`. |
| Long-poll | `GET /wait` và `GET /wait/otp` giữ kết nối tới khi thư đến (tối đa 60 s/lần), đánh thức bằng Durable Object `MailboxHub` ngay khi thư được commit; D1 vẫn là nguồn sự thật (tự kiểm lại mỗi 5 s). |
| Namespace CI | `alias+run-xyz@domain` cho từng lần chạy test, TTL 5 phút–24 giờ. Chỉ địa chỉ `+tag` **đang hoạt động** mới được nhận; hết hạn thì từ chối ở SMTP và thư của nó chuyển vào Thùng rác. |
| Webhook có ký | `X-MailVault-Signature: t=…,v1=HMAC-SHA256(secret, "t.body")`, thử lại 1m→2m→4m… tối đa 8 lần, tự tắt sau 20 lỗi liên tiếp. Payload chỉ có metadata + mã OTP, không có nội dung thư. |
| Duyệt trước khi gửi | Agent tạo *send request*; người dùng duyệt trong web (có push notification). Chỉ khi duyệt mới đi qua đường gửi bình thường (`sendOutbound`). |
| Cách ly prompt-injection | Mọi thư được chấm điểm (EN/VI/JA, phần ẩn nặng hơn). Agent **chỉ nhận `safeText`** — chữ người đọc nhìn thấy, đã bỏ HTML ẩn, comment, ký tự zero-width/bidi/tag Unicode. Thư rủi ro cao bị gắn nhãn cách ly; chủ hộp thư có thể bỏ cách ly. |
| MCP | Streamable HTTP tại `/api/agent/v1/mcp`, cùng khoá. `tools/list` chỉ hiện công cụ khoá được phép. |

## REST — `/api/agent/v1` (header `Authorization: Bearer mv_agent_…`)

| Method | Path | Quyền | Ghi chú |
|---|---|---|---|
| GET | `/me` | — | alias, quyền, giới hạn của khoá |
| GET | `/messages?alias=&to=&from=&subject=&since=&limit=` | read | mới nhất trước, không có HTML |
| GET | `/messages/:id` | read | `safeText`, `untrusted: true`, `quarantine`, `notice` |
| GET | `/wait?to=&from=&subject=&since=&timeout=` | wait | `{ timedOut, waitedMs, message, code }` |
| GET | `/wait/otp?…` | wait | như trên nhưng chỉ thư có mã OTP |
| GET/POST | `/namespaces` | namespaces | POST `{ alias?, tag?, label?, ttlMinutes? }` → 201 |
| DELETE | `/namespaces/:id` | namespaces | kết thúc ngay, thư vào Thùng rác |
| POST | `/send-requests` | send | `{ from?, to[], cc?, subject, text, replyToMessageId?, reason? }` → 202 PENDING |
| GET/DELETE | `/send-requests/:id` | send | trạng thái / huỷ khi còn PENDING |
| POST | `/mcp` | theo công cụ | JSON-RPC 2.0, MCP 2025-06-18 (cũng nhận 2025-03-26) |

`since` mặc định là 2 phút trước lúc gọi, nên thư đến ngay trước khi bắt đầu chờ vẫn được tính.
Với namespace riêng cho mỗi lần chạy, chỉ cần `to=<địa chỉ namespace>`.

## Giới hạn & an toàn

- **Phạm vi:** mọi truy vấn có `alias_id IN (<alias của khoá>)`. Thư của alias khác trả 404 giống như không tồn tại.
- **Rate limit:** mặc định 120 yêu cầu/phút/khoá (tối đa 600), fail-closed. Sai khoá: 20 lần/phút/IP rồi 429.
- **Gửi:** chỉ plain text, ≤ 10 người nhận, ≤ 100 KB; tối đa 20 request chờ duyệt/khoá; mặc định 20 request/24 giờ/khoá; request tự hết hạn sau 24 giờ. Không có quyền nào gửi mà không qua người.
- **Namespace:** ≤ 100 đang hoạt động/khoá, TTL tối đa 24 giờ.
- **Webhook:** chỉ `https` công khai — chặn IP private/link-local/loopback, `localhost`, `.internal`, URL có mật khẩu; không theo redirect; ≤ 10 webhook. Secret được mã hoá bằng `ENCRYPTION_MASTER_KEY` (AES-GCM), nên **production cần secret này** trước khi tạo webhook.
- **Key không phải session và ngược lại:** `/api/agent/v1/*` được phục vụ trước router của chủ hộp thư (không Access/CSRF), và từ chối mọi yêu cầu không có khoá agent hợp lệ.
- **Migration:** `0052_agent_inbox.sql` (chỉ thêm bảng).

## TypeScript

```ts
// mailvault-agent.ts — no dependencies (Node 18+, Bun, Deno)
const BASE = "https://mail.example.com/api/agent/v1";
const KEY = process.env.MAILVAULT_AGENT_KEY!;

async function mv<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
  });
  if (!res.ok) throw new Error(`MailVault ${res.status}: ${await res.text()}`);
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
  const r = await mv<{ timedOut: boolean; code: string | null }>(`/wait/otp?${q}`);
  if (r.timedOut || !r.code) throw new Error("No OTP before timeout");
  return r.code;
}

// Playwright
test("sign-up with an email code", async ({ page }) => {
  const { address } = await createNamespace();
  await page.getByLabel("Email").fill(address);
  await page.getByRole("button", { name: "Send code" }).click();
  await page.getByLabel("Code").fill(await waitForOtp({ to: address }));
});
```

## Python

```python
# mailvault_agent.py — needs only `requests`
import os, requests

BASE = "https://mail.example.com/api/agent/v1"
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
    return r.json()  # {"id": ..., "status": "PENDING"}
```

## MCP

```
// Claude Desktop, Cursor, VS Code … (Streamable HTTP)
{
  "mcpServers": {
    "mailvault": {
      "type": "http",
      "url": "https://mail.example.com/api/agent/v1/mcp",
      "headers": { "Authorization": "Bearer ${MAILVAULT_AGENT_KEY}" }
    }
  }
}

# Claude Code
claude mcp add --transport http mailvault https://mail.example.com/api/agent/v1/mcp \
  --header "Authorization: Bearer $MAILVAULT_AGENT_KEY"

# Tools: whoami · list_messages · read_message · wait_for_message
#        wait_for_otp · create_namespace · request_send · get_send_request
```

## Kiểm tra chữ ký webhook

```ts
// X-MailVault-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyMailVault(secret: string, header: string, rawBody: string) {
  const { t, v1 } = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const mac = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return mac.length === v1.length && timingSafeEqual(Buffer.from(mac), Buffer.from(v1));
}

// Body: { id, type: "message.received", createdAt,
//         data: { messageId, alias, to, from, subject, codes, primaryCode, quarantine } }
// Retries: 1m, 2m, 4m … up to 8 attempts — dedupe on X-MailVault-Delivery.
```
