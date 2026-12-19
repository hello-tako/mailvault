# MailVault · Kế hoạch nâng cấp toàn diện sau production

## 1. Phạm vi và mục tiêu

Kế hoạch này tiếp nối bản production ngày 19/12/2026.

- Mailbox nhanh, gọn, ổn định trên điện thoại và máy tính.
- Luồng đăng ký, mua gói, cấu hình domain và gửi thư có trạng thái rõ ràng.
- Hạ tầng chịu được tăng trưởng mà không mất thư, gửi trùng hoặc cấp sai quyền.
- Có staging độc lập, backup phục hồi được, quan sát vận hành và rollback có kiểm chứng.
- Chuẩn bị lớp triển khai ngoài Cloudflare cho khách BYOC.

Không mở rộng bán hàng hoặc nâng Worker khách khi các cổng P0 chưa đạt.

## 2. Trạng thái production hiện tại

| Hạng mục | Trạng thái |
| --- | --- |
| Worker nền tảng | 3352113f-7328-4cff-8252-d404a8024414, 100% traffic |
| D1 | Migration 0039, 0 lỗi khóa ngoại |
| Mailbox data | 1.975 thư, 4 invoice Dodo PENDING |
| Queue | 3 queue chính, 3 DLQ, consumer hoạt động |
| Domain | 3 custom domain hoạt động |
| BYOC customer | 0 node production |
| Staging thật | Chưa có |
| Backup D1 | Có dump và restore verify |
| Backup R2 bytes | Chưa có |
| Thiết bị thật | Chưa nghiệm thu iOS Safari và Android Chrome |
| On-call | Chưa chỉ định |
| Git release | Tag cục bộ `mailvault-v6.1.0-production` tại `8e41414`, đã tái tạo bản build sạch |

## 3. Nguyên tắc triển khai

1. Mọi thay đổi production đi qua commit, tag, artifact checksum và release note.
2. Schema đi trước code phụ thuộc schema. Migration chỉ additive trong cùng đợt.
3. Dữ liệu khách không dùng làm dữ liệu thử.
4. Không tự đóng invoice, gán PAID, gửi lại lệnh UNKNOWN hoặc chuyển BYOC fleet khi thiếu bằng chứng.
5. Mỗi đợt có rollback code, dữ liệu, cấu hình và người chịu trách nhiệm.
6. User data luôn no-store. Chỉ cache static asset có hash.
7. Mỗi tối ưu hiệu năng phải có số đo trước, sau và tải thử tái hiện được.

## 4. Cổng P0 trước khi nâng cấp lớn

### Kết quả ngày 19/12/2026

Phạm vi đã duyệt hiện tại gồm sửa mã cục bộ và kiểm tra dịch vụ bên ngoài chỉ đọc. Chưa đẩy nhánh, tag hoặc phiên bản nâng cấp lên production. SePay nằm ngoài phạm vi.

