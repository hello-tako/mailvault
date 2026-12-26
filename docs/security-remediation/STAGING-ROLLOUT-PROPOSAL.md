# MailVault — gói đề xuất rollout staging

**Trạng thái:** chỉ để chủ xem xét. Đến thời điểm lập gói này chưa có Cloudflare write, Worker deploy, migration, canary hay production change nào.

## 1. Đích và trạng thái Cloudflare đã kiểm tra

Đích duy nhất là Worker `mail-vault-private-staging`, D1 `mail-vault-staging-db` (`50a52cf8-af74-40d3-b440-e9a99203495e`) và HTTP hostname `api-staging.takolio.com` trong zone `takolio.com` (`bbdea504a9e6fa93890bafa6575aad40`). `mailvault-staging.takolio.com` tiếp tục chỉ dành cho Email Routing; payload dưới đây không thêm route, DNS hay Email Routing binding cho hostname đó.

| Thành phần | GET hiện trạng |
|---|---|
| Cloudflare Access | Ứng dụng đã tồn tại: ID `<ACCESS_APP_ID>`; host đúng `api-staging.takolio.com`; AUD `<ACCESS_AUD>`; issuer/team `<ACCESS_TEAM_DOMAIN>`; allow policy duy nhất là email owner `<OWNER_EMAIL>`; session `1h`; auto-redirect bật; App Launcher ẩn. Không cần sửa Access app/policy. |
| Worker/domain/DNS | Worker `mail-vault-private-staging` chưa tồn tại; chưa có deployment/version; custom-domain list rỗng; DNS không có record `api-staging.takolio.com`. |
| D1 | Database đúng UUID/name, `version=production`, `num_tables=0`, dung lượng `12,288` bytes. Vì chưa có bảng nào nên hiện không có `d1_migrations` ledger. |
| R2 | `mail-vault-staging-storage` rỗng; `mail-vault-staging-backups` rỗng. |
| Queues | Cả bốn queue đúng tên, retention `86,400` giây (24 giờ); hiện mỗi queue có `0` producer và `0` consumer. |

## 2. Cấu hình Worker đề xuất

Giữ nguyên các binding staging hiện có trong `apps/worker/wrangler.staging.jsonc`: D1/R2/queues staging, Durable Object class `MailboxHub` với tag `staging-v1`, cron mỗi 5 phút, assets `../web/dist`, `workers_dev:false`. Không thêm `send_email`, Email Routing, wildcard, route cho hostname mail, canary hay production binding.

Bổ sung đúng các vars sau vào `vars` hiện có; giữ `PRIVATE_MAIL_ENABLED` là chuỗi `false` và `PRIVATE_MAIL_CANARY_WORKSPACES` rỗng:

```jsonc
"APP_ORIGIN": "https://api-staging.takolio.com",
"CF_ACCESS_TEAM_DOMAIN": "<ACCESS_TEAM_DOMAIN>",
"CF_ACCESS_AUD": "<ACCESS_AUD>"
```

Các giá trị trong dấu `<...>` là placeholder an toàn cho bản public; khi triển khai được duyệt, thay bằng giá trị đọc trực tiếp từ Access app staging trong phiên thao tác riêng và không commit giá trị thật.

Sau khi upload Worker lần đầu (khi script đã tồn tại), tạo đúng một Worker secret bằng prompt:

```sh
./apps/worker/node_modules/.bin/wrangler secret put ALLOWED_EMAILS --config apps/worker/wrangler.staging.jsonc
```

Giá trị secret duy nhất: `<OWNER_EMAIL>` (placeholder; khi triển khai được duyệt, nhập email owner qua prompt, không ghi giá trị thật vào git/config/tài liệu). Không đặt `CLOUDFLARE_API_TOKEN`, `VAPID_PRIVATE_KEY` hoặc secret tùy chọn khác trong payload này; domain sync/provisioning trong app vì vậy tiếp tục trả lỗi 503 nếu được gọi, và không thuộc smoke test rollout.

Sau khi xác minh Worker không-route, khai báo custom domain staging duy nhất trong cùng config:

```jsonc
"routes": [
  { "pattern": "api-staging.takolio.com", "custom_domain": true }
]
```

Cloudflare Custom Domain tự tạo DNS record và cấp certificate. Không tạo DNS A/CNAME thủ công. Access app đã tồn tại và chỉ cho owner; sau khi gắn domain phải kiểm tra lại hostname/AUD/policy trước khi gửi bất kỳ request ứng dụng nào. Custom Domain cấp chứng chỉ cho hostname chính xác, hostname có thể xuất hiện trong Certificate Transparency logs.

## 3. Payload backup và D1 migrations

D1 hiện rỗng, nên danh sách pending gồm **toàn bộ 41 migration** trong `apps/worker/migrations/`, từ `0001_init.sql` đến `0041_private_mail_v1.sql`; không chỉ 0040/0041. `0040_staged_attachment_workspace_scope.sql` là nền tảng cần có trước `0041_private_mail_v1.sql`.

