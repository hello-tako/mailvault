# MailVault · Khách hàng không dùng Cloudflare

**Đề xuất kỹ thuật, 19/12/2026** · [Đánh giá tổng thể và lộ trình](./MAILVAULT-SPEC.md) · Chưa triển khai, chưa tạo tài khoản hoặc phát sinh chi phí.

## 1. Khách hàng chọn gì?

Câu đầu tiên khi thêm tên miền là **“Bạn muốn đặt hộp thư ở đâu?”**. Mặc định đề xuất MailVault quản lý cho khách chưa có hạ tầng. Chỉ hiện phương án đã mở bán. Người đã kết nối Cloudflare tiếp tục dùng bình thường.

| Nhu cầu | Lựa chọn | Ai vận hành | Điều kiện và giới hạn |
| --- | --- | --- | --- |
| Không có tài khoản Cloudflare, giữ nguyên nhà đăng ký tên miền | MailVault quản lý tại AWS, dùng DNS hiện có | MailVault chịu chi phí, sao lưu, xử lý khiếu nại và uy tín gửi | Ưu tiên thử nghiệm. Khách thêm TXT, MX, DKIM và các bản ghi cần thiết, không chuyển nameserver |
| Không cho phép nội dung hay định danh đi qua Cloudflare | Bản độc lập trên AWS, gồm web, đăng nhập, API, thư xác thực, dữ liệu và tác vụ nền | MailVault hoặc khách nếu dùng tài khoản AWS riêng | Tên miền ứng dụng, CDN, DNS, nhật ký, AI và xác thực cũng phải độc lập. Kiểm chứng đường đi dữ liệu trước khi cam kết |
| Đã có hệ thống thư, chỉ cần giao diện hoặc gửi qua relay riêng | Kết nối dịch vụ sẵn có qua JMAP, hoặc IMAP và SMTP submission | Khách vận hành mail server. MailVault duy trì đồng bộ | Giữ MX cũ. Cần phân quyền theo hộp, phát hiện xung đột và chống lưu hai bản Sent |
| Muốn tự vận hành hoàn toàn trên VPS hoặc tại chỗ | Đánh giá Stalwart, PostgreSQL và lưu trữ riêng, có thể dùng relay đi | Khách hoặc gói vận hành riêng | Phải có người trực, khôi phục đã thử, TLS, PTR và mạng cho phép SMTP nếu trực tiếp trao đổi với Internet |
| Đang dùng Cloudflare và muốn giữ dữ liệu của mình | BYOC hiện tại | Khách sở hữu tài khoản. MailVault hỗ trợ cấu hình | Quota Cloudflare riêng. Dữ liệu đọc qua API quản lý vẫn được xử lý tạm thời tại Worker |

