# MailVault Operations & Incident Runbook

Tài liệu xử lý nhanh các sự cố vận hành thường gặp cho MailVault trên Cloudflare.

---

## 1. Thư đến không vào hộp thư (Inbound stopped / MX drift)

1. **Kiểm tra nhanh trạng thái:**
   ```bash
   pnpm ops:verify
   CLOUDFLARE_API_TOKEN=... pnpm infra:plan
   ```
2. **Kiểm tra cấu hình DNS & Email Routing:**
   - Gọi `GET /api/domains/<id>/deliverability` (hoặc xem mục `email_routing` / `email_catch_all` / `dns_mx` trong `pnpm infra:plan`).
   - Đảm bảo đủ 3 bản ghi MX `route1/2/3.mx.cloudflare.net` và không có MX bên thứ 3 xen lẫn.
   - Đảm bảo quy tắc Catch-All trỏ tới Worker `mail-vault`.
3. **Kiểm tra alias & log bị từ chối:**
   - MailVault **không** tự tạo alias mới; địa chỉ nhận phải ở trạng thái `ACTIVE`.
   - Tra cứu Cloudflare Workers Logs theo `traceId` (`mail_...`) và các event `mail_rejected` (`reason`: `unknown_recipient`, `rate_limited`, `blocked_sender`, `too_many_attachments`, `too_large`, `unauthenticated`).
4. **Sửa drift:**
   - Chạy `pnpm infra:plan` để xác nhận diff, sau đó chạy `pnpm infra:apply -- --confirm-production` (chỉ dùng `--allow-takeover` khi có MX/catch-all cũ cần thay).

---

## 2. Hàng đợi tồn đọng & Dead-Letter Queue (DLQ)

MailVault dùng 3 cặp Queue + DLQ (mọi retry đều có exponential backoff):
- `mail-ingest` -> `mail-ingest-dlq` (commit metadata sau khi đã lưu raw `.eml` vào R2).
- `mail-send-scheduler` -> `mail-send-scheduler-dlq` (gửi hẹn giờ).
- `mail-delivery-events` -> `mail-delivery-events-dlq` (sự kiện giao thư từ Email Sending).

**Kiểm tra an toàn `mail-ingest-dlq` (mặc định chỉ đọc, không log nội dung thư):**
```bash
cd apps/worker
CLOUDFLARE_API_TOKEN=... node scripts/ingest-dlq.mjs \
  --account-id=<acc> --dlq-id=<dlq-id> --queue-id=<queue-id> \
  --database-id=<d1-id> --bucket=mail-vault-storage
```
**Replay các job đủ điều kiện (`never_committed` hoặc `partially_committed`):**
```bash
CLOUDFLARE_API_TOKEN=... node scripts/ingest-dlq.mjs --replay ...
```
> **Lưu ý:** Mọi bản gốc `.eml` và tệp đính kèm vẫn an toàn trên R2 trong suốt thời gian job nằm ở DLQ.

---

## 3. Bounce cao, complaint, hoặc thư gửi bị chặn bởi suppression list

1. **Xem tỉ lệ giao thư & backlog:**
   - Gọi `GET /api/ops/status` (kiểm tra `delivery.last24h` và `delivery.last7d`: `deliveryRatePct`, `bounceRatePct`, `complaintRatePct`, `activeSuppressions`).
   - Ngưỡng cảnh báo tự động (cron mỗi giờ, cooldown 24h): `bounceRatePct >= 5%` hoặc `complaintRatePct >= 0.5%` (với `>= 10` lượt gửi đã kết thúc trong 24h).
2. **Xem và gỡ địa chỉ khỏi danh sách ức chế (suppression list):**
   - Liệt kê: `GET /api/suppressions?q=example.com&reason=BOUNCE_HARD`
   - Thêm thủ công: `POST /api/suppressions` với `{ "address": "user@example.com", "reason": "MANUAL" }`
   - Gỡ sau khi xác nhận hộp thư đã hoạt động lại: `DELETE /api/suppressions/user%40example.com`
3. **Kiểm tra căn chỉnh SPF/DKIM/DMARC (chống vào spam):**
   - Gọi `GET /api/domains/<id>/deliverability` để xem điểm (`0–100`), số lượt DNS lookup SPF (`<= 10`), trạng thái DKIM trên `send.<domain>`, và chính sách DMARC.
   - Đảm bảo `AUTH_EMAIL_FROM` dùng subdomain đã onboard Email Sending (ví dụ `noreply@send.tung.codes`).

---

## 4. Sao lưu & khôi phục D1 / R2 có kiểm chứng