Tìm thấy và sửa cục bộ hai recovery-gate lỗi trước khi chuẩn bị lệnh: `d1-offline-backup.mjs` trước đây luôn nhắm production DB/config; giờ hỗ trợ `--config`/`--database`. `d1-restore-verify.mjs` trước đây từ chối một snapshot hợp lệ của D1 rỗng; giờ chỉ chấp nhận trường hợp đó khi manifest xác nhận 0 bảng/0 dòng/không có virtual table. Cả hai thay đổi đã qua `node --check`; synthetic empty snapshot được restore vào SQLite tạm và đạt `integrity=ok`, foreign keys OK, 0 bảng/0 dòng. Chưa chạy exporter lên Cloudflare.

**Các lệnh dưới đây là payload chờ duyệt, chưa chạy.** Từ thư mục gốc repo:

```sh
set -e
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP="/tmp/mail-vault-staging-${RUN_ID}.sql"
MANIFEST="/tmp/mail-vault-staging-${RUN_ID}.manifest.json"
BACKUP_READBACK="/tmp/mail-vault-staging-${RUN_ID}.r2.sql"
MANIFEST_READBACK="/tmp/mail-vault-staging-${RUN_ID}.r2.manifest.json"

node scripts/ops/d1-offline-backup.mjs \
  --config=wrangler.staging.jsonc \
  --database=mail-vault-staging-db \
  --output="$BACKUP" \
  --manifest="$MANIFEST"
node scripts/ops/d1-restore-verify.mjs --file="$BACKUP" --manifest="$MANIFEST" --json

./apps/worker/node_modules/.bin/wrangler r2 object put \
  "mail-vault-staging-backups/pre-migration/${RUN_ID}/d1.sql" \
  --remote --file="$BACKUP"
./apps/worker/node_modules/.bin/wrangler r2 object put \
  "mail-vault-staging-backups/pre-migration/${RUN_ID}/d1.manifest.json" \
  --remote --file="$MANIFEST"
./apps/worker/node_modules/.bin/wrangler r2 object get \
  "mail-vault-staging-backups/pre-migration/${RUN_ID}/d1.sql" \
  --remote --file="$BACKUP_READBACK"
./apps/worker/node_modules/.bin/wrangler r2 object get \
  "mail-vault-staging-backups/pre-migration/${RUN_ID}/d1.manifest.json" \
  --remote --file="$MANIFEST_READBACK"
cmp "$BACKUP" "$BACKUP_READBACK"
cmp "$MANIFEST" "$MANIFEST_READBACK"

./apps/worker/node_modules/.bin/wrangler d1 time-travel info \
  mail-vault-staging-db --config apps/worker/wrangler.staging.jsonc --json \
  | tee "/tmp/mail-vault-staging-${RUN_ID}.bookmark.json"

./apps/worker/node_modules/.bin/wrangler d1 migrations list \
  mail-vault-staging-db --remote --config apps/worker/wrangler.staging.jsonc
./apps/worker/node_modules/.bin/wrangler d1 migrations apply \
  mail-vault-staging-db --remote --config apps/worker/wrangler.staging.jsonc
./apps/worker/node_modules/.bin/wrangler d1 migrations list \
  mail-vault-staging-db --remote --config apps/worker/wrangler.staging.jsonc
```

`r2 object put` và `d1 migrations apply` là remote writes, chỉ được thực hiện sau khi chủ duyệt chính payload staging này. Hai `r2 object get` sau upload so sánh nguyên byte của cả SQL dump và manifest với bản local; `set -e` dừng chuỗi nếu verify thất bại. Lưu bookmark JSON cùng manifest. Không dùng script `db:migrate:remote` của package vì nó không truyền `wrangler.staging.jsonc` và có thể trỏ nhầm config mặc định. Dừng nếu backup, SQLite restore, read-back, bookmark hoặc ledger preflight sai lệch.

## 4. Hai bước Worker/custom-domain rollout

Thực hiện migration sau backup/restore gate và trước khi có host phục vụ API. Sau đó build assets và tạo bản staging **chưa gắn route**. Lệnh đầu dùng config hiện tại (không có `routes`), `workers_dev:false`:

```sh
node ./apps/web/node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit
node ./apps/web/node_modules/vite/bin/vite.js build apps/web
./apps/worker/node_modules/.bin/wrangler deploy \
  --config apps/worker/wrangler.staging.jsonc --keep-vars
```

Ghi version ID từ receipt/Deployments; đó là rollback anchor không-route. Tạo `ALLOWED_EMAILS` secret bằng lệnh ở mục 2. Chỉ sau khi metadata/bindings/D1 đã qua kiểm tra, thêm route `api-staging.takolio.com` ở mục 2 vào config và chạy cùng lệnh deploy lần hai. Không bật `workers_dev`; route public duy nhất là custom domain chính xác dưới Access.

## 5. Verification sau khi được duyệt