**Chọn thử nghiệm đầu tiên** với một tên miền phụ nội bộ tại AWS Singapore, một workspace, nhận và gửi thư giao dịch. Singapore và Tokyo đều có endpoint nhận SES theo [danh sách vùng AWS](https://docs.aws.amazon.com/general/latest/gr/ses.html). Chốt vùng theo hợp đồng lưu trữ và khả năng nhận thư thực tế. SES không cung cấp kho hộp thư IMAP. MailVault vẫn chịu trách nhiệm lưu thư, tìm kiếm, quyền truy cập, bản nháp, thư đã gửi và dọn dữ liệu.

**Phương án thứ hai** [Postmark inbound](https://postmarkapp.com/developer/user-guide/inbound/parse-an-email) phù hợp thử nhận qua webhook đã phân tích. Cần đối chiếu khả năng lấy nguyên bản MIME, kích thước, thời gian giữ dữ liệu, điều khoản gửi thư do người dùng soạn và cơ chế phát lại. [Stalwart](https://stalw.art/docs/install/) phù hợp bài toán tự vận hành có giao thức mail tiêu chuẩn. Thử riêng quyền sử dụng, nâng cấp, ngăn thư rác, đồng bộ và khôi phục. Chỉ cấp SMTP riêng sẽ giải quyết phần gửi. Phần nhận cần máy chủ thư hoặc tuyến nhận khác.

## 2. Biên phụ thuộc và thứ tự tách

Mốc khảo sát là `505a45c`. Tìm trong `apps/worker/src`, bỏ file tạo tự động, có 92 file nhắc `D1Database` hoặc `.DB`, 24 file nhắc `R2Bucket` hoặc `MAIL_BUCKET`. Các nhóm giao nhau. Vì vậy tránh thay toàn bộ lớp lưu trữ trong một lần.

| Vùng | Điểm kết nối hiện nay | Đích cho bản độc lập | Bằng chứng nghiệm thu |
| --- | --- | --- | --- |
| HTTP và phiên | [index.ts](../apps/worker/src/index.ts), [auth.ts](../apps/worker/src/auth.ts), Workers Assets, Access | React và Hono trên Node LTS, TLS qua ALB, web tĩnh qua S3 riêng và CloudFront, phiên SaaS hoặc OIDC | Đăng ký, xác minh, khôi phục, hết phiên, đổi workspace không cần Access |
| Metadata | [db](../apps/worker/src/db), [byoc-mailbox.ts](../apps/worker/src/saas/byoc-mailbox.ts) gửi SQL tới D1 của khách | PostgreSQL, khóa gồm workspace và ID, RLS với vai trò ứng dụng không sở hữu bảng, tìm kiếm toàn văn PostgreSQL | Cùng kết quả thư mục, phân trang, bộ lọc, chủ đề thư trên bộ thư mẫu |
| Nội dung | [storage](../apps/worker/src/storage), R2 và D1 BYOC tùy chế độ | S3 riêng, mã hóa KMS, khóa đối tượng theo workspace, tải qua API được cấp quyền, giới hạn thời gian URL | So sánh kích thước và checksum thư gốc, thử tải theo khoảng, xóa bền vững |
| Nhận và gửi | [mail/ingest.ts](../apps/worker/src/mail/ingest.ts), [mail/send.ts](../apps/worker/src/mail/send.ts), [Sovereign](../apps/sovereign-worker/src/index.ts) | SES receipt rules và SES v2. Giữ bộ phân tích MIME, chính sách nội dung, hàng đợi gửi và trạng thái từng người nhận | Mất mạng sau chấp nhận không tự phát lại, từ chối vĩnh viễn vào danh sách ngưng gửi |
| Nền, đồng bộ | Queues, cron, Durable Objects, WebSocket | SQS kèm hàng đợi lỗi, EventBridge Scheduler quét công việc tới hạn, lấy thay đổi theo con trỏ | Thông báo trùng không tạo thư trùng, mất kết nối có thể lấy phần thiếu |
| DNS, AI và vận hành | [byoc.ts](../apps/worker/src/saas/byoc.ts), Workers AI, Vectorize, Analytics Engine | Trình hướng dẫn DNS thủ công, tra cứu độc lập, AI tắt mặc định, CloudWatch | Không gọi Cloudflare khi AWS đang được chọn, mọi tính năng chưa hỗ trợ có lý do rõ ràng |

Giữ giao diện API theo nghiệp vụ trong `packages/shared`. Tách dọc một luồng từ nhận đến đọc rồi mới thêm gửi. Không giả lập toàn bộ D1 trên PostgreSQL. Chuyển có chủ đích SQLite FTS, `INSERT OR REPLACE`, kiểu thời gian, số thứ tự, tham số SQL và ranh giới giao dịch. Dùng khóa duy nhất và giao dịch PostgreSQL cho quota, không cần thêm dịch vụ khóa ở bản thử nghiệm.

## 3. Luồng AWS đề xuất

1. **Tạo kết nối.** Lưu `workspace_id, provider, region, account_ref, secret_ref, state, capabilities, checked_at`. Mỗi workspace có một nơi ghi chính tại một thời điểm. Dùng IAM role cho dịch vụ. Tài khoản riêng của khách cấp role giới hạn tài nguyên có External ID riêng, thu hồi được. Không lưu khóa dài hạn trong trình duyệt.
2. **Kiểm tra trước mua.** Xác minh sở hữu tên miền bằng TXT một lần. Kiểm tra SES identity, Easy DKIM, vùng nhận, quyền gửi production, hạn mức còn lại và DNS hiện tại. [Sandbox SES](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html) áp dụng theo vùng, mặc định tối đa 200 thư mỗi 24 giờ và 1 thư mỗi giây tới đích đã xác minh hoặc trình mô phỏng. Giữ chế độ thử nếu chưa được duyệt. Chưa bán đại trà tới khi xác nhận nhà cung cấp chấp nhận mô hình nhiều khách gửi nội dung tự soạn.
3. **DNS.** Hiển thị tên, loại, giá trị, TTL, trạng thái và nút sao chép từng dòng. Xuất cấu hình cũ trước khi chuyển MX. Với Singapore dùng `inbound-smtp.ap-southeast-1.amazonaws.com` theo [hướng dẫn SES](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-mx-record.html). Tách MAIL FROM trên tên miền phụ theo hướng dẫn SES, không ghi đè MX nhận của tên miền chính. Giữ một SPF cho mỗi tên, thêm DKIM đúng selector, kiểm tra căn chỉnh DMARC. Bảo toàn chính sách DMARC đang áp dụng.
4. **Nhận.** Receipt rule lưu MIME vào S3. Dùng thông báo SNS của hành động S3 chuyển tới SQS, theo [trường dữ liệu chính thức](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-notifications-contents.html). Đọc `receipt.recipients` và khóa đối tượng để định tuyến chính xác cả Bcc. Xác minh nguồn topic, account, rule và bucket. Chỉ nhận domain đã cấp. Phân tích một lần, tạo liên kết theo từng hộp được phép. Khóa chống trùng gồm workspace, provider, mã nhận và người nhận. Xác nhận hàng đợi sau khi ghi dữ liệu thành công.
5. **Đọc và trả lời.** Phân quyền trước khi tải, lọc HTML, iframe cách ly, chặn ảnh ngoài mặc định. Giới hạn ứng dụng ban đầu 20 MiB cho MIME hoàn chỉnh, thấp hơn [giới hạn lưu S3 40 MB](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-s3.html). Nếu SES đã nhận thư quá giới hạn, cách ly có thời hạn, ghi cảnh báo và thông báo quản trị. Không làm biến mất thư im lặng.
6. **Gửi.** Một giao dịch tạo lệnh, giữ quota và ghi outbox. Consumer kiểm tra lại người gửi, trạng thái gói và suppression. Dùng cấu hình SES theo khách để gắn mã nội bộ và theo dõi [sự kiện giao thư](https://docs.aws.amazon.com/ses/latest/dg/monitor-using-event-publishing.html). Chưa rõ kết quả sau timeout thì chuyển sang đối soát. Không coi ID phía ứng dụng là cam kết gửi đúng một lần của SES.
7. **Chống lạm dụng.** Giới hạn theo workspace, tên miền và người nhận. Tài khoản mới có ngưỡng thử thấp. Gặp khiếu nại hoặc hard bounce thì ngừng gửi lại đến đích tương ứng. Có công tắc dừng riêng từng khách, giám sát uy tín theo tài khoản và vùng. Dùng tài khoản tách biệt nếu cần cách ly rủi ro, configuration set riêng chỉ giúp nhận diện. Phát lại DLQ có kiểm soát, không đưa MIME, OTP hay thông tin đăng nhập vào log.
8. **Độc lập hoàn toàn.** Chạy thử với môi trường không có binding hoặc token Cloudflare. Kiểm kê DNS tra cứu, tài sản tĩnh, thư giao dịch, xác thực, thanh toán, event, quan sát, sao lưu và nhà thầu phụ. Chỉ cam kết phạm vi đã đo được và được các bên xác nhận. Không thể suy ra hạ tầng mạng của bên nhận từ cấu hình MailVault.

## 4. Chi phí thử nghiệm

Giá tham chiếu USD theo [SES tính theo mức dùng](https://aws.amazon.com/ses/pricing/) và [Cloudflare Email Service](https://developers.cloudflare.com/email-service/platform/pricing/), tra ngày 19/12/2026. Chưa bao gồm thuế, điều chỉnh theo vùng và ưu đãi. Ví dụ mỗi thư gửi có một người nhận bên ngoài, thư đến dùng trung bình một khối tính phí, không tệp gửi kèm.

| Mỗi tháng | 10.000 gửi + 10.000 nhận | 100.000 gửi + 100.000 nhận |
| --- | ---: | ---: |
| SES gửi, 0,10 USD / 1.000 | 1,00 | 10,00 |
| SES nhận, 0,10 USD / 1.000 | 1,00 | 10,00 |
| Khối nhận SES, 0,09 USD / 1.000 | 0,90 | 9,00 |
| **Tổng biến phí SES trong ví dụ** | **2,90** | **29,00** |
| Phần Email Sending Cloudflare Workers Paid vượt 3.000 lượt kèm theo, 0,35 USD / 1.000 | 2,45 | 33,95 |

Cloudflare tính mức kèm theo **trên tài khoản**, gửi tới địa chỉ đã xác minh có quy tắc riêng. SES tính thêm 0,12 USD/GB dữ liệu đính kèm gửi. Chi phí khối nhận phụ thuộc kích thước thực. Bảng chưa gồm gói Workers Paid, compute, RDS, S3, I/O, sao lưu, SQS, địa chỉ mạng, vận hành, AI, chuyển dữ liệu hay xử lý thư rác. Không quyết định giá bán chỉ từ bảng này.

**Quy tắc thương mại đề xuất.** Giữ nguyên bảng giá BYOC. Tạo báo giá hosted riêng sau 30 ngày thử nghiệm. Tính giá vốn trên mỗi workspace bằng phần hạ tầng chung phân bổ cộng người nhận, khối nhận, GB-tháng lưu trữ và bản sao, lưu lượng ra, AI, hỗ trợ và dự phòng sự cố. Ví dụ 300 lượt gửi/ngày trong 30 ngày tương ứng 9.000 lượt. Với 50 người nhận mỗi lượt, chi phí gửi SES có thể đạt 45 USD, vượt giá PRO 9 USD ngay trước lưu trữ. Bản hosted cần trần người nhận riêng, hạn mức dung lượng và cảnh báo chi phí. Không tự chuyển khách BYOC sang cách đếm mới.

## 5. Chuyển hệ thống và quay lui

| Bước | Người phụ trách | Điều kiện đi tiếp |
| --- | --- | --- |
| Đánh giá | Sản phẩm và hạ tầng | Xác định khách chỉ muốn giữ DNS hay cấm xử lý qua Cloudflare. Chốt vùng, trách nhiệm hỗ trợ, hạn lưu, chi phí và phạm vi giao thức |
| Thử nghiệm | Backend và vận hành | Tên miền phụ được kiểm soát. Một luồng thư đến và thư đi, ghi nhận trả lại và khiếu nại bằng trình mô phỏng. Không đụng MX thật của khách |
| Sao chép | Backend | Chụp mốc thay đổi, xuất từng trang và manifest có phiên bản. Dữ liệu gồm folder, alias, trạng thái, quan hệ thread, tệp, suppression, lịch gửi. Đánh dấu rõ thư thiếu MIME hoặc tệp do chế độ cũ |
| So sánh | Kiểm thử | 100% đối tượng có nguồn đối chiếu khớp dung lượng và checksum. Mọi thiếu hụt được thống kê. Đọc thử bằng quyền người dùng, độc lập giữa hai workspace |
| Chuyển | Vận hành và chủ tên miền | Giảm TTL trước ít nhất một chu kỳ TTL cũ. Tạm dừng lệnh gửi, chốt thay đổi, khóa một nơi gửi duy nhất. Chuyển MX đã duyệt, duy trì thu thư muộn ở nơi cũ, nhập tăng dần và khử trùng |
| Kiểm chứng | Vận hành | Nhận, trả lời, giao bên ngoài, thử địa chỉ lỗi, tải tệp và kiểm tra thư đang hẹn. Theo dõi tối thiểu 72 giờ và đến khi nguồn cũ hết thư muộn |
| Quay lui | Vận hành | Nếu mất thư, gửi lặp, sai quyền hoặc sai checksum, dừng gửi, khôi phục DNS đã lưu và đồng bộ phần phát sinh ngược. Chỉ mở lại một nơi gửi sau đối soát. Xóa nguồn cũ theo hợp đồng và xác nhận riêng |

**Đích thử nghiệm đề xuất.** 1.000 thư tổng hợp, 2 workspace, 2 tên miền, 50 lệnh đồng thời, thông báo lặp hoặc đảo thứ tự, mất kết nối và phục hồi từ bản sao. Không thất lạc thư đã nhận vào kho, không lặp gửi do phát lại hàng đợi, không đọc chéo. Đo p95 từ sự kiện nhận tới khi thấy thư dưới 60 giây và đọc danh sách dưới 800 ms ở tải đã ghi. RPO metadata 15 phút, RTO 4 giờ chỉ trở thành cam kết sau diễn tập. [SQS tiêu chuẩn](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues.html) có thể giao lặp.

**Phạm vi đợt đầu.** Chỉ làm tên miền mới và DNS thủ công. Trì hoãn chuyển hàng loạt, SMTP tự viết, chủ động nhiều vùng và tự động hóa từng nhà cung cấp DNS tới khi phép thử trên đạt và có dự báo giá vốn.
