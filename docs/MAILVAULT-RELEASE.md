# MailVault · Nghiệm thu A–E và phát hành 0039

**19/12/2026 · Nhánh cục bộ `codex/mailvault-audit` · Gốc `505a45c`**

**Đã phát hành nền tảng production, chưa mở bán rộng.** Ngày 19/12/2026, migration `0039` và Worker `3de13ffa-7986-40cb-91dc-311e3e27ae72` đã lên production ở 100%. Không thay DNS, không chạy thanh toán hoặc gửi thư thật. [Đặc tả ban đầu](./MAILVAULT-SPEC.md) định nghĩa các ca ở mục 9. [Phương án ngoài Cloudflare](./PORTABILITY-PLAN.md) vẫn ở bước nghiên cứu.

**Cập nhật sau deploy.** Ngày `2026-12-19T17:33:49Z`, Worker `48c74771-4fba-4920-a85c-dfd6ce7512bc` được deploy production từ nhánh `codex/mailvault-audit`. Không chạy migration, không thay DNS. Smoke test `/api/health` đạt trên `mail.tung.codes`, `mail.tungjp.store` và `mail.omnipos.tech`. `pnpm ops:verify` đạt 9/9.

**Cập nhật redesign mailbox và onboarding.** Ngày `2026-12-19T18:42:23Z`, Worker `c2537ce2-39e9-42fa-867e-0cd489ef7b6b` được deploy production ở cả ba custom domain. Không chạy migration và không thay DNS. Bản này đưa nội dung thư lên trước panel AI/team, gom metadata người gửi trên mobile, đưa tùy chọn HTML/ảnh/zoom vào More sheet, chặn phản hồi AI cũ ghi đè thư mới, rút gọn onboarding và dùng cùng entitlement đã giải quyết cho quota và billing. Build, typecheck, lint, CSS contract, web unit `24/146`, worker `73/736`, full E2E sạch `86/86`, regression AI race `1/1`, smoke `ops:verify 9/9` đạt.

Chưa có staging Cloudflare/BYOC thật, thiết bị iOS/Android thật hoặc Dodo sandbox. Mobile đã kiểm chứng bằng Chromium emulation ở 320/390/412 px. SePay vẫn bị loại theo quyết định trước đó. Chưa gửi thư thật trong đợt phát hành.

**Cập nhật sửa khoảng trắng ảnh.** Ngày `2026-12-19T18:54:10Z`, Worker `3de13ffa-7986-40cb-91dc-311e3e27ae72` được deploy production ở cả ba custom domain. Heuristic chiều cao iframe chỉ tính ảnh có nguồn được CSP cho phép, ảnh bị chặn hoặc thiếu `src` không còn tạo khoảng trống 140px. Vitest web `147/147`, mobile regression Chromium `1/1`, WebKit `1/1`, `pnpm ops:verify` `9/9` đạt.

## Release 2026-12-20 — upstream v7 security and programmable mail

- Source merge commit `8aeb347`, parent upstream `f09df4c`.
- D1 migration `0040_v7_supermail_programmable_collab_e2ee.sql` applied remotely after a verified offline backup. Backup SHA-256 `80eb5a8d474566daebeaff7e98523c31f01232d9fe89c45b14476dc7a9c9fe84`, 71 tables, 3,116 rows.
- Production Worker version `43e5f510-dfbb-4b87-b419-12768a0fc228`, deployed 2026-12-20 15:01 UTC to `mail.tung.codes`, `mail.tungjp.store`, and `mail.omnipos.tech`.
- Validation passed. Typecheck, lint, CSS contract, build, worker `736/736`, web `147/147`, restore verification, `ops:verify 9/9`, and live `/api/health` on all three domains.
- Scope limits. No staging account, BYOC customer account, Dodo sandbox, real payment, real outbound mail, or physical iOS/Android device validation. `origin/brand-redesign` remains excluded from this release.

## A. Đối chiếu môi trường

