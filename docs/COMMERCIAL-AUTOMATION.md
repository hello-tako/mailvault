# MailVault · Tự động hóa kích hoạt tài khoản khách

**Mốc khảo sát `471fd0f`** · Đối chiếu mã và kiểm thử có sẵn. Chưa kiểm chứng trên tài khoản khách thật. Các quyết định dưới đây là đề xuất cho bản thương mại. SePay nằm ngoài phạm vi.

## 1. Khách luôn thấy một bước tiếp theo

Kiểm tra theo từng workspace và tên miền. Giữ quyền đọc riêng với quyền gửi, hiển thị lý do khi một tính năng chưa sẵn sàng. Sau khi tải lại trang, đọc lại trạng thái trên máy chủ trước khi chọn hành động.

| Điều kiện | Tự động xử lý | Khi cần khách hoặc người vận hành |
| --- | --- | --- |
| Chưa chọn hạ tầng | Kiểm tra khả năng nhận, gửi, giới hạn gói và chi phí nhà cung cấp trước thanh toán | Khách chọn nơi đặt hộp thư. Chỉ bán lựa chọn đã nghiệm thu |
| Đã quay về từ Dodo | Đọc `billing/status` và quyền hiện hành. Giữ gói hiện tại trong lúc chờ xác nhận | `PENDING` cho kiểm tra lại. Nhiều phiên, lệch tiền hay `REVIEW` chuyển đối soát, giữ nguyên hóa đơn |
| Thiếu quyền cấu hình | Kiểm tra vai trò, email đã xác minh, hạn mức miền và quyền API | Chủ workspace hoặc quản trị viên xác nhận tài khoản và zone cụ thể. Với `EPHEMERAL`, nhập lại token nếu tiếp tục sau khi đóng trang |
| Có tên miền | Kiểm tra zone, MX, catch-all, DNS tên miền ứng dụng và quyền gửi trước khi ghi | Thiếu kết quả đọc thì dừng. Có định tuyến khác thì lưu bản cũ, yêu cầu duyệt thay đổi đúng miền. Tách quyền đổi MX với quyền đổi hostname |
| Đã duyệt cấu hình | Tiếp tục theo `deploymentId`, hiển thị từng bước và `remediation` | Chỉ thử lại bước `failed` hoặc `blocked` khi đã xử lý nguyên nhân. Quá hạn cần đối chiếu tài nguyên trước khi tạo lượt mới |
| Khách muốn nhận thư | Kiểm tra phiên bản Worker thực tế, D1, định tuyến và bí danh hoạt động | Nếu chỉ `workers.dev` trả lời, báo tên miền riêng chưa sẵn sàng. Chỉ thử nhận khi khách xác nhận đích |
| Khách muốn gửi thư | Kiểm tra quyền, quota, bí danh, trạng thái gửi đúng miền, binding Email và danh sách chặn | Cho phép quản trị viên kết nối sự kiện giao thư. `DELIVERY_CONFLICT` giữ cấu hình hiện có. `DELIVERY_CONFIG` kiểm tra quyền rồi đọc lại |
| Đã yêu cầu gửi | Tra biên nhận bằng mã thao tác, phân biệt đã tiếp nhận với đã giao | `UNKNOWN` giữ nguyên yêu cầu, không tự gửi lần hai. Người trực đối soát khi quá ngưỡng trong [runbook](./OPS-RUNBOOK.md) |

## 2. Khoảng trống cần kiểm chứng

**Triển khai.** [Trình hướng dẫn](../apps/web/src/pages/Onboarding.tsx) đã thực hiện tuần tự bảy bước của [BYOC](../apps/worker/src/saas/byoc.ts) gồm kiểm tra, D1, R2, Worker, tên miền ứng dụng, nhận thư và gửi thư. Bước tùy chọn có thể bị bỏ qua ngay cả khi `SUCCEEDED`. Kiểm thử hai tab cùng khởi chạy, mất mạng giữa hai bước và tiếp tục sau hai phút. Yêu cầu chỉ có một lượt thay đổi hiệu lực, không cấp lại khóa hoặc gửi thêm thư ngoài ý muốn. Khóa dùng một lần trả về ở bước Worker cần hiển thị đúng lúc, tránh ghi vào nhật ký hay lưu trữ trình duyệt.

**Sức khỏe.** [Fleet](../apps/worker/src/saas/fleet.ts) ghi `HEALTHY` sau tải mã và gắn tên miền nếu có yêu cầu. Cần đối chiếu riêng `/api/health` với [phản hồi Sovereign](../apps/sovereign-worker/src/index.ts). Thử HTTP 200 trả HTML, thiếu phiên bản, D1 chưa gắn và chỉ địa chỉ dự phòng trả lời. Đối chiếu phiên bản với bản dự kiến của khách, kiểm tra riêng D1 và Email nếu cần gửi. R2 và AI tùy tính năng. Cờ D1 chỉ chứng minh có binding, cần thử đọc thực tế trước nghiệm thu.

