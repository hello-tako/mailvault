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
umask 077
base="${BACKUP_ROOT:?}/mailvault-d1-$(date -u +%Y%m%dT%H%M%SZ)"
node scripts/ops/d1-offline-backup.mjs \
  --output="$base.sql" --manifest="$base.manifest.json"
```

Chọn thư mục riêng đã mã hóa ngoài Git. Cấp quyền đọc D1 qua hồ sơ môi trường. Công cụ từ chối ghi đè và xuất trigger sau khi nạp dữ liệu để các trigger bảo vệ không chặn việc khôi phục. Lưu và bảo vệ manifest D1 riêng với bản SQL.

### Kiểm tra D1 ngoại tuyến

```bash
node scripts/ops/d1-restore-verify.mjs \
  --file="${base:?}.sql" --manifest="$base.manifest.json"
```

Kiểm tra SHA-256 và kích thước trước khi nạp SQL. Dùng SQLite có FTS5 và chế độ `-safe`. Công cụ dựng DB tạm, chạy `integrity_check`, `foreign_key_check`, đọc chỉ mục tìm kiếm, đối chiếu số dòng và số trigger nếu có trong manifest rồi xóa DB tạm.

### Khôi phục D1

1. Xác nhận tài khoản, thời điểm, mã DB và kế hoạch quay lui. Trước mọi thay đổi thật, giữ bản sao hiện trạng cùng bookmark Time Travel.
2. Dựng DB đích **mới và cách ly**, tắt gửi, cron, webhook và consumer. Xác minh tên, ID, cấu hình Wrangler của đích. Tránh lệnh nạp dữ liệu trỏ về DB nguồn.
3. Nạp bản SQL đã xác minh. Đối chiếu bảng, trigger, khóa ngoại và D1 migrations. Khôi phục R2 vào kho mới, so các tham chiếu và tệp theo cùng mốc trước khi bật lập chỉ mục. `ftsBodyBackfill` còn chờ nếu dữ liệu thiếu. Không đặt thủ công thành `done`.

### Kiểm kê và sao lưu R2

Chỉ sử dụng thư mục mới trên ổ đã mã hóa nằm ngoài Git. Cấp quyền đọc danh sách và nội dung đúng bucket qua hồ sơ môi trường. Công cụ dùng GET, không tự mã hóa. `--dry-run` chỉ kiểm kê. `--output` chỉ lưu danh sách. `--snapshot` tải nội dung tuần tự, ghi thư mục quyền `0700` và tệp `0600`.

```bash
umask 077
snapshot="${BACKUP_ROOT:?}/mailvault-r2-$(date -u +%Y%m%dT%H%M%SZ)"
node scripts/ops/r2-manifest-backup.mjs --bucket=mail-vault-storage --dry-run
node scripts/ops/r2-manifest-backup.mjs --bucket=mail-vault-storage --snapshot="$snapshot"
```

Lưu SHA-256 của `manifest.json` vào biên nhận bảo vệ riêng. Trên máy ngoại tuyến, đặt `snapshot` là đường dẫn bản sao, `MANIFEST_SHA256` lấy từ biên nhận. Không tính lại mã kỳ vọng từ chính bản sao đang kiểm tra.

```bash
node scripts/ops/r2-manifest-backup.mjs --verify "${snapshot:?}" "${MANIFEST_SHA256:?}"
```

- Manifest v2 ánh xạ từng `objects[i]` với `i.blob`, bắt đầu từ 0. Giữ nguyên khóa object và MIME khi nạp vào kho đích đã cách ly. Không dùng khóa làm đường dẫn tệp. Kiểm lại SHA-256 từ đích trước chuyển lưu lượng.
- Nếu ETag, kích thước, danh sách hoặc thời gian sửa thay đổi, dừng và giữ bản sao thành công gần nhất. Dùng thư mục mới cho lần thử sau. Hai lượt kiểm kê không bảo đảm ảnh chụp nguyên tử giữa D1 và R2.
- Bản sao thử dùng dữ liệu giả. Chưa có bản sao R2 production độc lập, chính sách lưu giữ hoặc phép đo RPO/RTO thực tế. Danh sách khóa D1 không chứng minh đối tượng còn tồn tại.

### Đối chiếu D1 với nội dung R2 ngoại tuyến

Dùng bản R2 đủ bucket, không lọc theo tiền tố. Cần manifest D1 tin cậy và SHA-256 của manifest R2 đã lưu riêng.

```bash
node scripts/ops/d1-restore-verify.mjs \
  --file="${base:?}.sql" --manifest="$base.manifest.json" \
  --snapshot="${snapshot:?}" --snapshot-sha256="${MANIFEST_SHA256:?}"