- Wrangler dùng hồ sơ riêng `mailvault`. Bản trước `c2537ce2-39e9-42fa-867e-0cd489ef7b6b` được lưu để quay lui. Bản production hiện tại là Worker `3de13ffa-7986-40cb-91dc-311e3e27ae72`, 100% traffic, triển khai lúc `2026-12-19T18:54:10Z`. D1 `mail-vault-db` đã ở 0039. [0039](../apps/worker/migrations/0039_commercial_reliability.sql) đã áp dụng.
- Đối chiếu lại lúc 09:04 UTC thấy **4 hóa đơn Dodo PENDING trên 2 workspace**, tăng từ 3 ở lần kiểm tra đầu. Ba hóa đơn không có hạn. Cả hai workspace có ít nhất một hóa đơn thiếu hạn. Một workspace có nhiều hóa đơn chờ. Mỗi hóa đơn có mã tham chiếu. Có 0 dòng trong `byoc_domains`. Kết nối đời cũ có thể chỉ lưu miền chính.
- Có binding DB, R2, Email, hàng đợi nhận và hẹn giờ, Durable Object, Vectorize, Analytics và Assets. Hai hàng đợi nhận và hẹn giờ có đầu ghi và đầu đọc. Hàng đợi sự kiện giao thư có đầu đọc, 3 đăng ký `email.sending` đang bật, mỗi đăng ký theo dõi sáu loại sự kiện. Chưa kiểm tra tỷ lệ giao hay số thư chờ.
- Production có tên khóa mã hóa, API và webhook Dodo. Chưa xác định được hồ sơ sandbox. Chỉ đối chiếu tên binding, không đưa giá trị bí mật hoặc nội dung thư vào báo cáo. Chủ dự án loại SePay khỏi đợt này. Staging vô hiệu hóa SePay, kể cả khi tồn tại binding cũ.
- Chưa có tài khoản và zone staging, workspace BYOC thử, địa chỉ nhận kiểm soát hay người trực và duyệt được chỉ định. Hồ sơ Wrangler `mailvault` chỉ thấy tài khoản production. Chưa mở canary BYOC. Không thay khóa live bằng khóa thử.

### Bằng chứng phát hành 19/12/2026

- Backup D1 offline `6.9 MiB`, SHA-256 `963b885aaf66a206...`, khôi phục cô lập đạt 59 bảng, 2.861 dòng, FTS 1.975 dòng, 5 trigger, toàn vẹn và khóa ngoại đạt. Dữ liệu diễn tập giữ nguyên 1.975 thư và 4 hóa đơn.
- Bản phát hành giữ 43 binding cũ, thêm `DELIVERY_METRICS` cho `mail-delivery-events`. Sáu queue, ba custom domain, cron `*/5 * * * *` và ba đăng ký `email.sending` vẫn đúng cấu hình.
- Smoke live đạt `/api/health` trên ba hostname, D1/R2 `ok`, SPA asset hash khớp bản build, plans trả `FREE/PRO/TEAM/AGENCY`, route cần đăng nhập trả 401, `code.tungjp.store/` trả 404.
- Chưa có bản sao bytes R2 độc lập. Đã lưu cấu hình Worker, deployment cũ/mới, bookmark D1, manifest tham chiếu 3.957 object keys và BIND zone files riêng trong thư mục `.ops` cục bộ, không đưa vào Git.

### Đối soát sau 0039 trước khi mở lại checkout

Tại mốc phát hành, cả hai workspace đều thuộc diện chặn checkout mới. Bản sửa ẩn liên kết và QR khi có nhiều hóa đơn chờ còn hiệu lực hoặc thiếu hạn. Liên kết đã phát hành bên ngoài ứng dụng có thể vẫn dùng được.