| Hạng mục | Kết quả đã kiểm chứng | Còn thiếu trước phát hành |
| --- | --- | --- |
| Phát hành | Dựng từ `git archive` của commit `8e41414babd9eebd62333a2f48228374204a3445`. Worker, Sovereign, migration, cấu hình và 48 tệp web khớp bản phát hành. Dùng `git show mailvault-v6.1.0-production` để xem SHA-256 | Bảo vệ `main`, kiểm tra CI từ xa và diễn tập rollback tương thích sổ giao dịch 0039 |
| Đối soát | 4 hóa đơn Dodo `PENDING` trên 2 workspace, 3 thiếu hạn, 0 sự kiện `REVIEW`. Bản cục bộ bổ sung thống kê riêng cho người vận hành. Không tự đổi trạng thái | Chứng từ cho từng phiên, đối soát quyền và kiểm thử sandbox |
| Khôi phục | `node scripts/ops/staging.mjs` áp 0039 trên dữ liệu giả, đủ 6 trigger và 0 lỗi khóa ngoại. Khôi phục bản 0038 riêng trong 3,285 giây, giữ 3 bí danh và tệp R2 mẫu | Tài khoản, zone, quyền đọc R2, kho độc lập đã mã hóa và phép đo RPO/RTO thật |
| Sao lưu | D1 trước 0039 khôi phục ngoại tuyến được 59 bảng, 2.861 dòng, 5 trigger, 1.975 mục FTS và không có lỗi khóa ngoại. Thử riêng trên 1.000 thư giả, đối chiếu đủ 2.000 tệp MIME và JSON, tổng 3.201.000 byte | R2 thật trả 403. Chưa sao lưu nội dung thật hoặc xác nhận hai nguồn cùng mốc |
| Tìm kiếm | Nếu R2 chưa có dữ liệu, lượt lập chỉ mục tiếp theo xử lý được các thư sau và quay lại thư thiếu. Đã thử với một thư thiếu ở đầu lô | Đối chiếu đủ đối tượng với D1 tại cùng mốc khôi phục |
| Hộp thư | Lượt gọi bộ đếm giảm từ 11 còn 1 trong ca đứng yên có khoảng chờ 500 ms. Nhận thư mới vẫn cập nhật. Tìm kiếm đợi 250 ms, chờ bộ gõ hoàn tất và hủy truy vấn cũ | Kiểm tra thiết bị thật, chữ hệ thống 200%, VoiceOver, TalkBack và mạng 4G |
| Vận hành | Bộ đo HTTP ghi mẫu đường dẫn thay cho mã thư trong `blob4`. [Hướng dẫn](./OPS-RUNBOOK.md) | Dữ liệu 7 ngày sau phát hành, kênh báo động và người chịu trách nhiệm |
| Kiểm thử cục bộ | Worker đạt 726/726 trong 72 tệp, web đạt 141/141. Chrome đạt 75/75 gồm 44 ca máy tính và 31 ca điện thoại mô phỏng. TypeScript, ESLint, kiểm tra CSS và bản dựng web đạt | Thiết bị thật và thử toàn trình với tài khoản độc lập |
| Giao diện | Nút Viết thư cạnh Lọc, ẩn thông tin miền trùng và phân trang thừa. Đã kiểm tra thanh công cụ ở 320, 375, 390 và 412 px. Mở thư BYOC giữ trang bí danh đã tải, thư bị đánh dấu giả mạo không hiện mã gợi ý | Cần xác nhận bàn phím và cỡ chữ trên hệ điều hành thật |
| Bản dựng thử | Worker dry-run 969,42 KiB gzip. Hai tệp JavaScript chính của web gồm index và React tổng 103,89 kB gzip theo Vite | Chưa đo thời gian khởi động Worker hoặc tổng lượng tải lần đầu trên 4G |

**Đo truy vấn D1 cục bộ.** Miniflare, 2.000 thư giả cùng thời điểm, 500 hội thoại, lấy 20 hội thoại đầu. Mỗi lượt chạy khởi động 2 lần rồi đo 20 lần. Thứ tự là cũ, mới, mới, cũ. Thời gian gồm đếm, tải danh sách và lấy nhãn. Không bao gồm trình duyệt hoặc độ trễ mạng.

| Lượt | p50 cũ | p50 mới | p95 cũ | p95 mới |
| --- | ---: | ---: | ---: | ---: |
| 1 | 46,56 ms | 24,93 ms | 55,72 ms | 31,79 ms |
| 2 | 52,93 ms | 24,27 ms | 61,95 ms | 31,45 ms |

```bash
pnpm --filter @mailvault/worker exec vitest run test/integration/ops-security-perf.test.ts -t "measures threaded inbox"
```

Trong lượt kiểm thử toàn bộ Worker, p95 của cùng ca là 61,73 ms. Kết quả phụ thuộc tải máy. Chỉ so các lượt đo riêng bên trên với nhau. Hai ca Miniflare từng báo `ECONNRESET`, sau đó đạt khi chạy lại nhóm 33 ca và chạy toàn bộ 726 ca.