### Sao lưu D1 thủ công (kèm manifest SHA-256)
```bash
export CLOUDFLARE_API_TOKEN="<backup-token>"
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
node scripts/ops/d1-offline-backup.mjs \
  --output=mailvault-$(date -u +%F).sql \
  --manifest=mailvault-$(date -u +%F).manifest.json
```
*(Trigger được xuất **sau** toàn bộ `INSERT` và backfill FTS5 để không bị `prevent_deleted_message_resurrection` chặn khi khôi phục.)*

### Kiểm chứng file sao lưu trước khi tin tưởng / khôi phục
```bash
pnpm ops:backup:verify -- \
  --file=mailvault-2026-12-17.sql \
  --manifest=mailvault-2026-12-17.manifest.json
```
Lệnh này dựng một DB SQLite tạm, nạp toàn bộ file `.sql`, chạy `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, kiểm tra bảng `messages_fts`, đối chiếu SHA-256 và số dòng từng bảng theo manifest, rồi xoá DB tạm.

### Khôi phục D1
- **Lỡ xoá/sửa gần đây (trong 30 ngày):** ưu tiên **Cloudflare D1 Time Travel** (`wrangler d1 time-travel restore mail-vault-db --timestamp=<iso>`).
- **Mất toàn bộ DB:** tạo DB mới, kiểm chứng `.sql` bằng `ops:backup:verify`, sau đó nạp:
  ```bash
  cd apps/worker
  npx wrangler d1 execute mail-vault-db --remote --file=../../mailvault-2026-12-17.sql
  ```
  Cron giờ kế tiếp sẽ tự động backfill lại nội dung tìm kiếm FTS5 từ R2 (`app_settings.ftsBodyBackfill` đã được xoá trong bản dump).

### Kiểm kê R2 (manifest chỉ đọc)
```bash
node scripts/ops/r2-manifest-backup.mjs \
  --bucket=mail-vault-storage \
  --output=r2-manifest-$(date -u +%F).json
```

---

## 5. Xoay vòng (rotate) secrets & API tokens

1. Tạo token/secret mới tại nhà cung cấp (Cloudflare / Google / Dodo / FPT / TypeSafe).
2. Cập nhật bằng `npx wrangler secret put <NAME>` (không sửa file track trong git).
3. Kiểm tra scope token CI mới trước khi thu hồi token cũ:
   ```bash
   CF_API_TOKEN="<new-token>" ./scripts/ops/check-ci-token.sh
   ```
4. **Lưu ý riêng cho `ENCRYPTION_MASTER_KEY`:** đây là khoá gốc giải mã token BYOC và AI key trong D1. Trước khi đổi, cần giải mã/mã hoá lại các cột `encrypted_*` hoặc yêu cầu khách BYOC kết nối lại token.
5. **Lưu ý `apps/worker/.dev.vars.production`:** file này được `.gitignore`, nên xoá khỏi máy cá nhân sau khi đã nạp hết secret lên Cloudflare.

---

## 6. Cảnh báo chi phí / hạn mức Cloudflare tăng đột biến

1. Xem `costGuardrails` tại `GET /api/ops/status` (ngưỡng mặc định: `COST_WARN_PCT=75`, `COST_CRIT_PCT=90`, `R2_BUDGET_GB=10`).
2. Các biến môi trường kiểm soát nhanh (cập nhật qua Cloudflare Dashboard hoặc `wrangler.jsonc` sau khi duyệt):
   - Giảm `MAX_SENDS_PER_DAY` (mặc định `50`) và `OUTBOX_BURST_PER_MIN` (mặc định `30`).
   - Giảm `INBOUND_RATE_LIMIT_PER_MIN` (mặc định `60`) hoặc thêm domain spam vào `INBOUND_BLOCKED_DOMAINS`.
   - Cấu hình `OPS_ALERT_WEBHOOK_URL` để nhận cảnh báo ngoài băng ngay cả khi D1 hoặc email gửi gặp sự cố.
   - Cân nhắc đặt `observability.head_sampling_rate` (ví dụ `0.1`) nếu lưu lượng static asset lớn, và bật R2 Lifecycle Rule 90 ngày trên bucket `mail-vault-backups`.

---

## 7. Rollback Worker & Bảo vệ nhánh `main`

- **Rollback Worker về phiên bản trước:** chạy GitHub Action `Rollback` (`.github/workflows/rollback.yml`) với `version_id` từ:
  ```bash
  cd apps/worker && npx wrangler versions list --config wrangler.jsonc
  ```
  *(Lưu ý: rollback chỉ hoàn tác mã Worker, không hoàn tác D1 migration. Mọi migration như `0034` đều được thiết kế chỉ thêm mới / additive để phiên bản Worker cũ vẫn chạy an toàn.)*
- **Khuyến nghị bảo mật GitHub Actions:** bật **Required reviewers** trên GitHub environment `production` (Settings -> Environments -> `production`) để mọi lần merge vào `main` đều cần chủ dự án bấm duyệt trước khi chạy job `deploy`.