1. Người phụ trách thanh toán tra từng mã tham chiếu trong Dodo đúng môi trường. Đối chiếu trạng thái phiên, mã thanh toán, mã thuê bao, tiền tệ, tổng thực thu và ngày kỳ tiếp theo với hóa đơn. Không đưa dữ liệu cá nhân vào báo cáo.
2. Nếu đã trả, đồng bộ đúng hóa đơn và kiểm tra có đúng một lần cấp quyền. Nếu chưa rõ, giữ trạng thái chờ. Chỉ đóng hóa đơn khi nhà cung cấp xác nhận đã hết hạn, thất bại hoặc hủy. Thiếu ngày hết hạn không đủ căn cứ để tự hủy.
3. Kiểm tra lại tổng số hóa đơn chờ theo workspace sau đối soát. Khi còn nhiều phiên có thể thu tiền, chưa mở checkout. Không thay mã sản phẩm hoặc khóa live để chạy thử.

## B–E. Bằng chứng và điều kiện còn thiếu

| Ca | Đã kiểm tra với dữ liệu thử | Trước nghiệm thu vận hành |
| --- | --- | --- |
| B1 | Dodo nhận đổi PRO sang TEAM, giữ PRO khi chờ, API trả lại trạng thái chờ sau tải lại, webhook lặp không cấp thêm. Mỗi workspace chỉ được mở một hóa đơn còn hạn qua luồng mua mới | Đối chiếu báo giá bù giữa kỳ, đổi gói cần xác nhận thẻ, thông báo đến sai thứ tự và sự cố mất liên kết với Dodo sandbox |
| B2 | Loại SePay theo yêu cầu. Kiểm thử hồi quy cũ dùng dữ liệu giả. Staging báo cổng tắt, từ chối webhook và ẩn mã thanh toán | Không tạo tài khoản thử, không chuyển tiền và không tính là nghiệm thu SePay |
| B3 | Xử lý lại sau ghi dở, Dodo mất webhook, so khớp thuê bao khi giỏ hàng trống, kiểm tra thuế và một giảm giá phần trăm. Ví dụ 900 − 90 + 81 = 891 cent. Hoàn 200 giữ gói, hoàn trùng bỏ qua, vượt số đã trả chuyển REVIEW. Hoàn đủ kỳ hiện tại thu hồi gói, hoàn kỳ cũ giữ kỳ mới | Dodo sandbox cần đối soát nhiều kỳ, phí đổi gói, thuế, làm tròn, hoàn tiền và mất sự kiện. Khoản trả thiếu, giảm giá cố định hoặc nhiều mã, bằng chứng mâu thuẫn cần REVIEW. Chưa có đối soát toàn sổ nhà cung cấp |
| Q1–Q3 | Cả bốn gói đã thử 50 yêu cầu cho lượt gửi cuối và 50 yêu cầu cho lượt AI cuối. Mỗi lần chỉ 1 được cấp, 49 nhận 402. Hoàn đúng ngày qua 00:00 UTC giả lập. Thử 50 miền gói FREE và 50 lời mời gói PRO tranh chỗ cuối, hạ gói trước khi nhận lời, bí danh tạm dừng, quét hết hạn và ân hạn 72 giờ. Hạn mức đã mua 301 vẫn giữ sau khi công bố 302 | Mở rộng thử tải miền, thành viên và bí danh cho từng gói. Kiểm tra hạ gói khi đang ghi D1 khách, gia hạn đồng thời quét. Hai tài khoản Cloudflare không dùng chung một giao dịch |
| D1–D2 | Dừng khi không đọc được MX, có định tuyến khác chưa đồng ý hoặc không lưu được bản sao trước khi sửa. Thử lại khi thiết lập dở. Chặn miền chưa sẵn sàng. Với `verified_only`, tra To, Cc, Bcc qua [API Cloudflare](https://developers.cloudflare.com/api/resources/email_routing/subresources/addresses/methods/list/) trước chuyển thư | Miền phụ độc lập, thử DNS chậm và phục hồi bản ghi. Xác nhận cả Workers Free và Paid. `unknown` chưa chứng minh gửi được ra ngoài. Việc kiểm tra trước mua chưa tự động bao phủ mọi tài khoản |
| S1–S2 | Mã gửi xuyên hai Worker, mất phản hồi không tự gửi lần hai. Mô phỏng tạo consumer và đăng ký sáu sự kiện trên tài khoản khách, tái sử dụng đúng cấu hình. Thử tra biên nhận, giao, trả lại vĩnh viễn, khiếu nại, lặp và trễ, ẩn Bcc và chặn đích bị từ chối | Chưa triển khai Worker khách hoặc đăng ký thật. Cần kiểm tra quyền API, TLS, nhận và gửi thật tới đích kiểm soát, sự kiện từng đích và quay lui. Mất cả biên nhận lẫn bản Sent cần xử lý thủ công |
| A1 | Thu hồi quyền workspace không rơi sang workspace khác. Thành viên thường không nhận thông tin ngân hàng, đường dẫn trả tiền, hóa đơn. Khởi tạo lại giao diện theo người dùng và workspace | Kiểm tra đồng thời nhiều tab, tải tệp dở, thông báo, phiên hết hạn và xóa dữ liệu trên thiết bị dùng chung |
| U1 | Kiểm tra đọc, chọn, soạn, khôi phục nháp và trả lời, đổi miền, điều hướng và đối soát ở 320 px. Trên Chromium mô phỏng, khôi phục nháp HTML của hộp thư chủ có tham chiếu tệp đã tải lên sau khi ngoại tuyến, xoay và tải lại. Tăng cỡ chữ gốc CSS lên 200%. Xóa tiền tố nháp khi đăng xuất | Cần iOS Safari và Android Chrome thật, bàn phím mềm, chữ hệ thống 200%, VoiceOver và TalkBack. Nháp cục bộ tách theo workspace và người dùng, phụ thuộc dung lượng trình duyệt. BYOC chưa hỗ trợ tệp trong trình soạn. Tệp đang tải dở hoặc hết hạn cần chọn lại |
| R1 | Phục hồi một thư chưa ghi xong cùng 3 đối tượng vào D1/R2 trống. Khớp kích thước và ETag. Phát lại 2 lần, còn 1 thư, 1 dòng tìm kiếm, tệp khớp, không phát tác vụ gửi | Phục hồi bản sao đầy đủ và cấu hình ở môi trường cách ly, đo thời gian và lượng dữ liệu mất. Mục tiêu 4 giờ và 15 phút chưa được chứng minh |

**Kiểm thử liên quan** · [Thanh toán và phân quyền](../apps/worker/test/integration/v5-security-billing.test.ts) · [Phiên bản gói](../apps/worker/test/integration/phase5-commercial-scale.test.ts) · [Hạn mức](../apps/worker/test/integration/v6-phase2-backend.test.ts) · [DNS](../apps/worker/test/integration/v6-phase3-automation.test.ts) · [Lệnh gửi](../apps/worker/test/integration/v5-byoc-mailbox.test.ts) · [Sự kiện giao](../apps/worker/test/unit/v6-sovereign-v3.test.ts) · [Khôi phục](../apps/worker/test/integration/ingest-durability.test.ts) · [Giao diện](../apps/web/e2e/v6-overhaul.spec.ts) · [Ảnh so sánh](./mailvault-mobile-comparison.png)

## Cách vận hành sau 0039

**Hạn mức mặc định** trong [danh mục](../packages/shared/src/constants.ts) trước khi công bố phiên bản riêng.

| Gói | Thành viên | Miền | Bí danh | Gửi mỗi ngày | AI mỗi ngày |
| --- | ---: | ---: | ---: | ---: | ---: |
| FREE | 1 | 1 | 5 | 50 | 10 |
| PRO | 3 | 5 | 50 | 300 | 100 |
| TEAM | 15 | 25 | 250 | 1.000 | 500 |
| AGENCY | 100 | 250 | 2.000 | 3.000 | 2.000 |

Trong Console, người vận hành chọn PRO, TEAM hoặc AGENCY, sửa năm giới hạn, xem trước thay đổi, ghi lý do và công bố. Nếu có người vừa sửa, API trả 409 và cần tải lại lịch sử. Thay đổi chỉ áp dụng cho lần mua mới theo phiên bản đã gắn vào hóa đơn hoặc yêu cầu đổi gói. Gói cũ không có phiên bản vẫn theo danh mục gốc. Giá và các tính năng dạng bật/tắt giữ nguyên. Muốn hoàn tác, công bố phiên bản kế tiếp với giới hạn trước đó. Không sửa bản đã bán.

**Gửi thư.** MailVault tính một lượt cho mỗi lệnh gửi được chấp nhận, tối đa 50 người nhận. [Cloudflare](https://developers.cloudflare.com/email-service/platform/limits/) áp dụng hạn mức tài khoản riêng theo người nhận, miễn đích xác minh. Không lấy số thấp hơn giữa hai đại lượng khác đơn vị. Kiểm tra trước của `verified_only` dừng sau 1.000 địa chỉ hoặc 10 giây. Thiếu quyền đọc danh sách trả 424. Giới hạn ứng dụng không kiểm soát hành động độc lập trong tài khoản do khách sở hữu.

**Khi có sự cố.** Tra cứu bằng mã thao tác trong workspace. Tránh ghi địa chỉ, khóa và nội dung thư vào phiếu xử lý. Chỉ trên DB đúng môi trường, gắn giá trị tham số qua D1. Ví dụ dừng nhận lệnh gửi mới của một workspace với `?1` là mã workspace và `?2` là 1. Khôi phục bằng 0 sau đối soát.

```sql
INSERT INTO workspace_controls(workspace_id, pause_send, updated_at)
VALUES (?1, ?2, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
ON CONFLICT(workspace_id) DO UPDATE SET
  pause_send=excluded.pause_send, updated_at=excluded.updated_at;
```

Các cờ khác gồm `pause_checkout`, `pause_dns`, `pause_ai`. Chỉ ảnh hưởng các luồng áp dụng cờ ở máy chủ quản lý. Không hủy được lệnh đã bàn giao cho nhà cung cấp. Dừng checkout vẫn cần tiếp nhận webhook.

```sql
SELECT provider,state,count(*) AS n,min(received_at) AS oldest
FROM billing_inbox WHERE state<>'DONE' GROUP BY provider,state;
SELECT state,count(*) AS n,min(updated_at) AS oldest
FROM byoc_sends WHERE workspace_id=?1 AND state IN ('UNKNOWN','DISPATCHING')
GROUP BY state;
SELECT id,provider,status,created_at,expires_at
FROM billing_invoices WHERE workspace_id=?1 AND status='PENDING';
```

- Cron 5 phút xử lý tối đa 10 sự kiện đến hạn mỗi lượt. Lỗi lặp sau 8 lần chạy lại chuyển REVIEW. DONE xóa nội dung sự kiện đã mã hóa, lưu dấu chống trùng trong 30 ngày. Phải giữ khóa mã hóa phù hợp đến khi xử lý xong sự kiện tồn.
- Console, Thanh toán, Đối soát thanh toán chỉ dành cho người vận hành. Cả hai thao tác cần mã phiếu. Kiểm tra lại đưa sự kiện về PENDING. Đóng xóa nội dung sự kiện sau xác nhận, ghi `billing_review_log`, giữ nguyên hóa đơn và gói. Quyết định đồng thời trên phiên bản cũ nhận 409. Không có thao tác gán PAID. Xem [quy trình đối soát](./OPS-RUNBOOK.md#8-phân-công-và-đối-soát-sau-0039).
- Mỗi lần quét kiểm tra tối đa 5 checkout Dodo chờ trên 5 phút, còn hạn, có mã phiên và không có hóa đơn chờ xung đột. Kiểm tra tối đa 10 lệnh BYOC UNKNOWN hoặc DISPATCHING quá 5 phút. Chỉ tra biên nhận `send:<operation_id>` ở D1 khách. Không tự gửi lại. Nếu thiếu bằng chứng, kiểm tra Sent và nhà cung cấp. Không tạo khóa mới để thử lại.
- Cron ghi `reconciliation_required` và tách riêng cảnh báo `billing-review`, `send-unknown`, `queue-backlog`. Giới hạn từng loại một lần trong 24 giờ sau khi chuyển thành công. Đã thử qua webhook mô phỏng. Chưa đo thời gian cảnh báo thật. [Hướng dẫn vận hành](./OPS-RUNBOOK.md) ghi ngưỡng và vai trò xử lý.

## Dựng staging

[Script staging](../scripts/ops/staging.mjs) chạy không tham số sẽ tạo thư mục tạm và diễn tập cục bộ. `--render` chỉ tạo tệp cấu hình và sao chép migration. Không có thao tác Cloudflare từ xa trong hai chế độ.

1. Chọn tài khoản Cloudflare thử riêng, một zone độc lập và phiên Wrangler tương ứng. Tạo D1 `mail-vault-staging-db` và R2 riêng `mail-vault-staging-storage`. Tạo các queue `staging-mail-ingest`, `staging-mail-send-scheduler`, `staging-mail-delivery-events` và ba queue cùng tên có hậu tố `-dlq`. Durable Object MailboxHub có namespace theo Worker thử.
2. Trong Dodo Test Mode tạo ba sản phẩm tháng khớp giá. Đặt `STAGING_ACCOUNT_ID`, `STAGING_ZONE`, `STAGING_D1_ID`, `STAGING_DODO_PRODUCT_PRO`, `STAGING_DODO_PRODUCT_TEAM`, `STAGING_DODO_PRODUCT_AGENCY` rồi chạy `node scripts/ops/staging.mjs --render`. Xác nhận ID tài khoản, D1, tuyến `mail.<zone>`, tên queue và môi trường Dodo trong tệp in ra. Dùng tệp đó cho mọi thao tác Wrangler của staging. Tệp mặc định trong repo trỏ production.
3. Nạp bí mật mới qua kho bí mật staging, gồm `ENCRYPTION_MASTER_KEY`, `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_SECRET`. Cấu hình truy cập, người vận hành, cảnh báo và xác thực riêng. Webhook thử dùng `https://mail.<zone>/api/billing/webhooks/dodo`. Bản dựng mặc định không gắn EMAIL. Chỉ gắn khi có miền và địa chỉ kiểm soát, sau diễn tập khôi phục. Không lấy khóa hay bản ghi khách thật làm dữ liệu mẫu.
4. Nạp 0038 bằng bộ migration đến 0038 trước, tạo dữ liệu giả, sao lưu rồi mới thêm 0039. Tệp do `--render` tạo chứa cả 0039. Không chạy toàn bộ trên DB trống nếu cần đo nâng cấp từ 0038. Kiểm tra ledger, trigger, ràng buộc và khôi phục sang kho mới. Không dùng `pnpm db:migrate:remote` cho staging.

## Trình tự thử và quay lui

1. Tạo môi trường cô lập với D1, R2, hàng đợi và khóa riêng, miền thử chưa phục vụ khách. Dùng Dodo test, mã sản phẩm test và webhook riêng. Vô hiệu hóa gửi thật khi diễn tập phục hồi. Chỉ dùng địa chỉ kiểm soát cho ca giao thư.
2. Đối chiếu hóa đơn, quyền, số hàng và khóa ngoại ở 0038. Lưu bản xuất D1, mốc Time Travel, danh sách đối tượng R2 có kích thước và checksum, cấu hình DNS và Worker. Xác nhận khôi phục được trước khi thay đổi. Áp dụng 0039 ở staging, kiểm tra các cột mới, trigger và toàn vẹn.
3. Phát hành máy chủ thử nghiệm, rồi Worker khách `3.1.1-sovereign` trên tài khoản thử. Xác nhận schema khách v4, bí danh ACTIVE, miền gửi, đích xác minh. Trong Console chọn miền, dùng **Kết nối hàng đợi giao thư**. Đường dẫn `POST /api/saas/cloudflare/domains/:zoneId/events` đòi quyền quản trị, kiểm tra tài khoản, zone, miền gửi, Worker, consumer và sự kiện. Kiểm tra lại đích queue, sáu loại sự kiện và cấu hình MX, SPF, DKIM, DMARC, catch-all. Không chuyển dịch vụ hiện có khi chưa được phép.
4. Chạy lại ma trận mục 9 của đặc tả trên staging và thiết bị thật trong phạm vi đã duyệt. Lưu mã giao dịch giả, mốc UTC, kết quả quan sát, p95, tỷ lệ giao và người duyệt. [CI](../.github/workflows/ci.yml) chỉ áp migration và deploy production khi chạy thủ công từ `main` với `deploy_production=true` sau khi verify đạt. GitHub đã đặt một người duyệt môi trường production. Cần áp dụng thay đổi CI trên nhánh chính trước lần phát hành tiếp theo.
5. Nếu sai tiền, cấp nhầm quyền, mất thư, gửi trùng hoặc lộ chéo workspace, dừng ngay tác vụ bị ảnh hưởng. Giữ sổ mới và biên nhận, dừng nâng các Worker khách. Chỉ quay mã về bản đã thử tương thích schema và sổ sự kiện. Mã trước 0039 không xử lý đầy đủ sổ mới. Không hạ schema hay khôi phục đè DB đang nhận giao dịch. Khôi phục DNS riêng từ bản sao, kiểm chứng chiều nhận trước khi mở lại.

## Phát hành canary

Đã thử với một node nội bộ và 20 node BYOC giả lập, lần lượt thêm 1, 1, 4, 15 node. Mô phỏng mốc thời gian để xác minh khóa 24 giờ, chặn nhảy đợt, chặn khi có node lỗi, quay lui cả 21 node ngay cả khi R2 mất gói ứng viên. Chưa quan sát thực tế. Chỉ sau khi hoàn thành 100% và theo dõi thêm 24 giờ, người vận hành xác nhận lại 100% để đặt bản mặc định. Quay lui dùng `stage=-1`. Đây là phân nhóm Worker khách, không phân luồng phần trăm cho Worker nền tảng. Xem [runbook](./OPS-RUNBOOK.md).

## Kết quả kiểm thử cục bộ

| Hạng mục | Kết quả ngày 19/12 |
| --- | --- |
| Web | 147/147 ca Vitest trong 24 tệp. Playwright 86/86, thêm mobile regression Chromium và WebKit 1/1 mỗi engine. Ca đổi miền kiểm tra cả sự biến mất của thư miền trước. Ca thu gọn đợi đúng chiều rộng 68 px sau hiệu ứng |
| Worker | 736/736 ca Vitest trong 73 tệp |
| D1 | 39 migration trên SQLite trống tạo 70 bảng thường, 1 bảng ảo FTS5 và 6 trigger, không tính sổ migration và bảng nội bộ. Kiểm tra toàn vẹn và khóa ngoại đạt. Khôi phục dữ liệu mẫu 0038 gồm 3 bí danh và một tệp R2 khớp từng byte trong 11,567 giây |
| Biên dịch | TypeScript, ESLint, quy ước CSS, build web, đóng gói Worker dry-run và kiểm tra khoảng trắng đạt. Quét phụ thuộc production không báo lỗi đã biết. Các bước này không chứng minh không còn lỗi bảo mật |

## Tái hiện cục bộ

Dùng bản sao sạch, Node 25.9, pnpm 10.33.2, Chrome và Miniflare. CI dùng Node 24. Playwright tạo dữ liệu mẫu ở D1/R2 cục bộ trên cổng 8787. Chạy lần lượt để tránh tranh tài nguyên.

```sh
pnpm build:sovereign
node scripts/ops/staging.mjs
pnpm typecheck && apps/worker/node_modules/.bin/tsc -p apps/sovereign-worker --noEmit
pnpm lint && pnpm check:css && git diff --check
pnpm audit --prod --audit-level high
pnpm --filter @mailvault/worker exec vitest run --testTimeout=60000 --hookTimeout=90000
pnpm build:web && pnpm --filter @mailvault/web test
WRANGLER_SEND_METRICS=false pnpm --filter @mailvault/worker build
(cd apps/web && PLAYWRIGHT_CHANNEL=chrome pnpm exec playwright test --timeout=75000)
```