Giới hạn còn lại gồm phân trang theo vị trí cho kết quả có xếp hạng và hội thoại, chưa đo p95 thực tế hoặc tải gấp 10 lần. Xem [bằng chứng theo ca](./MAILVAULT-RELEASE.md) và [các phương án ngoài Cloudflare](./PORTABILITY-PLAN.md).

### P0.1 Chốt source và phát hành

- [x] Tái tạo bản production từ commit và tag cục bộ `mailvault-v6.1.0-production`.
- [x] Đối chiếu mã băm Worker, cấu hình, migration và SPA. Lưu bản xuất DNS riêng.
- [ ] Bật bảo vệ nhánh, duyệt bắt buộc và chặn tự duyệt trên môi trường production.
- [ ] Chạy CI từ xa và xác minh quy trình quay lui trên staging.

Tiêu chí đạt là tái tạo đúng artifact từ commit sạch và rollback về tag trước bằng một lệnh đã kiểm chứng.

### P0.2 Đối soát thương mại

- Tra 4 invoice Dodo PENDING theo provider reference.
- Đối chiếu session, subscription, currency, amount, tax, discount, refund và period end.
- Giữ nguyên PENDING khi chưa có bằng chứng.
- Chỉ đóng invoice khi Dodo xác nhận expired, failed hoặc cancelled.
- Lưu chứng từ đối soát vào phiếu hạn chế truy cập. Chỉ thao tác thử lại hoặc đóng webhook REVIEW mới tạo dòng trong `billing_review_log`.

Tiêu chí đạt là mỗi invoice có một kết luận, một chứng từ tham chiếu và quyền workspace khớp kết luận.

### P0.3 Staging độc lập

- Tạo account và zone riêng.
- Tạo D1, R2, 6 queue, Durable Object và secrets riêng.
- Tạo Dodo Test Mode với 3 product test.
- Tạo workspace BYOC thử và địa chỉ nhận kiểm soát.
- Tắt gửi thật ngoài địa chỉ kiểm soát.

Tiêu chí đạt là migration 0038 → 0039, backup, restore, billing webhook, queue retry và UI flow chạy hoàn toàn trên staging.

### P0.4 Backup và phục hồi

- Giữ D1 offline dump và Time Travel.
- Sao lưu bytes R2 sang bucket độc lập hoặc storage S3 tương thích.
- Manifest gồm key, size, ETag, SHA-256, content type và timestamp.
- Mã hóa backup, retention 30/90/365 ngày theo loại dữ liệu.
- Test restore D1 và R2 trong môi trường khóa gửi.

Mục tiêu phục hồi là RPO tối đa 15 phút và RTO tối đa 4 giờ. Chỉ công bố đạt khi đo được bằng đồng hồ.

### P0.5 Vận hành

- Chỉ định primary on-call, backup on-call, billing owner và release approver.
- Kết nối cảnh báo ngoài băng cho billing-review, send-unknown, queue-backlog.
- Đặt dashboard p50, p95, p99, lỗi 4xx/5xx, queue age, DLQ, delivery, bounce và complaint.
- Chạy diễn tập sự cố một lần trước canary.

## 5. Phase 1 · Hiệu năng nền tảng

### 5.1 Baseline bắt buộc

Đo production read-only trong 7 ngày và staging dưới tải cố định.

| Nhóm | Mục tiêu |
| --- | --- |
| API messages | p95 dưới 300 ms, p99 dưới 800 ms |
| Message detail | p95 dưới 250 ms |
| Health | p95 dưới 150 ms |
| Inbox first paint | dưới 1,5 s trên 4G |
| SPA JS initial | dưới 250 KB gzip |
| Worker startup | dưới 300 ms |
| Queue age | p95 dưới 60 s, DLQ bằng 0 |
| Send acceptance | p95 dưới 500 ms, không gửi trùng |