**Thư thử.** Tách thư chào mừng trong cấu hình khỏi phép thử gửi nhận. Mặc định bỏ chọn `sendTestEmail`, kể cả khi thay đổi địa chỉ đích. Hiện đúng địa chỉ và xin đồng ý trước khi gửi. Ghi nhận `mode` thực nhận của `sendByocProbe`. Nếu dùng đường dự phòng `inbound`, chỉ xác nhận chiều nhận. Khi kiểm tra chỉ đọc, bỏ `cleanup=1` vì [API tra cứu](../apps/worker/src/routes/saas.ts) có thể xóa thư thử. Đối chiếu riêng thư đi ngoài hệ thống tại địa chỉ kiểm soát.

**Theo dõi giao thư.** `enableByocDeliveryEvents` là bước riêng. Kiểm tra một consumer đúng Worker và đăng ký đủ sáu sự kiện đúng zone, miền gửi và queue. `eventSubscriptionId` là thông tin đã lưu. Cần thử sai lệch sau khi kết nối, sự kiện trùng, gửi trễ, trả lại vĩnh viễn và khiếu nại. Kiểm tra trạng thái từng người nhận và chặn gửi tiếp tới địa chỉ bị loại.

## 3. Khi nào cần người trực?

- **Thanh toán** · Kiểm tra danh sách phiên mở và sự kiện riêng. Không có webhook `REVIEW` vẫn có thể còn hóa đơn `PENDING`. Chỉ đóng theo chứng từ Dodo và ghi mã phiếu.
- **Vận hành thư** · Kiểm tra tuổi tác vụ, hàng đợi lỗi, `UNKNOWN` và biên nhận theo từng người nhận. Ghi mã thao tác, thời gian, phiên bản và mã lỗi. Tránh ghi địa chỉ, nội dung thư, khóa và mã xác thực.
- **Người duyệt phát hành** · Đối chiếu bằng chứng cho từng đợt. Thiếu dữ liệu của khách đồng nghĩa chưa đủ bằng chứng để nâng tiếp. Xem [ngưỡng cảnh báo và phân công](./OPS-RUNBOOK.md).

## 4. Cổng mở bán

- **Cục bộ** · Mở rộng [kiểm thử cấu hình](../apps/worker/test/integration/v6-phase3-automation.test.ts) và [kiểm thử hộp thư khách](../apps/worker/test/integration/v5-byoc-mailbox.test.ts) với các tình huống trên. Dùng dữ liệu giả và đối chiếu số lần ghi, số thư thử, số biên nhận theo workspace.
- **Staging** · Dodo Test Mode, tài khoản và zone độc lập, nơi nhận thư kiểm soát. Nghiệm thu B1, B3, Q1–Q3, D1–D2, S1–S2, A1, R1 và U1 theo [bằng chứng phát hành](./MAILVAULT-RELEASE.md). Ghi thời gian từ xác nhận thanh toán tới thư nhận đầu tiên và biên nhận gửi đầu tiên. Tách thời gian chờ khách, DNS và xử lý hệ thống.
- **Phát hành** · Chỉ chuyển từ nội bộ sang 5%, 25%, 100% khi đã có người trực, người duyệt và bản quay lui đã thử. Mỗi đợt giữ ít nhất 24 giờ. Dừng nếu sai quyền, sai tiền, gửi trùng, mất thư hoặc thiếu dữ liệu theo dõi.
- **Ngoài Cloudflare** · [Phương án AWS Singapore](./PORTABILITY-PLAN.md) là ứng viên thử nghiệm với một miền phụ. Giữ DNS hiện có, thử nhận qua SES và đọc thư đã lưu trước khi mở gửi. Chỉ công bố hỗ trợ sau khi cùng bộ nghiệm thu đạt trên hạ tầng đích và đo chi phí mỗi hộp thư.

## 5. Lộ trình triển khai được phê duyệt