```

Với mỗi thư có `deletion_pending=0`, đối chiếu khóa MIME, khóa nội dung đã phân tích nếu có và khóa tệp đính kèm. So dung lượng MIME và tệp đính kèm với D1. Mọi tệp R2 phải khớp SHA-256 trong manifest. Nếu thiếu tệp hoặc lệch dung lượng, giữ đích cách ly và lấy lại bản sao phù hợp trước khi tiếp tục.

Phép kiểm tra chỉ bao phủ thư đã ghi nhận. Kiểm kê riêng các tệp đang tải, tác vụ chờ, dữ liệu đánh dấu xóa và gói Worker khách. Việc các mã băm khớp không xác nhận hai nguồn cùng thời điểm hoặc chứng minh RPO.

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
  Rollback chỉ thay mã Worker. Xác minh bản trước đọc được sổ sự kiện và lệnh gửi của schema hiện hành. Sau 0039, không quay về bản bỏ qua các sổ này khi còn giao dịch dở.
- Ngày 19/12, workflow trên `main` từ xa vẫn có thể triển khai khi push. Bản cục bộ chuyển sang `workflow_dispatch` từ `main` với `deploy_production=true`. Trước khi đồng bộ mã, kiểm tra workflow thực tế, bảo vệ nhánh và yêu cầu duyệt độc lập trên environment `production`.

## 8. Phân công và đối soát sau 0039

Chưa có tên người trực hoặc người duyệt được xác nhận. Trước mỗi đợt ghi vào phiếu phát hành người trực chính, dự phòng, người phụ trách Dodo, người duyệt phát hành, kênh cảnh báo đã thử và thời điểm bàn giao UTC. Đầu mối trực có quyền dừng đợt khi sai tiền, sai quyền, mất thư, gửi trùng hoặc lộ dữ liệu.

| Tín hiệu | Người xử lý | Bằng chứng cần kiểm tra |
| --- | --- | --- |
| `billing-review` | Phụ trách thanh toán | `REVIEW` ngay lần quét kế tiếp hoặc sự kiện chờ quá 15 phút. So mã sự kiện, hóa đơn, thuê bao, sản phẩm, tiền tệ, giá, thuế, giảm giá, thực thu và hoàn tiền với Dodo đúng môi trường |
| `send-unknown` | Trực vận hành mail | Lệnh BYOC chưa xác nhận hoặc thư chủ hệ thống `UNKNOWN` quá 15 phút. Kiểm tra Sent, mã lệnh, biên nhận và kết quả từng người nhận. Không tự gửi lại |
| `queue-backlog` | Trực hạ tầng | Mỗi 5 phút kiểm tra hàng đợi nhận và sự kiện giao. Cảnh báo nếu thư cũ nhất chờ từ 15 phút. Mỗi giờ kiểm tra thêm tác vụ lưu bị kẹt, từ 5 thư hẹn giờ quá hạn, 25 tác vụ xóa chờ hoặc 3 tác vụ xóa lỗi |
| Lỗi sau phát hành | Người duyệt cùng trực hạ tầng | Dừng nâng cấp, đối chiếu mã băm bản đã phát hành và phiên bản trước trên từng workspace. Lưu kết quả quay lui và kiểm tra lại nhận, gửi, quyền |

Ba loại cảnh báo trên có khoảng nghỉ riêng 24 giờ sau khi chuyển thành công. Thử cả webhook dự phòng với `OPS_ALERT_WEBHOOK_URL` và đường email đến người trực ở môi trường thử. Dùng `GET /api/ops/status` xem `alertStreaks`, `backlog.queues` và `delivery`. Giá trị `null` là thiếu số liệu. Kiểm tra trực tiếp Cloudflare Queues và DLQ nếu chưa đọc được. Số thư chờ theo lịch bao gồm thư chưa đến hạn.

### Thời gian phản hồi API

Trong bản cục bộ sau tag 0039, sự kiện `http_api` trong Analytics Engine dùng `blob3` cho nhóm HTTP, `blob4` cho mẫu route Hono, `double2` cho thời gian xử lý theo ms. Không nhóm theo địa chỉ, mã thư hoặc chuỗi truy vấn. Khi đã phát hành, dùng dữ liệu mới trong cùng khoảng thời gian và so sánh riêng từng nhóm trạng thái.

```sql
SELECT blob4 AS route, blob3 AS status_class, SUM(_sample_interval) AS requests,
       quantileWeighted(0.50)(double2, _sample_interval) AS p50_ms,
       quantileWeighted(0.95)(double2, _sample_interval) AS p95_ms,
       quantileWeighted(0.99)(double2, _sample_interval) AS p99_ms
