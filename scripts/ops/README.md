# scripts/ops — Cloudflare IaC, Backup & Operations Scripts

Tất cả script trong thư mục này đều **idempotent** (chạy lại nhiều lần không hỏng) và **không bao giờ ghi hoặc in secret thô**.

Biến môi trường chung:
- `CLOUDFLARE_API_TOKEN` (hoặc `CF_API_TOKEN`) — Cloudflare API token có quyền tối thiểu theo [INFRA-BOOTSTRAP-GUIDE.md](../../docs/INFRA-BOOTSTRAP-GUIDE.md).
- `CLOUDFLARE_ACCOUNT_ID` (hoặc `CF_ACCOUNT_ID`) — ID tài khoản Cloudflare đích.

| Script | Mục đích | Ghi chú |
| :--- | :--- | :--- |
| `cf-infra.mjs` | Script IaC duy nhất (`plan`, `apply`, `health`) đồng bộ D1, R2, KV, Queues/DLQ, Vectorize, DO, Custom Domains, Email Routing, DNS (MX/SPF/DKIM/DMARC) & kiểm tra secrets | Mặc định `--mode=plan` (chỉ đọc). Hỗ trợ `--offline-plan`. Chạy qua `pnpm infra:plan` / `infra:apply` / `infra:health`. |
| `commercial-ops.mjs` | Kiểm tra sức khoẻ 9 hạng mục cho `mail.tung.codes`, host cá nhân & cổng `code.*` | Chạy qua `pnpm ops:verify` và workflow `.github/workflows/health-check.yml`. |
| `d1-offline-backup.mjs` | Xuất D1 (gồm bảng ảo FTS5) ra file `.sql` thuần + manifest SHA-256 | Xuất trigger **sau** `INSERT` để restore không bị lỗi. Dùng bởi `.github/workflows/backup.yml`. |
| `d1-restore-verify.mjs` | Khôi phục thử `.sql` vào SQLite tạm, kiểm tra `integrity_check`, `foreign_key_check`, FTS5 & SHA-256 manifest | Chạy qua `pnpm ops:backup:verify -- --file=... --manifest=...`. |
| `r2-manifest-backup.mjs` | Xuất manifest kiểm kê đối tượng R2 (key, size, ETag, inventory SHA-256) chỉ đọc | Hỗ trợ `--dry-run`. |
| `check-ci-token.sh` | Kiểm tra nhanh quyền đọc của token CI trước khi đưa vào GitHub Secrets | Chỉ đọc. |
| `queues-subscription.sh` | Gắn Email Sending event subscription của 1 zone vào queue `mail-delivery-events` | Tự export `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` cho Wrangler `4.160.0`. |
| `portal-route.sh` | Tạo DNS `AAAA 100::` proxied và gắn service route cho host cổng `code.*` | Không nằm trong `wrangler.jsonc`. |
