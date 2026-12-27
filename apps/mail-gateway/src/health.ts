/**
 * Health endpoint on 127.0.0.1 (Caddy publishes it at https://imap.<domain>/). JSON at /health,
 * a small human page at /. Status: "ok" | "disabled" | "degraded" (Worker unreachable or no TLS).
 */
import http from "node:http";
import { X509Certificate } from "node:crypto";

export interface HealthSource {
  snapshot(): Record<string, unknown> & { status: string };
}

export function certInfo(pem: Buffer | null): { subject: string; notAfter: string; daysLeft: number } | null {
  if (!pem) return null;
  try {
    const c = new X509Certificate(pem);
    const notAfter = new Date(c.validTo);
    return {
      subject: c.subjectAltName ?? c.subject,
      notAfter: notAfter.toISOString(),
      daysLeft: Math.floor((notAfter.getTime() - Date.now()) / 86_400_000),
    };
  } catch {
    return null;
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

function page(snap: Record<string, unknown> & { status: string }): string {
  const status = snap.status;
  const headline =
    status === "ok"
      ? "Đang hoạt động"
      : status === "disabled"
        ? "Đã cài đặt — chưa bật (chờ MailVault Worker lên production)"
        : "Đang gặp sự cố";
  const rows = Object.entries(snap)
    .filter(([k]) => k !== "status")
    .map(([k, v]) => `<tr><th>${esc(k)}</th><td><code>${esc(typeof v === "string" ? v : JSON.stringify(v))}</code></td></tr>`)
    .join("");
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>MailVault IMAP/SMTP — ${esc(status)}</title>
<style>body{font:14px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;margin:0;background:#fafaf7;color:#161616}
main{max-width:720px;margin:48px auto;padding:0 20px}h1{font-size:18px;margin:0 0 4px}p{margin:0 0 20px;color:#555}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:8px;background:${status === "ok" ? "#2e7d32" : status === "disabled" ? "#e6c700" : "#c62828"}}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px 0;border-top:1px solid #e6e4dc;vertical-align:top}
th{width:34%;font-weight:500;color:#555}code{font:12px ui-monospace,monospace;word-break:break-all}</style></head>
<body><main><h1><span class="dot"></span>MailVault IMAP/SMTP gateway</h1><p>${esc(headline)}</p><table>${rows}</table></main></body></html>`;
}

export function startHealthServer(host: string, port: number, source: HealthSource): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const snap = source.snapshot();
    const code = snap.status === "degraded" ? 503 : 200;
    if (req.url === "/health" || req.url === "/healthz") {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(snap));
      return;
    }
    if (req.url === "/" || req.url === "/status") {
      res.writeHead(code, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(page(snap));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}