Mỗi số đo lưu route, payload size, region, status code, timestamp và artifact version. Không lưu địa chỉ hoặc nội dung thư.

### 5.2 Worker và D1

- Chạy EXPLAIN QUERY PLAN cho inbox, thread, search, billing review và quota.
- Thêm index chỉ khi có trace chứng minh. Xóa index không dùng sau 14 ngày quan sát.
- Chuyển mọi list API sang cursor ổn định. Cấm OFFSET trên bảng thư lớn.
- Giới hạn cột trả về. Không SELECT * ở route đọc.
- Gom truy vấn độc lập bằng Promise.all, giữ transaction cho phần cần atomicity.
- Đo thời gian D1, R2, Queue và external provider riêng trong trace.
- Tách query billing và ops khỏi đường đọc mailbox.

### 5.3 Queue và R2

- Tuning batch size theo p95 và queue age trên staging.
- Retry theo loại lỗi. Lỗi dữ liệu chuyển DLQ sớm, lỗi tạm thời retry có backoff.
- Giữ job body tối thiểu, không đưa message content vào queue.
- Dùng multipart upload cho file lớn, checksum trước khi claim.
- Dùng cache immutable cho asset hash. Không cache API user-specific.
- Thêm cảnh báo R2 growth, orphan object và staged attachment hết hạn.

### 5.4 Web performance

- Lazy-load Console, Pricing, BYOC và AI card.
- Tách icon và rich editor khỏi initial chunk.
- Dùng system font hoặc preload đúng một font.
- Giảm CSS unused sau khi đo coverage.
- Virtualize inbox khi trên 200 dòng.
- Giữ skeleton theo layout thật để tránh layout shift.

### 5.5 Cổng nghiệm thu

- Load test 10x traffic baseline trong staging.
- So sánh p95 trước và sau.
- Error rate không tăng quá 0,5 điểm phần trăm.
- CPU hoặc D1 read/write không tăng quá 30% cho cùng traffic.
- Full Worker test và Playwright đạt trước canary.

## 6. Phase 2 · Mailbox UI và UX

### 6.1 IA mới

Mailbox có 4 vùng cố định:

1. Header gọn gồm menu, tìm kiếm và tài khoản.
2. Rail desktop gồm Inbox, Starred, Sent, Drafts, Archive, Trash.
3. List thư gồm filter, bulk action và trạng thái tải.
4. Reading pane hoặc trang đọc riêng.

Mobile chỉ dùng một cột. Chuyển list và detail bằng navigation state. Composer mở thành màn hình riêng, có nút Gửi cố định phía trên bàn phím.

### 6.2 Quy tắc giao diện

- Touch target tối thiểu 44 × 44 px.
- Không chồng lấn ở 320, 375, 390 và 412 px.
- Không có horizontal scroll toàn trang.
- Text scale 200% vẫn dùng được.
- Focus ring rõ, thứ tự focus hợp lý.
- VoiceOver và TalkBack đọc đúng tên nút, trạng thái và lỗi.
- Màu đạt WCAG AA.
- Empty, loading, offline, retry và permission state có thiết kế riêng.

### 6.3 Inbox

- Một hàng thư chỉ hiển thị sender, subject, preview, time, unread và attachment marker.
- Bỏ card phụ lặp thông tin.
- Filter nâng cao mở trong bottom sheet trên mobile.
- Bulk action thành toolbar một dòng.
- Search debounce 250 ms, hủy request cũ bằng AbortController.
- Giữ scroll position khi quay lại list.
- Optimistic action chỉ dùng cho star, read và archive. Xóa cần trạng thái pending rõ.

### 6.4 Composer

- To, Cc, Bcc dùng token input có validation tại chỗ.
- Hiển thị domain gửi hiện tại ngay vùng tiêu đề.
- Cảnh báo quota trước khi submit.
- Upload có progress, retry, cancel và trạng thái file hết hạn.
- Draft autosave theo workspace và user.
- Chặn rời trang khi còn upload hoặc draft chưa lưu.
- Không gửi lại khi timeout. Hiển thị operation ID để tra cứu.