1. GET Access app và policies: giữ app ID/AUD/hostname, owner-only policy, 1h session, auto-redirect và launcher ẩn.
2. GET Worker domain/DNS: chỉ có `api-staging.takolio.com` → `mail-vault-private-staging`, enabled; `previews_enabled=false`; không có wildcard/route khác. Xác nhận DNS record do Custom Domain tạo, không đổi record mail.
3. GET Worker settings/architecture: `workers_dev=false`; staging D1/R2/queue/DO bindings đúng; cron `*/5 * * * *`; không có `EMAIL`/Email Routing binding; secret chỉ tồn tại dưới tên `ALLOWED_EMAILS` (giá trị không đọc/hiển thị).
4. D1 `migrations list` không còn pending; `SELECT COUNT(*) FROM d1_migrations` là 41; `sqlite_master` có schema từ migration mới, gồm private-mail tables. Snapshot receipt, SHA-256, byte size và row counts khớp manifest.
5. Queue GET: ingest và scheduler gắn đúng Worker làm producer/consumer, DLQ đúng cặp; retention vẫn 24h. Ban đầu không có queue messages nào được kỳ vọng; kiểm tra queue metrics trước khi consumer bắt đầu xử lý.
6. Sau owner login qua Access, `GET /api/health` trả 200; chưa đăng nhập thì hostname chuyển tới Access. Giữ `PRIVATE_MAIL_ENABLED=false` và allowlist workspace rỗng; kiểm tra config/tests thay vì POST tạo inbox. Không chạy canary.

## 6. Rollback

- **Worker/domain:** giữ version ID của deploy đầu không-route. Nếu bản gắn domain lỗi, rollback tới version ID đó:
  ```sh
  ./apps/worker/node_modules/.bin/wrangler rollback <NO_ROUTE_VERSION_ID> \
    --name mail-vault-private-staging \
    --config apps/worker/wrangler.staging.jsonc
  ```
  Cloudflare mô tả rollback là deployment 100% vào version đã chọn và áp dụng cho routes/domains. Xác minh GET domain/DNS sau rollback. Rollback Worker **không** đảo D1 schema hay thay bindings. Nếu domain vẫn còn gắn, dùng GET lấy domain ID rồi chỉ detach domain ID của `api-staging.takolio.com`; không xóa Email Routing hoặc hostname khác.
- **D1:** không viết down migration, không sửa tay ledger. Chỉ khi cần quay schema về trạng thái trước migration, dừng/khóa truy cập staging trước, rồi restore bookmark pre-migration đã ghi:
  ```sh
  ./apps/worker/node_modules/.bin/wrangler d1 time-travel restore \
    mail-vault-staging-db --bookmark=<PRE_MIGRATION_BOOKMARK> \
    --config apps/worker/wrangler.staging.jsonc
  ```
  Đây là thao tác destructive ghi đè database tại chỗ, cần xác nhận tương tác; lưu bookmark trước/sau restore. D1 đang rỗng và feature/canary off nên snapshot trước migration là cơ sở phục hồi. Sau khi có dữ liệu canary, không restore snapshot cũ nếu chưa bảo toàn dữ liệu mới.
- Không thay đổi production, Email Routing, apex rules/catch-all, `mailvault-staging.takolio.com` hoặc PR/branch mobile trong bất kỳ bước rollback nào.

## 7. Release blockers còn lại

- Source đang ở branch `upgrade/mailvault-hardening-20261224`, HEAD `3b611695af537fcc3baca353dbf0e1d8c1e9237a` **cộng các thay đổi local chưa commit**. Chưa có immutable commit/build hash hoặc Worker version ID; cần đóng băng source và ghi artifact/version ID trước khi gọi đây là release target.
- Kết quả Playwright gần nhất là 56/70 pass, 14 fail: 13 UI interaction/layout assertions và một `/api/domains/sync` 503 do local E2E không có `CLOUDFLARE_API_TOKEN`. Clean-main comparison chưa xác lập vì local E2E Worker không ready trong 120 giây. Không gán 13 lỗi UI cho hardening hoặc baseline nếu chưa có comparison.
- Trước đó Worker suite đạt 76/76 files, 727/727 tests; web 141/141; root 9/9; focused 15/15. Sau recovery-helper change hiện đã chạy syntax checks và empty-snapshot verify thành công; chưa chạy lại toàn bộ suite.
- Private Mail vẫn đóng mặc định; staging deploy và migration chưa được thực hiện; production chỉ được xem xét sau khi staging gates hoàn thành và chủ xác nhận payload production cụ thể riêng.

## Nguồn

- [Cloudflare Workers Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) — cú pháp Wrangler, DNS/certificate tự tạo, Access và phạm vi host.
- [Cloudflare D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/) — ledger `d1_migrations` và áp dụng migrations còn pending.
- [D1 Time Travel và backups](https://developers.cloudflare.com/d1/reference/time-travel/) — bookmark/retention và restore destructive.
- [D1 export hỗ trợ virtual tables (2026-11-12)](https://developers.cloudflare.com/changelog/post/2026-11-12-d1-export-virtual-tables/) — tuỳ chọn SQLite-only không import ngược vào D1.
- [Worker rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) — rollback version, routes/domains và giới hạn bindings.
- Repo: `docs/security-remediation/OPERATIONS.md` (staging gates §100–123); `apps/worker/wrangler.staging.jsonc`; `scripts/ops/d1-offline-backup.mjs`; `scripts/ops/d1-restore-verify.mjs`.