FROM "mailvault-events"
WHERE blob1='http_api' AND blob4<>'' AND timestamp >= NOW() - INTERVAL '7' DAY
GROUP BY blob4, blob3
ORDER BY requests DESC
```

Không có dòng sau khi lọc nghĩa là chưa đủ dữ liệu. Đo độ trễ trình duyệt riêng. Mục tiêu p95 cho danh sách dưới 300 ms và cho chi tiết dưới 250 ms.

### Quyết định REVIEW

1. Mở Console, Thanh toán, Đối soát thanh toán bằng tài khoản vận hành. Đối chiếu sổ Dodo với `billing_effects`, `billing_refunds`, `billing_invoices` và `workspace_subscriptions`. Hóa đơn PENDING cũ thiếu hạn cần tra riêng dù danh sách REVIEW trống.
2. Ghi kết quả và chứng từ tham chiếu vào phiếu hạn chế quyền xem. Không ghi payload, khóa, địa chỉ hoặc dữ liệu thẻ vào ô mã phiếu. Dùng **Kiểm tra lại** khi đã xử lý nguyên nhân. Chờ cron, đối chiếu lại quyền và số kỳ. HTTP 409 yêu cầu tải lại.
3. Chỉ **Đóng sự kiện** khi có căn cứ không cần xử lý thêm. Sau xác nhận, hệ thống xóa nội dung sự kiện, lưu người xử lý, phiên bản, lý do và mã phiếu. Quyết định này ngừng phát lại, giữ nguyên hóa đơn và gói. Thiếu bằng chứng thì giữ REVIEW và tạm dừng checkout theo [quy trình](./MAILVAULT-RELEASE.md).

### Canary cho Worker BYOC

1. Kiểm tra danh sách workspace được phép nâng, cấu hình miền, ràng buộc D1/R2 và bản quay lui. Cần một workspace `SELF_HOSTED` nội bộ kết nối tài khoản thử độc lập. Hệ thống lấy toàn bộ node nội bộ đủ điều kiện làm đợt đầu. Nếu danh sách chứa khách ngoài phạm vi, dừng trước khi chạy thật.
2. Công bố phiên bản mới ở kênh `canary`. Chạy xem trước trong Console hoặc `POST /api/fleet/rollout` với `{"targetVersion":"<phiên bản>","stage":0,"batchSize":20,"dryRun":true}`. Chỉ sau khi duyệt mới dùng `dryRun=false`. Xem trước chỉ liệt kê tối đa một lô.
3. Thực hiện từng lô cùng đợt. Xem `fleet_canary.completed_at` và số node theo `fleet_cohort.stage`. Đợt 5%, 25%, 100% tính lũy kế trên danh sách đã cố định, làm tròn xuống. Nhóm nhỏ có thể rỗng. Khi thiếu mẫu, dừng và bổ sung bằng chứng thử trước đợt sau. Theo dõi tối thiểu 24 giờ **từ khi hoàn tất từng đợt**. Sau 24 giờ ở 100%, xác nhận lại đợt 100% để chuyển sang `stable`. Cron không tự nâng cấp.
4. Trước mỗi lần duyệt, kiểm tra sức khỏe thật qua `/api/health`, phiên bản, thử nhận và gửi có kiểm soát, tỷ lệ giao, p95, cảnh báo, số dư hạn mức và lệch quyền. Trạng thái triển khai trong D1 chỉ phản ánh thao tác upload và gắn miền. Lưu cỡ mẫu và thời gian quan sát. Không dùng số đo cục bộ thay cho số liệu khách.
5. Để quay lui chọn chính bản đã nâng và `stage=-1`. Chạy xem trước rồi xử lý theo lô tới khi từng node đã trở về `previous`. Đối chiếu riêng node không còn kết nối, token đã thu hồi hoặc tải lên mất phản hồi. Giữ bản đã quay lui ngoài kênh mặc định. Quy trình này chỉ quản lý Worker khách. GitHub Actions quản lý riêng Worker nền tảng.

### Kiểm thử phục hồi và điện thoại

- Phục hồi trong môi trường khóa gửi. So số dòng, khóa ngoại, trigger, bản gốc R2, checksum tệp, toàn văn, quyền và biên nhận. RTO tính từ lúc tuyên bố sự cố đến khi đọc được dữ liệu đã kiểm chứng. RPO tính từ mốc dữ liệu khớp cuối cùng đến sự cố. Mục tiêu lần lượt tối đa 4 giờ và 15 phút.
- Trên Safari iOS và Chrome Android, ghi kiểu máy, phiên bản hệ điều hành và trình duyệt. Dùng VoiceOver hoặc TalkBack, tăng chữ lên 200%, mở bàn phím và xoay màn hình khi trả lời. Kiểm tra thứ tự focus, chạm nút Gửi, đóng hộp thoại, mạng chập chờn, tải lại nháp HTML kèm tệp đã tải lên và đổi workspace. Dừng nếu tệp mất mà không cảnh báo, nút bị che, tên người nhận sai hoặc gửi lặp.