### 6.5 Luồng mua gói tới gửi thư

Dùng stepper 5 bước:

1. Chọn gói.
2. Checkout và trạng thái thanh toán.
3. Thêm domain.
4. Kiểm tra DNS và Email Routing.
5. Tạo alias, gửi test và xem delivery.

Mỗi bước có điều kiện vào, điều kiện hoàn tất, lỗi có thể sửa và link runbook. Sự kiện thanh toán REVIEW, DNS conflict, quota lock và send UNKNOWN phải có màn hình riêng.

### 6.6 Cổng nghiệm thu

- Playwright desktop và mobile không fail.
- iOS Safari thật và Android Chrome thật đạt U1.
- Không có overlap ở screenshot diff.
- Lighthouse mobile performance từ 90 ở landing và từ 80 ở mailbox với dữ liệu mẫu.
- Không có lỗi WCAG nghiêm trọng.

## 7. Phase 3 · Hạ tầng production và observability

### 7.1 Deployment

- Tạo release artifact bất biến.
- Deploy version trước, chuyển traffic sau.
- Canary nền tảng 5% → 25% → 100%, mỗi đợt tối thiểu 24 giờ.
- Migration backward-compatible trước khi chuyển code.
- Rollback code không hạ schema.
- Tự động chặn deploy khi smoke, migration ledger, binding hoặc checksum lệch.

### 7.2 Dữ liệu và backup

- D1 backup hằng ngày trong 7 ngày đầu, sau đó điều chỉnh theo RPO.
- R2 replication sang bucket khác account hoặc nhà cung cấp khác.
- Restore drill hàng tháng.
- Kiểm kê orphan và staged files hằng ngày.
- Secrets rotation theo lịch 90 ngày hoặc sau sự cố.

### 7.3 Quan sát

- Trace ID xuyên HTTP, D1, R2, queue và provider.
- Redacted structured logs, không log address, subject, body hoặc token.
- Dashboard theo tenant, không gộp dữ liệu nhạy cảm.
- Alert theo triệu chứng, không alert theo log string đơn lẻ.
- SLO và error budget công bố trong runbook.

### 7.4 Bảo mật

- Threat model lại sau thay đổi billing, BYOC hoặc upload.
- Kiểm tra CSRF, session rotation, passkey, rate limit và tenant isolation.
- Quét dependency, secret và artifact trước release.
- Kiểm thử HTML sanitize, attachment filename, SSRF và webhook replay.
- Audit log cho quyền, billing, domain mutation, send và operator action.

## 8. Phase 4 · BYOC và hạ tầng ngoài Cloudflare

### 8.1 Lớp trừu tượng

Tách các port nội bộ:

- MailStore cho D1 hoặc PostgreSQL.
- BlobStore cho R2 hoặc S3.
- JobQueue cho Cloudflare Queue, SQS hoặc RabbitMQ.
- RealtimeBus cho Durable Object hoặc WebSocket gateway.
- MailIngress cho Cloudflare Email Routing hoặc SMTP/LMTP gateway.
- MailSend cho Cloudflare Email Sending hoặc provider SMTP/API.

Business rule, billing, quota, idempotency và audit không phụ thuộc trực tiếp vào API Cloudflare.

### 8.2 Target triển khai

| Target | Mục đích | Thành phần |
| --- | --- | --- |
| Cloudflare native | Mặc định | Workers, D1, R2, Queues, DO |
| Managed AWS | Khách enterprise | ECS/Fargate, PostgreSQL, S3, SQS, Redis |
| Docker single tenant | Khách tự vận hành | Postgres, object storage, Redis, worker, SMTP gateway |
| Kubernetes | Khách quy mô lớn | Helm, PostgreSQL HA, object storage, queue, ingress |