| Phase | Phạm vi | Điều kiện hoàn tất | Rollback |
| --- | --- | --- | --- |
| P0 · khóa rủi ro | Dodo PENDING/REVIEW, quota, workspace isolation, opt-in email | 0 checkout link mồ côi, 0 double-charge, test B1–B3/Q1–Q3/A1 đạt | Revert artifact, giữ schema hiện hành |
| P1 · kích hoạt | Session → billing → BYOC → preflight → deployment → health → probe | Mỗi deployment có lock, operation ID, retry đúng step, one-time key không ghi log | Mark deployment failed, resume đúng ID |
| P2 · mailbox | Mobile list, switcher, reader, composer, delivery state | 320–412 px không overflow, keyboard không che CTA, UNKNOWN không retry mù, quota có lý do | Giữ API cũ, bật CSS/UI flag trước |
| P3 · vận hành | Queue age, health snapshot, bounce/complaint, restore drill | Alert có owner, RPO/RTO đo được, canary 5/25/100 đạt 24 giờ mỗi đợt | Dừng canary, quay artifact tương thích |
| P4 · portability | AWS hosted pilot, sau đó Docker/Kubernetes adapter | Receive/read/send/bounce/complaint/retry/restore/isolation cùng bộ test BYOC | Giữ MX cũ, dừng provider mới, replay có kiểm soát |

### Cổng nghiệm thu kỹ thuật

- **Billing** · tạo checkout hai lần cùng workspace chỉ có một invoice mở. Mất phản hồi Dodo giữ `PENDING`, ẩn URL và chuyển `REVIEW`; webhook lặp không cấp entitlement lần hai.
- **Quota** · kiểm tra đồng thời ở transaction boundary. Cả API và UI đọc cùng `plan_revision`, `effectivePlan`, reset time và usage snapshot. Không lấy quota từ dữ liệu trình duyệt.
- **BYOC** · mọi step ghi `deploymentId`, status, attempt, timestamp, errorCode và remediation. Health chỉ xanh khi payload `/api/health` hợp lệ, version không rỗng và D1 thực sự có binding.
- **Mailbox** · list đọc theo cursor, hủy request cũ khi đổi search, detail không tải lại list. Compose bị khóa khi thiếu identity, quota hoặc sending capability. Gửi `UNKNOWN` giữ operation ID và chỉ cho đối soát.
- **Security** · mọi mutation kiểm tra actor, workspace và role. Token, OTP, MIME, body và recipient không vào log. BYOC member không thấy CTA billing hoặc provisioning.
- **Restore** · manifest D1/R2, checksum, schema version, replay idempotency. Không mở canary khi chưa có bản restore cô lập và RPO/RTO thực đo.

### Chỉ số vận hành đề xuất

| Chỉ số | Mục tiêu cảnh báo | Hành động |
| --- | --- | --- |
| Checkout `REVIEW` | trên 15 phút | khóa checkout workspace, operator đối soát Dodo |
| Deployment stale | không đổi trạng thái trong 10 phút | kiểm tra lock và tài nguyên, retry step hiện tại |
| Queue age | trên 15 phút | dừng canary, kiểm consumer và DLQ |
| Send `UNKNOWN` | trên 15 phút | tra receipt theo operation ID, cấm retry tự động |
| Hard bounce | từ 5% trong 24 giờ với ít nhất 10 gửi | giảm quota tenant, cập nhật suppression |
| Complaint | từ 0,5% trong 24 giờ với ít nhất 10 gửi | tạm dừng gửi tenant, operator duyệt mở lại |
| Restore | RPO 15 phút, RTO 4 giờ | chưa công bố SLO trước khi diễn tập đạt |

### Hạ tầng ngoài Cloudflare

AWS là adapter đầu tiên vì có SES, S3, SQS, PostgreSQL và IAM. Giữ business rules trong port nội bộ. Provider adapter chỉ cung cấp nhận, lưu, queue, gửi, event và health. Docker single-tenant dùng PostgreSQL + S3-compatible + Redis/RabbitMQ. Kubernetes thêm PostgreSQL HA, S3-compatible, queue managed và Helm. Chưa bán Docker/Kubernetes trước khi adapter đạt cùng test isolation, restore và deliverability.

Pilot AWS chỉ dùng một miền phụ, một workspace và địa chỉ nhận kiểm soát. Giữ DNS hiện có, thêm TXT/MX/DKIM theo từng dòng, lưu MIME vào S3, đẩy SQS sau khi ghi thành công, gửi qua SES với configuration set riêng. Tách provider state, region, secret reference và capability snapshot theo workspace. Không lưu khóa dài hạn trong browser, không đổi MX thật trước khi có rollback.

### Quyết định cần người duyệt

1. Chọn owner vận hành Dodo, owner phát hành và người trực canary.
2. Cấp tài khoản staging, zone thử, Dodo Test Mode và địa chỉ nhận kiểm soát.
3. Chốt AWS region, chính sách lưu dữ liệu, retention, support window và trần chi phí pilot.
4. Xác nhận SLO cảnh báo ở trên sau khi có số đo staging. Các con số hiện là mục tiêu đề xuất.

Chưa có staging, Dodo sandbox, BYOC thật hoặc thiết bị iOS/Android thật trong phiên này. Production chưa được thay đổi. Chỉ sau khi các cổng trên có bằng chứng độc lập mới cho phép canary.
