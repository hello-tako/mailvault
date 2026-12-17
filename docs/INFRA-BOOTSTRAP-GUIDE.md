# MailVault Cloudflare Infrastructure Bootstrap Guide

Tài liệu hướng dẫn dựng lại toàn bộ hạ tầng MailVault từ đầu trên một tài khoản/zone Cloudflare mới bằng **một script IaC idempotent duy nhất**: [cf-infra.mjs](../scripts/ops/cf-infra.mjs).

---

## 1. Ma trận quyền API token tối thiểu (Least Privilege)

Khuyến nghị tách làm **3 token riêng biệt** thay vì dùng chung một token cho mọi tác vụ:

| Token | Mục đích | Quyền Account tối thiểu | Quyền Zone tối thiểu |
| :--- | :--- | :--- | :--- |
| **1. Bootstrap / Runtime (`CLOUDFLARE_API_TOKEN`)** | Chạy `cf-infra.mjs`, watchdog & provisioning | `Account Settings: Read`, `D1: Edit`, `Workers Scripts: Edit`, `Workers R2 Storage: Edit`, `Queues: Edit`, `Vectorize: Edit` (tuỳ chọn), `Email Sending: Edit` | `Zone: Read`, `DNS: Edit`, `Email Routing Rules: Edit`, `Email Routing Addresses: Read`, `Workers Routes: Edit` |
| **2. CI Deploy (GitHub `production` secret)** | Chạy `d1 migrations apply` và `wrangler deploy` | `Workers Scripts: Edit`, `D1: Edit`, `Queues: Edit`, `Workers R2 Storage: Read` | Chỉ chọn các zone có custom domain |
| **3. Offline Backup (khuyến nghị tách riêng)** | Chạy [backup.yml](../.github/workflows/backup.yml) | `D1: Read`, `Workers R2 Storage: Edit` (chỉ giới hạn bucket `mail-vault-backups`) | Không cần |

---

## 2. Dựng lại từ đầu trên tài khoản/zone mới

### Bước 1: Chuẩn bị mã nguồn & cấu hình
```bash
pnpm install --frozen-lockfile
```
Chỉnh sửa các trường định danh trong `apps/worker/wrangler.jsonc` (nếu đổi sang tài khoản/domain mới):
- `vars.CF_ACCOUNT_ID`, `vars.APP_ORIGIN`, `vars.SAAS_PUBLIC_HOSTS`, `vars.AUTH_EMAIL_FROM`, `vars.PORTAL_ORIGIN`.
- `routes` (các `custom_domain`).
- `d1_databases[0].database_id` (sẽ cập nhật sau khi `infra:apply` tạo D1 mới).

### Bước 2: Xem trước blueprint (chỉ đọc, không gọi API)
```bash
pnpm infra:plan:offline
```

### Bước 3: Chạy dry-run/plan đối chiếu tài khoản Cloudflare thật (chỉ đọc)
```bash
export CLOUDFLARE_API_TOKEN="<token>"
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
pnpm infra:plan
```
Kiểm tra kỹ mọi dòng `[CREATE]`, `[UPDATE]`, `[BLOCKED]` (ví dụ xung đột MX cũ) và `[MANUAL]`. Script mặc định chỉ gửi `GET` và chặn mọi lệnh ghi.

### Bước 4: Áp dụng hạ tầng (idempotent, chạy lại nhiều lần không hỏng)
```bash
pnpm infra:apply -- --confirm-production --zones=yourdomain.com
```
- Nếu tạo D1 mới lần đầu, sao chép `uuid` vào `apps/worker/wrangler.jsonc` rồi chạy lại với `--apply-migrations`.
- Để publish Worker sau khi duyệt: thêm `--deploy-worker` (tương đương `wrangler deploy --keep-vars`).
- Chỉ thêm `--allow-takeover` khi chắc chắn muốn thay thế MX hoặc catch-all của nhà cung cấp email cũ.

### Bước 5: Gắn secrets (không ghi secret thô vào repo)
Tham khảo danh sách đầy đủ trong `apps/worker/.dev.vars.example`:
```bash
cd apps/worker
npx wrangler secret put CLOUDFLARE_API_TOKEN
npx wrangler secret put ENCRYPTION_MASTER_KEY   # openssl rand -base64 32
npx wrangler secret put ALLOWED_EMAILS          # owner@yourdomain.com
npx wrangler secret put VAPID_PRIVATE_KEY       # tuỳ chọn (Web Push)
npx wrangler secret put GOOGLE_CLIENT_ID        # tuỳ chọn (Google OAuth)
npx wrangler secret put GOOGLE_CLIENT_SECRET    # tuỳ chọn (Google OAuth)
npx wrangler secret put DODO_PAYMENTS_API_KEY   # tuỳ chọn (Billing)
npx wrangler secret put DODO_PAYMENTS_WEBHOOK_SECRET
npx wrangler secret put FPT_AI_API_KEY          # tuỳ chọn (AI System 2)
npx wrangler secret put TYPESAFE_API_KEY        # tuỳ chọn (AI System 1)
npx wrangler secret put EMAIL_WEBHOOK_SECRET    # tuỳ chọn (POST /api/webhooks/email-events)
npx wrangler secret put OPS_ALERT_WEBHOOK_URL   # tuỳ chọn (Slack/Discord cảnh báo ngoài băng)
```

### Bước 6: Gắn Email Sending queue subscription & cổng portal (nếu tách host)
```bash
CF_API_TOKEN="$CLOUDFLARE_API_TOKEN" CF_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" \
  ./scripts/ops/queues-subscription.sh <zone-id>

CF_API_TOKEN="$CLOUDFLARE_API_TOKEN" CF_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" \
  ./scripts/ops/portal-route.sh <zone-id> code.yourdomain.com
```

### Bước 7: Kiểm tra sức khoẻ sau khi áp dụng
```bash
pnpm infra:health -- --saas-origin=https://mail.yourdomain.com
pnpm ops:verify
```
Kiểm tra chi tiết chẩn đoán căn chỉnh MX/SPF/DKIM/DMARC/MTA-STS tại `GET /api/domains/<domain-id>/deliverability` và tổng quan vận hành tại `GET /api/ops/status` (chỉ dành cho owner đã xác minh email).