Không cam kết parity tuyệt đối ở Email Routing, Email Sending và Workers AI. Công bố capability matrix theo target.

### 8.3 BYOC runtime

- Chuẩn hóa bundle version và schema version.
- Provisioning idempotent.
- Health, readiness, queue consumer và event subscription có kiểm tra riêng.
- Customer-owned secret không đi qua D1 quản lý.
- Management plane chỉ giữ metadata, operation ID, hash và trạng thái.
- Canary nội bộ trước, khách được duyệt sau.
- Không hỗ trợ attachment trong BYOC cho đến khi R2 ownership và restore hoàn tất.

### 8.4 Cổng nghiệm thu

- Deploy cùng test suite trên Cloudflare và một target ngoài Cloudflare.
- Test nhận, đọc, gửi, bounce, complaint, retry, restore và tenant isolation.
- Đo chi phí mỗi mailbox và p95 theo target.
- Có runbook chuyển target và quay về target cũ.

## 9. Phase 5 · Commercial readiness

- Hoàn tất Dodo reconciliation.
- Chạy sandbox cho checkout, renewal, upgrade, downgrade, partial refund, full refund, tax, discount và webhook mất.
- Khóa quota theo plan revision.
- Bật operator review với ticket bắt buộc.
- Định nghĩa support SLA, refund policy, abuse policy và data retention.
- Canary nội bộ, sau đó 5%, 25%, 100%.
- Mở bán rộng chỉ khi toàn bộ P0, U1 và R1 đạt.

## 10. Lịch triển khai đề xuất

| Tuần | Phạm vi | Kết quả |
| --- | --- | --- |
| 0 | Freeze, tag, staging, owner, billing review | P0 hoàn tất |
| 1 | Baseline, query plan, backup R2, dashboard | SLO có số đo |
| 2 | D1, Queue, R2 tuning, web bundle | Phase 1 đạt |
| 3 | Mailbox mobile, composer, accessibility | U1 đạt |
| 4 | Onboarding, billing, DNS và BYOC wizard | Luồng end-to-end đạt |
| 5 | Security, restore drill, canary rehearsal | R1 và rollback đạt |
| 6 | BYOC portability target đầu tiên | Capability matrix đạt |
| 7 | Dodo sandbox, internal canary | P0 commercial đạt |
| 8 | Canary production 5% → 25% → 100% | Mở rộng có kiểm soát |

Các tuần là thứ tự phụ thuộc. Không chuyển phase khi cổng trước chưa đạt.

## 11. Gói phê duyệt

### Phạm vi

- [ ] Cho phép tạo account và zone staging.
- [ ] Cho phép tạo Dodo Test Mode products.
- [ ] Cho phép tạo bucket backup độc lập.
- [x] Đo cục bộ trên dữ liệu giả. Chưa chạy tải trên staging.
- [ ] Cho phép nghiệm thu thiết bị thật.
- [ ] Chọn target ngoài Cloudflare ưu tiên.

### Vận hành

- [ ] Người trực chính.
- [ ] Người trực dự phòng.
- [ ] Phụ trách billing.
- [ ] Người duyệt release.
- [ ] Kênh cảnh báo ngoài băng.
- [ ] Mức SLO và RPO/RTO.

### Phát hành

- [x] Commit và tag cục bộ cho bản production 0039.
- [x] SHA-256 của bản production 0039.
- [ ] Migration plan và rollback plan.
- [ ] Backup receipt.
- [ ] Test receipt.
- [ ] Canary window tối thiểu 24 giờ mỗi đợt.

## 12. Quyết định cần chốt

1. Chọn AWS managed, Docker single tenant hoặc Kubernetes cho target ngoài Cloudflare đầu tiên.
2. Chọn RPO/RTO chính thức.
3. Chọn provider SMTP/API dự phòng.
4. Chọn mức mở bán sau canary.
5. Chỉ định người trực, billing owner và release approver.
