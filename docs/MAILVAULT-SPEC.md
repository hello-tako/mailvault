# MailVault · Đánh giá hiện trạng và đặc tả tái thiết

**19/12/2026 · Bản 1 · Phạm vi từ đăng ký đến giao thư đầu tiên**

> **Mốc khảo sát ban đầu.** Phần hiện trạng và các điểm số ghi lại lần đánh giá đầu. Mục 10 ghi kết quả kiểm thử mới nhất trên máy phát triển. [Báo cáo nghiệm thu A–E](./MAILVAULT-RELEASE.md) cập nhật tình trạng Cloudflare và các điều kiện còn thiếu trước khi mở rộng.

Mốc đối chiếu [hello-tako/mailvault tại 505a45c](https://github.com/hello-tako/mailvault/tree/505a45c059932724f6f42a522f87cfa42680f840). Bản sửa đang ở nhánh cục bộ `codex/mailvault-audit`. Các liên kết mã bên dưới trỏ vào cây làm việc. README V1 mô tả mô hình cá nhân cũ.

**Đề xuất chỉ thử nghiệm giới hạn bằng tài khoản kiểm soát.** Hoãn mở bán rộng rãi cho đến khi đạt toàn bộ tiêu chí P0 ở mục 9. Đặc biệt, một giao dịch đã thu tiền phải truy được tới quyền sử dụng, một lần bấm Gửi phải truy được tới kết quả của từng người nhận.

| Cần quyết định | Đề xuất |
| --- | --- |
| Ưu tiên sản phẩm | Sửa hành trình một workspace, một miền, một bí danh và một khách nhận thư. Sau đó mở rộng số lượng |
| Bán gói nào | Giữ giá BYOC hiện có. Hiện điều kiện Cloudflare trước thanh toán. Chưa thu tiền gói do MailVault vận hành |
| Ưu tiên giao diện | Trên điện thoại chỉ một tác vụ chính trong mỗi màn hình. Giữ tìm kiếm, chọn hộp, đọc, trả lời và soạn trong tầm tay |
| Mở rộng hạ tầng | Thử AWS SES với DNS khách đang dùng trên miền phụ riêng. Xem [lựa chọn, chi phí và kế hoạch di chuyển](./PORTABILITY-PLAN.md) |

**Thuật ngữ.** BYOC là mô hình khách dùng tài khoản Cloudflare của mình. Workspace là không gian làm việc chung cho các tài khoản, tên miền và hạn mức. Bí danh là địa chỉ email của một hộp thư. Quota là hạn mức sử dụng.

**Phương pháp và giới hạn.** Đối chiếu mã nguồn, migration, luồng dữ liệu, tài liệu chính thức, kiểm thử sẵn có, ca hồi quy bổ sung và giao diện với dữ liệu giả. Chưa kiểm chứng phiên bản đang chạy, cấu hình quyền thực tế, DNS, log, dữ liệu, bản sao lưu, thanh toán hay tỷ lệ giao thư thật. Đây là đánh giá kỹ thuật phòng vệ, độ tin cậy và trải nghiệm. Không có kết luận hệ thống đã an toàn tuyệt đối. Các mục ghi **đã sửa** chỉ áp dụng cho mã cục bộ. Từ mục 3, mọi thiết kế chưa ghi đã sửa là yêu cầu phát triển.

## 1. Kiến trúc và mức hoàn thiện

Có hai đường xử lý thư. Kết quả kiểm thử ở một đường không đủ để nghiệm thu đường còn lại.

| Đường xử lý | Nơi lưu dữ liệu và trách nhiệm |
| --- | --- |
| Cá nhân, người vận hành | [Worker](../apps/worker/src) dùng D1, R2, hàng đợi và các binding của chủ hệ thống. [Luồng gửi](../apps/worker/src/mail/send.ts) có giữ chỗ và khóa chống lặp. [Giao thư](../apps/worker/src/mail/delivery.ts) xử lý trạng thái từng địa chỉ |
| SaaS BYOC | MailVault quản lý tài khoản, workspace, phiên, gói, hóa đơn và kết nối. [API SaaS](../apps/worker/src/routes/saas.ts) đọc dữ liệu qua [lớp truy cập hộp thư](../apps/worker/src/saas/byoc-mailbox.ts) và gọi [Worker trong tài khoản khách](../apps/sovereign-worker/src/index.ts). Nơi đặt dữ liệu và nơi xử lý nội dung có thể khác nhau |
| Web | [App](../apps/web/src/App.tsx) chọn giao diện theo phiên. [ByocMailbox](../apps/web/src/pages/ByocMailbox.tsx) và [Inbox](../apps/web/src/pages/Inbox.tsx) khác nhau. Dùng chung khung soạn thư và một phần CSS. Phải kiểm tra cả hai |
| Hạ tầng độc lập | Hiện còn phụ thuộc Cloudflare cho API, cơ sở dữ liệu, xử lý thư, tác vụ nền và một số tính năng. Chưa có bản độc lập chạy được |

Thang đánh giá theo chứng cứ. **0** chỉ có thiết kế. **1** có luồng chính, còn thiếu điều kiện để xử lý sai lệch hoặc khôi phục. **2** có kiểm thử cục bộ cho chức năng chính và tình huống lỗi đáng kể. **3** có thêm bằng chứng đo trên môi trường đại diện, giám sát và diễn tập quay lui. Điểm cho phạm vi ghi ở từng hàng sau bản sửa, không cộng thành tỷ lệ hoàn thành.

| Hạng mục | Mức | Căn cứ và điều kiện nâng mức |
| --- | ---: | --- |
| Nhận, đọc, gửi của chủ hệ thống | 2 | Có bộ test D1/R2, xử lý hàng đợi, chống lặp và thư trả lại. Cần phục hồi và đo tải |
| Hộp thư SaaS trên điện thoại | 2 | Có kiểm thử thu hẹp, đọc, chọn nhiều, soạn. Cần Safari, bàn phím thật, chữ lớn và khảo sát tác vụ |
| Cấu hình BYOC và DNS | 1 | Có kiểm tra quyền, sao lưu MX và chạy tiếp. Cần xác nhận khả năng gửi ra ngoài độc lập, diễn tập mất kết nối và hoàn tác |
| Thu tiền và gia hạn | 1 | Có Dodo, SePay, hủy, đồng bộ và hết hạn. Cần đối soát sự kiện lặp, đảo thứ tự, gián đoạn và hoàn tiền |
| Khóa hạn mức | 1 | Đã thêm giữ lượt và giới hạn tạo bí danh. Còn thành viên, tên miền, chuyển gói lúc đang thao tác và quản lý phiên bản gói |
| Gửi từ BYOC tới khách | 1 | Đã có API gửi. Còn kết quả không xác định sau timeout, chống lặp xuyên hai Worker và theo dõi giao từng địa chỉ |
| Sao lưu, hỗ trợ và vận hành | 1 | Có CI và tác vụ sao lưu D1. Cần khôi phục đồng bộ nội dung, chỉ mục, cấu hình và quyền sở hữu từng hệ thống |
| Hạ tầng ngoài Cloudflare | 0 | Đã nghiên cứu phương án, chưa có thử nghiệm triển khai |

## 2. Danh sách công việc theo rủi ro

P0 chặn mở bán đại trà. P1 cần hoàn thành trước mở rộng khách hoặc cam kết thương mại liên quan. P2 dành cho thử nghiệm độc lập. Cột cuối là việc còn lại, kể cả khi đã có bản sửa một phần.

| Mã | Hiện trạng và ảnh hưởng | Đã sửa cục bộ | Còn phải đạt |
| --- | --- | --- | --- |
| P0-01 | [Billing](../apps/worker/src/saas/billing.ts) ghi nhận mã sự kiện ở `claimWebhookEvent` trước khi hoàn tất nghiệp vụ. Gián đoạn có thể khiến lần phát lại bị bỏ qua | Dodo thay gói không có URL trả 202, bỏ hóa đơn PAID giả. Quét hết hạn cập nhật hai bảng trong một giao dịch, thống nhất thời gian ân hạn | Lưu yêu cầu đổi gói qua tải lại, xử lý lại sự kiện dở dang, đối soát hóa đơn và quyền. Xem mục 4 |
| P0-02 | `sendByocEmail` gọi `handleSendEmail`. Nhà cung cấp có thể đã nhận trước khi ghi Sent. Thử lại có thể gửi trùng hoặc trừ lượt lần nữa | Giữ lượt trước khi gửi, giữ nguyên khi lỗi 5xx chưa rõ kết quả | Một mã lệnh xuyên suốt, ghi trước khi gửi, hàng đợi đối soát, trạng thái UNKNOWN. Xem mục 6 |
| P0-03 | Worker đã kết nối, đã thu tiền hay nhận được thư thử đều chưa chứng minh gửi được tới khách. Thay MX sai có thể làm gián đoạn thư hiện có | [Giá](../apps/web/src/pages/Pricing.tsx) có điều kiện Workers Free/Paid. Phần soạn kiểm tra trạng thái miền và bí danh, bỏ số dư giả | Kiểm tra trước mua, ràng buộc máy chủ theo từng miền, tách nhận và gửi, bằng chứng thử hai chiều, phục hồi DNS. Xem mục 3 |
| P0-04 | Đếm rồi ghi rời nhau làm sai hạn mức khi nhiều yêu cầu đến cùng lúc. Danh sách 100 bí danh từng bị dùng để tính số lượng | [Hạn mức](../apps/worker/src/saas/entitlements.ts) giữ lượt bằng lệnh D1 có điều kiện. Tạo bí danh kiểm tra số thực trong D1 khách tại lúc ghi | Giữ chỗ cho lời mời, thêm miền, bí danh tự sinh, kiểm tra lại khi đổi gói. Xem mục 5 |
| P0-05 | Chưa có bằng chứng phục hồi toàn bộ kho dữ liệu của cả hai mô hình, cách ly xuyên suốt và dừng gửi khi có sự cố | Giao diện khởi tạo lại ngữ cảnh khi đổi workspace. Không hiện kết quả xác thực thư thành công khi thiếu kết luận | Diễn tập phục hồi, kiểm tra quyền theo vai trò, hạn chế lạm dụng, giám sát và ngắt riêng từng khách. Xem mục 8 |
| P1-01 | Nhiều thanh cố định, nút nổi và hai cột hẹp làm khuất nội dung | [CSS](../apps/web/src/styles/mail.css) và màn hình BYOC đã tách tác vụ. Xem ảnh mục 7 | Hoàn thiện thiết bị thật, danh sách dài, chữ lớn, chuyển trạng thái mạng và lưu nháp |
| P1-02 | Trang quản lý bí danh giới hạn 100, API trực tiếp của Worker khách giới hạn 200. Khách TEAM và AGENCY khó tìm đủ địa chỉ | Số lượng API BYOC đã tách khỏi kích thước trang | Phân trang ổn định, tìm kiếm phía máy chủ, tra đúng địa chỉ khi trả lời kể cả ngoài trang đầu |
| P1-03 | [Danh mục gói](../packages/shared/src/constants.ts) cố định trong mã. Đổi mặc định có thể thay quyền khách cũ | Không đổi giá. Đã tránh mời nâng cấp vô ích với quota thư thử và gói hiện tại | Phiên bản gói, xem trước tác động, công bố, nhật ký và hoàn tác |
| P2-01 | Thêm nhà cung cấp sẽ thay đổi trách nhiệm vận hành, chi phí và nơi lưu thư | Đã có nghiên cứu | Hoàn tất thử nghiệm [ngoài Cloudflare](./PORTABILITY-PLAN.md) trước cam kết với khách |

## 3. Hành trình từ chọn gói đến thư đầu tiên

Mỗi bước hiển thị một tiêu đề, trạng thái hiện tại, việc cần làm và một nút chính. Cho thoát và tiếp tục trên thiết bị khác. Lấy tiến độ từ server theo workspace và tên miền. Không yêu cầu thanh toán lần hai để sửa cấu hình.

| Bước | Điều kiện qua bước | Khi chưa đạt |
| --- | --- | --- |
| 1. Đăng ký | Xác minh email, chọn đúng workspace và vai trò. Hỏi nhu cầu chỉ nhận, trả lời khách hay nhóm dùng chung | Cho gửi lại xác minh có giới hạn. Chặn tác vụ thu tiền và thay DNS cho tới khi đủ điều kiện |
| 2. Chọn nơi đặt hộp thư | Hiện BYOC đang hỗ trợ, phí ngoài MailVault và bên chịu trách nhiệm. Trước khi cấp quyền có thể xem hướng dẫn | Nếu không dùng Cloudflare, cho xem điều kiện thử nghiệm, chưa đưa vào checkout |
| 3. Kiểm tra trước | Chỉ đọc tài khoản, zone, quyền, MX hiện tại, DNS gửi, gói Workers nếu truy vấn được, quota đã biết và miền định dùng | Hiện riêng các mục thiếu. Trạng thái không rõ yêu cầu xác nhận thêm. Đề xuất miền phụ khi miền chính đã nhận qua nơi khác |
| 4. Báo giá | Nêu gói, số lượng, ngày làm mới, giá và loại tiền, tự gia hạn hay trả trước, phí hạ tầng, ai được nhận | Với mục tiêu gửi khách, báo rõ trở ngại trước mua. Cho sử dụng thử chỉ nhận khi khách chọn |
| 5. Thanh toán | Gói miễn phí bỏ qua. Gói trả phí chỉ chuyển bước trả tiền khi máy chủ xác nhận đúng giao dịch | Hiện mã đối soát, thời điểm cập nhật, kiểm tra lại và hỗ trợ. Dùng lại yêu cầu đang chờ |
| 6. Tạo tài nguyên | Lưu kế hoạch thay đổi, giữ chỗ theo gói, tạo hoặc dùng lại tài nguyên đúng tài khoản. Ghi kết quả từng bước | Thử lại từ bước lỗi, không tạo trùng. Thu hồi phần mới tạo khi an toàn, không tự xóa dữ liệu có trước |
| 7. DNS và nhận | Xác nhận thay đổi MX riêng. Kiểm tra DNS công khai, nhận thư thử vào đúng bí danh, mở được nội dung | Giữ trạng thái chờ lan truyền kèm TTL. Cho xem cấu hình cũ, khôi phục theo hướng dẫn đã duyệt |
| 8. Gửi và trả lời | Xác nhận miền gửi, quyền người gửi, gói nhà cung cấp, số lượt và giới hạn. Thử tới hộp kiểm soát độc lập, xác nhận giao và nhận trả lời | Phân biệt chỉ gửi đích đã xác minh, chưa cấu hình, bị giới hạn và chưa rõ kết quả. Giữ bản nháp |
| 9. Bàn giao | Hiện hộp thư, báo cáo thử, địa chỉ gửi mặc định và số lượt còn lại. Hành động chính là Soạn thư | Nếu chỉ nhận thì nút chính là Mở hộp thư, kèm đường dẫn hoàn tất gửi |

### Điều kiện cần lưu theo từng tên miền

- `receive` có các giá trị `UNCHECKED, MX_CONFLICT, DNS_PENDING, READY, DEGRADED`. `send` có `UNCHECKED, DISABLED, VERIFIED_ONLY, EXTERNAL_READY, THROTTLED, SUSPENDED`. Trả kèm `reason, checkedAt, validUntil, source, nextAction`. Chỉ nâng trạng thái khi có bằng chứng phù hợp, hạ khi đổi tài khoản, thu hồi quyền hoặc thay DNS.
- [Cloudflare giới hạn theo tài khoản](https://developers.cloudflare.com/email-service/platform/limits/). Workers Free chỉ gửi tới đích đã xác minh. Gửi khách thông thường cần Workers Paid với miền gửi đã cấu hình, còn chịu quota uy tín và tốc độ. Không suy ra Workers Paid từ gói DNS trả phí. Mua MailVault PRO không tự nâng Workers.
- [Quy trình Cloudflare](../apps/worker/src/saas/byoc.ts) có thể thử từ máy chủ quản lý tới bí danh. Ghi rõ nguồn và hướng thử. Cách này chỉ xác nhận chiều nhận. Một vòng tự gửi nội bộ cũng chưa chứng minh giao ra ngoài.
- Trước sửa DNS, xuất bản ghi hiện tại gồm ưu tiên, tên, giá trị và TTL. Hiện bản so sánh và miền bị ảnh hưởng. Yêu cầu chủ miền xác nhận khi thay MX hoặc chính sách DMARC. Không tự ý xóa MX cũ, thêm SPF thứ hai hoặc giảm chính sách bảo vệ. Kiểm tra cấu hình còn trùng với ảnh chụp trước khi áp dụng hoặc khôi phục. Nếu đã có người sửa khác, dừng để đối chiếu.
- Bản sửa giao diện lọc địa chỉ `ACTIVE` trên miền `READY/ENABLED`. Trường hợp chưa tải đủ dữ liệu, giữ nháp và yêu cầu chọn địa chỉ có thể gửi. Trạng thái hiện có chưa cho biết quyền gửi bên ngoài. Máy chủ phải tái kiểm tra ở lúc nhận lệnh và trước lúc thực hiện, kể cả gửi hẹn giờ.

## 4. Thanh toán và vòng đời gói

**Hiện tại.** [API thanh toán](../apps/worker/src/routes/billing.ts) có danh mục, trạng thái, checkout, đồng bộ, cổng quản lý, hủy và webhook. Owner và admin quản lý thanh toán. Dodo dùng USD và kỳ của nhà cung cấp. SePay vẫn là nhánh mã được giữ cho lần mở sau, nhưng bị tắt trong staging và đợt phát hành hiện tại theo quyết định của chủ dự án. Khi cùng gói còn hạn, logic cấp quyền cộng tiếp 30 ngày từ cuối kỳ. Cần hiển thị đúng phân biệt 30 ngày với tháng lịch và gia hạn tự động.

**Đã sửa.** Theo [tài liệu đổi gói Dodo](https://docs.dodopayments.com/developer-resources/subscription-upgrade-downgrade), HTTP 200 có thể mới là chấp nhận yêu cầu. Với yêu cầu đổi gói không trả liên kết, API nay trả HTTP 202 và `{"mode":"pending_change","plan":"TEAM"}`. [Console](../apps/web/src/pages/Console.tsx) giữ gói cũ, chờ cập nhật máy chủ, kiểm tra mỗi 5 giây tối đa 12 lần và cho làm mới. Màn hình quay lại sau thanh toán chỉ báo đã trả khi hóa đơn phía máy chủ xác nhận. Tải lại trang vẫn có thể làm mất trạng thái chờ đổi gói ở giao diện. Việc đồng bộ phía máy chủ còn phải hoàn thiện.

### Hợp đồng đích

| Đối tượng | Trường và bất biến |
| --- | --- |
| Yêu cầu mua hoặc đổi gói | `id, workspace_id, actor_id, idempotency_key, input_hash, provider, plan_version, amount_minor, currency, status, expires_at, provider_ref`. Một khóa duy nhất trong workspace. Cùng khóa khác nội dung trả 409. Chỉ một yêu cầu đổi thuê bao đang mở |
| Hóa đơn | Giữ máy chủ phát hành, mã thanh toán duy nhất theo nhà cung cấp, mã yêu cầu, số tiền và tiền tệ thực, thuế, giảm giá, trạng thái, thời điểm, đường dẫn chứng từ. VND lưu đồng, USD lưu cent. Tách khoản hoàn hoặc ghi có khỏi hóa đơn gốc |
| Sự kiện | Khóa duy nhất `(provider, event_id)`, loại, phiên bản, mã đối tượng, thời điểm xảy ra, tóm tắt đã xác minh, trạng thái, số lần thử, hạn xử lý và lỗi. Giữ đủ dữ liệu để phát lại có kiểm soát, giới hạn truy cập và thời gian lưu |
| Thuê bao | Liên kết workspace, khách và thuê bao nhà cung cấp, phiên bản gói, trạng thái, đầu và cuối kỳ, hạn ân hạn, thời điểm hủy, phiên bản cập nhật. Lưu lịch sử thay đổi quyền và tác nhân |
| Đối soát | Gắn sự kiện, thanh toán, hóa đơn, thuê bao và lần thay đổi quyền bằng mã tra cứu chung. Hỗ trợ thấy trạng thái, ngày giờ, bước tiếp theo. Không hiển thị token, dữ liệu thẻ hay nội dung thư |

1. **Báo giá.** Server lấy giá và mã sản phẩm đúng môi trường. Khách chỉ chọn gói và kênh. Đổi gói Dodo cần xem trước số tiền bù, tín dụng và ngày hiệu lực. Không so số tiền bù giữa kỳ với giá cả tháng. Không cho tự động duy trì đồng thời hai hợp đồng lặp cho cùng workspace.
2. **Khởi tạo.** Ghi yêu cầu trước khi gọi bên thu tiền. Nhấn hai lần, hai tab hoặc tải lại đều trả lại yêu cầu còn hiệu lực. Khi thao tác bên ngoài có thể đã thành công, tra cứu trước khi tạo lại. Không tiếp tục hiển thị QR hoặc liên kết đã hết hạn, đã trả hoặc đã bị thay thế.
3. **Tiếp nhận.** Xác minh nguồn theo kênh, thời gian, tài khoản nhận và định dạng trước khi lưu. Trả thành công sau khi sự kiện đã được lưu bền. Bản trùng được nhận diện, sự kiện còn dở phải tiếp tục chạy. Có tác vụ quét dự phòng khi phát thông báo tới hàng đợi bị gián đoạn.
4. **Áp dụng.** Đối chiếu mã khách, thuê bao, sản phẩm, kỳ, hóa đơn, tiền thực thu và loại tiền. Với SePay xác minh giao dịch ghi có, tài khoản đích, nội dung chuyển khoản và mã giao dịch riêng. Khi thiếu bằng chứng, chuyển `REVIEW` và báo hỗ trợ. Ghi thay đổi hóa đơn, quyền, nhật ký và đánh dấu sự kiện hoàn tất trong cùng giao dịch có điều kiện. Một khoản thanh toán chỉ cộng kỳ một lần kể cả khi có nhiều loại webhook.
5. **Sự kiện muộn.** Đồng bộ API và webhook dùng chung logic. Khi trạng thái xung đột, truy vấn đối tượng có thẩm quyền. Không để hoàn tiền kỳ cũ thu hồi gói mới. Không tự cấp lại gói vì sự kiện cũ đến sau khi hủy. Chuyển khoản thiếu, thừa, sai nội dung hoặc sau hết hạn phải có hàng chờ xử lý riêng.
6. **Khôi phục.** Quét các yêu cầu chờ quá 5 phút, ghi lần kiểm tra, thử lại có giới hạn. Sau 15 phút đưa vào hàng hỗ trợ nếu nhà cung cấp báo đã thu nhưng chưa cấp quyền. Đối chiếu tổng giao dịch, số tiền theo từng loại tiền và tổng cấp quyền mỗi ngày. Không yêu cầu khách gửi ảnh chụp thông tin nhạy cảm để tra cứu.

| Trạng thái thuê bao | Quyền đích |
| --- | --- |
| Chưa thanh toán hoặc đổi gói đang chờ | Giữ quyền hợp lệ trước đó. Nâng gói chỉ sau xác nhận nguồn có thẩm quyền |
| ACTIVE hoặc TRIALING | Có hiệu lực đến trước mốc cuối kỳ. Thuê bao trả tiền thiếu kỳ hợp lệ cần đối soát, ngoại lệ cấp thủ công phải được ghi rõ |
| PAST_DUE | Dùng `grace_until`, nếu thiếu dùng cuối kỳ cộng 72 giờ. Báo ngày giờ theo múi giờ khách. Hết hạn áp dụng FREE |
| Hủy cuối kỳ | Giữ ACTIVE đến hết kỳ. Hiện ngày dừng gia hạn. Cho khôi phục nếu nhà cung cấp còn hỗ trợ |
| CANCELLED có hiệu lực hoặc hết kỳ | Đọc lại quyền trong mỗi thao tác. Không phụ thuộc tác vụ quét đã chạy. Áp dụng chính sách vượt hạn mức ở mục 5 |

## 5. Cấu hình gói và khóa hạn mức

Giá và hạn mức theo [SAAS_PLAN_CATALOG](../packages/shared/src/constants.ts). Giá USD và VND là hai bảng độc lập cho hai kênh. Số liệu giữ nguyên trong bản sửa.

| Gói | USD | VND | Thành viên | Miền | Bí danh | Lượt gửi/ngày | AI/ngày | Tự cập nhật Worker | Hộp thư chung |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| FREE | 0 | 0 | 1 | 1 | 5 | 50 | 10 | Không | Không |
| PRO | 9 | 229.000 | 3 | 5 | 50 | 300 | 100 | Có | Không |
| TEAM | 29 | 729.000 | 15 | 25 | 250 | 1.000 | 500 | Có | Có |
| AGENCY | 79 | 1.990.000 | 100 | 250 | 2.000 | 3.000 | 2.000 | Có | Có |

Các gói BYOC dùng chung giới hạn 15 lần thử mỗi ngày cho probe và test-email. Không mở phân mảnh Durable Objects ở gói nào. Chế độ SELF_HOSTED của đúng người vận hành có chính sách riêng trong mã. Cần tách khỏi báo cáo thuê bao bán ra. Khách sở hữu tài khoản BYOC có quyền điều khiển hạ tầng riêng. Cam kết quota thương mại chỉ bao trùm thao tác MailVault kiểm soát. Dịch vụ do MailVault quản lý cần trần người nhận, lưu trữ, băng thông và chi phí riêng.

### Quy tắc thực thi

| Tài nguyên | Đơn vị tính | Kiểm tra và cập nhật |
| --- | --- | --- |
| Thành viên | Chủ sở hữu, thành viên và lời mời còn hạn | Giữ một chỗ theo workspace và email chuẩn hóa khi mời. Gửi lại cùng lời mời không cộng. Chấp nhận chuyển chỗ thành thành viên trong giao dịch. Kiểm tra lại khi gói thay đổi. Thu hồi hoặc hết hạn trả chỗ |
| Miền | Miền đã kết nối và đang cấp phát | Chuẩn hóa tên và zone. Giữ chỗ trước thao tác DNS. Thử lại cùng tác vụ dùng lại chỗ. Kiểm tra cả thêm hàng loạt và khôi phục. Không trả chỗ lúc chưa rõ tài nguyên đã tạo hay chưa |
| Bí danh | Mọi địa chỉ tồn tại, kể cả PAUSED và địa chỉ chính | Đã đếm toàn bộ tại D1 khách và kiểm tra trong lệnh tạo có điều kiện. Số cache chỉ để hiển thị. Bổ sung kiểm tra đường tự sinh khi thêm miền. Đã trả 409 khi trùng địa chỉ, giữ nguyên nhãn, chữ ký và trạng thái. Chỉ sửa qua thao tác cập nhật |
| Gửi | Một lệnh BYOC, gồm To/Cc/Bcc | Đã giữ một lượt trước khi gọi. Đích đến là tái sử dụng cùng lượt theo mã lệnh, ghi riêng số người nhận, dung lượng, trạng thái giao từng địa chỉ. Không hoàn lại vì thư bị trả sau khi đã chấp nhận |
| AI | Mỗi lần gọi phân tích, tóm tắt, gợi ý trả lời có đo | Đã giữ lượt trước tác vụ và hoàn khi có lỗi. Cần kiểm kê cả các tác vụ chạy nền, tổng chi phí và nhà cung cấp được phép |
| Thư thử | Mỗi yêu cầu kiểm tra có gửi | Dùng chung bộ đếm, giới hạn tốc độ độc lập. Khi hết lượt hiển thị thời gian làm mới. Không bán gói cao hơn nếu cùng giới hạn |
| Quyền tính năng | Theo workspace và vai trò | Kiểm tra trên API, tác vụ nền, cập nhật hàng loạt và lúc phát lại, ngoài việc ẩn nút. Với dữ liệu nhóm, giữ quyền đọc lịch sử theo phân quyền, chặn thao tác tạo mới khi mất quyền |

**Đã sửa.** `withDailyQuota` dùng khóa `(workspace_id, day, metric)` tại D1. Một lệnh tăng có điều kiện và trả kết quả trước khi chạy tác vụ. Một ngày bắt đầu 00:00 UTC, tương ứng 07:00 tại Việt Nam. Khi có `sent:false`, lỗi 4xx trước gửi hoặc lỗi AI/thư thử, hoàn vào đúng ngày đã giữ. Lỗi gửi không xác định có thể giữ một lượt đến ngày mới. Đường gửi chủ hệ thống có bộ giữ chỗ riêng, chưa dùng chung toàn bộ sổ đo này.

**Còn mở.** Lần đọc quyền và lệnh giữ chỗ theo ngày là hai thao tác. Chuyển gói giữa hai thao tác, lỗi khi hoàn lượt và thao tác xuyên D1 quản lý với D1 của khách cần được đối soát. Không giả định giao dịch phân tán. Gắn `operation_id, entitlement_version, metric, amount, day, state, expires_at` vào từng lần giữ. Chỉ cho chuyển từ giữ chỗ sang sử dụng hoặc hoàn đúng một lần. Quét chỗ quá hạn, tra nguồn thực trước khi giải phóng. Kiểm tra lại phiên bản quyền trước tác vụ bên ngoài.

**Khi hạ gói.** Hiện trước số lượng đang dùng, giới hạn mới, ngày hiệu lực, danh sách cần điều chỉnh. Đề xuất ngăn tạo thêm ở tài nguyên đã vượt, dừng gửi nếu hết lượt, vẫn nhận vào cấu hình còn hoạt động và cho người có quyền đọc, tải xuống, xuất hoặc giảm tài nguyên. Không xóa thư, hủy MX hay tự chọn thành viên để loại. Chủ workspace chọn miền và người giữ quyền hoạt động. Hết hiệu lực chia sẻ phải giới hạn truy cập đúng vai trò. Không đặt lại số lượt đã dùng khi đổi gói trong ngày.

### Màn quản trị gói đích

1. **Bản nháp.** Nhân bản phiên bản hiện có. Nhập mã, tên hiển thị, kênh, giá theo tiền tệ, kỳ, giới hạn số nguyên không âm, tính năng, ngày hiệu lực và mã sản phẩm riêng theo môi trường. Phân biệt 0, tắt và không giới hạn. Giá trị thiếu không tự chuyển thành vô hạn.
2. **Xem trước.** Hiện thay đổi so với bản đang bán, số thuê bao bị ảnh hưởng, trường hợp vượt quota, chi phí ước tính. Đối chiếu mã sản phẩm, loại tiền và kỳ qua API nhà cung cấp. Lỗi cấu hình chặn công bố.
3. **Công bố.** Gói đã xuất bản bất biến. Gắn `plan_version_id` vào báo giá, hóa đơn, thuê bao và lần đổi gói. Mặc định giữ quyền hợp đồng cũ. Thay đổi ở kỳ tiếp theo phải thông báo trước và lưu bằng chứng chính sách áp dụng. Giá trên web, checkout và API lấy cùng phiên bản.
4. **Ngoại lệ.** Hỗ trợ ghi đè theo workspace, chỉ tiêu, giá trị, lý do, người duyệt, bắt đầu và hết hạn. Không cho ghi đè giới hạn hạ tầng hoặc vận hành an toàn. Nhật ký trước và sau, xem được ai đã thay đổi và thời điểm.
5. **Quay lui.** Ngừng bán phiên bản lỗi, chuyển báo giá mới về bản trước. Không sửa chứng từ cũ. Đối soát thuê bao vừa thay đổi và bù phần quyền thiếu bằng sự kiện có nhật ký.

**Phản hồi API.** Trả `402 PLAN_LIMIT_EXCEEDED` hoặc `FEATURE_NOT_IN_PLAN` cho giới hạn thương mại. Kèm `feature, currentPlan, limit, current, resetAt, requiredPlan`. Nếu không gói nào đáp ứng thì `requiredPlan` bằng null. Phân biệt thiếu quyền 403, xung đột 409, vượt tốc độ 429 kèm thời gian thử lại và lỗi dịch vụ 503. Giữ nội dung đang viết khi báo lỗi.

## 6. Gửi thư đáng tin cậy

**Khác biệt cần giải quyết.** [Outbox cá nhân](../apps/worker/src/routes/outbox.ts) có cơ chế chống lặp. Luồng SaaS hiện gửi qua HTTP tới Worker của khách. Sau khi nhà cung cấp chấp nhận, quá trình ghi bản Sent hoặc trả HTTP vẫn có thể thất bại. Không thể bảo đảm giao thư đúng một lần chỉ bằng thử lại HTTP.

### Hợp đồng đề xuất, tương thích theo phiên bản

| Giao diện | Kết quả và xử lý |
| --- | --- |
| `GET /api/billing/status` hiện có | Bổ sung phiên bản quyền, ý định đổi gói còn chờ, số đã dùng, đã giữ, trần và thời điểm làm mới từng chỉ tiêu |
| `GET /api/saas/mailbox/capabilities` mới | Theo từng miền và bí danh, trả quyền gửi, phạm vi đích, lý do chặn, thời điểm kiểm tra, giới hạn, nguồn cấu hình và tình trạng hỗ trợ file. Không trả khóa kết nối |
| `POST /api/saas/mailbox/send` hiện có | Thêm `Idempotency-Key` theo workspace và một lần bấm. Phiên bản mới trả 202 sau lưu bền, gồm `operationId, state, quotaDay`. Cùng nội dung cùng khóa lấy trạng thái cũ. Khóa cũ với nội dung đã sửa trả 409 |
| `GET /api/saas/mailbox/sends/:id` mới | Trả trạng thái, thời điểm, lý do đã lọc, kết quả mỗi người nhận trong phạm vi quyền. Không để lộ Bcc cho người nhận khác |
| `POST /api/send` tại Worker khách | Dùng cùng mã lệnh, kiểm tra quyền, nhận diện trùng trước khi gọi binding. Nếu Worker cũ chưa hỗ trợ, báo cần nâng cấp, không phát lại mù |
| `GET /api/saas/mailbox/aliases` hiện có | Bổ sung `cursor, q, domain, limit`. Trả `items, total, nextCursor` theo thứ tự ổn định gồm ngày tạo và địa chỉ. Cho tìm theo địa chỉ chính xác ngoài trang đầu |

### Thứ tự thực hiện lệnh

1. Kiểm tra phiên, workspace, quyền gửi và địa chỉ ACTIVE thuộc miền được cấp. Tái kiểm tra khi thực thi. Không tự chuyển From sang hộp khác nếu địa chỉ cũ mất quyền. Khi trả lời, giải thích địa chỉ nào sẽ hiện cho khách.
2. Chuẩn hóa và kiểm tra người nhận, chính sách từ chối, chủ đề, nội dung và giới hạn tổng. [Cloudflare](https://developers.cloudflare.com/email-service/platform/limits/) cho tối đa 50 người gộp To, Cc, Bcc và 25 MiB cả thư. [Giới hạn soạn chung](../packages/shared/src/constants.ts) là 15 MiB dữ liệu thô, tối đa 8 tệp. Đường gửi [BYOC](../packages/shared/src/saas.ts) hiện chỉ nhận text và HTML, API giới hạn JSON 2 MiB. Đã giới hạn tổng 50 người nhận và yêu cầu tiêu đề từ 1 đến 500 ký tự theo Worker khách, tránh gửi thiếu tiêu đề hoặc cắt âm thầm. Không quảng cáo BYOC gửi tệp cho đến khi có hợp đồng truyền tệp, mã hóa MIME và thử nghiệm nhận đủ nội dung.
3. Lưu mã lệnh và giữ quota trong D1 quản lý. Ở mô hình BYOC, đặt nội dung chờ gửi tại kho khách, lưu tham chiếu tối thiểu ở dịch vụ quản lý. Hạn chế thời gian giữ. Thao tác liên kho phải lặp an toàn và có tác vụ đối soát khi chỉ một bên hoàn tất.
4. Chỉ một tiến trình được nhận lệnh `QUEUED` để chuyển sang `DISPATCHING`. Ghi thời điểm trước khi gọi nhà cung cấp. Bản ghi cùng mã đang xử lý không phát lần thứ hai. Trước khi gọi phải kiểm tra lại danh sách chặn và trạng thái gói.
5. Nếu nhận xác nhận, ghi `ACCEPTED`, mã nhà cung cấp và một bản Sent. Nếu chắc chắn chưa gửi, phân loại `REJECTED` hoặc thử lại giới hạn với lỗi tạm thời đã xác định an toàn. Mất phản hồi sau khi có thể đã gửi thì ghi `UNKNOWN`, hiển thị “Đang kiểm tra kết quả, vui lòng chưa gửi lại”. Khôi phục dựa trên sự kiện, bản Sent hoặc đối soát hỗ trợ, không tự động gửi lại.
6. Xử lý sự kiện giao thư theo địa chỉ. Chỉ hiện “Máy chủ nhận đã chấp nhận” khi có xác nhận giao. Không hứa thư vào Inbox hoặc đã được đọc. Phân biệt tạm hoãn, trả vĩnh viễn, người nhận khiếu nại và thiếu dữ liệu. Cho thử lại đúng địa chỉ thất bại khi phù hợp, không gửi lại cả danh sách.
7. Ghi bounce vĩnh viễn và khiếu nại vào danh sách chặn đúng phạm vi. Dừng gửi riêng workspace khi cần. Người dùng phải thấy lý do và đường hỗ trợ. [Cloudflare Queues](https://developers.cloudflare.com/queues/reference/delivery-guarantees/) có thể giao cùng thông báo nhiều lần. Chỉ xác nhận hoàn thành sau khi lưu trạng thái bền.

## 7. Mailbox và trải nghiệm trên điện thoại

![So sánh cùng hộp thư và cùng thư trước và sau khi sửa ở 375 × 812 px](./mailvault-mobile-comparison.png)

Cùng dữ liệu mẫu tiếng Việt trên khung nhìn 375 × 812 px. Hàng thư đầu tiên xuất hiện cao hơn khoảng 36 px. Dòng đầu của thư mẫu xuất hiện cao hơn khoảng 100 px. Đã bỏ hai thanh cố định phía dưới khi đọc. Khoảng trống dưới danh sách do hộp thử có hai thư.

![Danh sách, đọc thư và soạn thư trên khung rộng 320 px, giao diện tiếng Việt với dữ liệu mô phỏng](./mailvault-mobile.png)

Ảnh từ Chrome cục bộ, khung nhìn 320 × 640 CSS px, dữ liệu giả. Ba màn hình minh họa ba trạng thái riêng. Đây là bằng chứng bố cục, không xác nhận khả năng gửi ra Internet.

| Tác vụ | Bản sửa hiện có | Nghiệm thu tiếp theo |
| --- | --- | --- |
| Tìm và chọn hộp | Rút gọn topbar BYOC. Một hàng chọn hộp, lọc, soạn. Làm mới và chọn tất cả nằm trong bộ lọc. Bỏ nút soạn nổi đè danh sách BYOC | Tìm tiếng Việt có dấu, bỏ tìm vẫn giữ miền. Hộp nhiều miền có tìm nhanh. Kiểm tra tên dài và số chưa đọc lớn |
| Duyệt và chọn nhiều | Tên, thời gian, miền, tiêu đề, trích đoạn. Chạm hình đại diện để chọn. Thanh thao tác chỉ hiện khi đã chọn | Hiện số đang chọn, có lối bỏ chọn, xác nhận xóa vĩnh viễn. Không để thanh chọn che dòng cuối |
| Đọc | Dưới 1.280 px mở một khung. Từ 1.280 px chỉ chia khi chọn thư. Trên điện thoại ẩn điều hướng trùng. Quay lại có cả khi đang tải hoặc lỗi | Giữ vị trí danh sách, bộ lọc và tiêu điểm. Kiểm tra thư dài, bảng rộng, nội dung phải cuộn trong iframe, thao tác khi xoay màn hình |
| Phản hồi | Giữ Quay lại, Trả lời, Sao và Thêm. Chuyển tác vụ phụ vào Thêm. Công cụ hiển thị HTML nằm sau nội dung | Không ẩn cảnh báo thư đáng ngờ. Hiện địa chỉ thực, người nhận và lý do khi chặn. Không khẳng định mọi kiểm tra xác thực đều đạt từ một kết quả tổng |
| Soạn | Dưới 640 px dùng toàn màn hình, nút Hủy/Gửi bám đáy. Khi thu nhỏ, cửa sổ nằm trên thanh điều hướng. Chỉ cho chọn miền đã bật gửi và bí danh hoạt động | Bàn phím không che trường nhập và nút Gửi. Giữ bản nháp theo tài khoản, workspace và thư khi mất mạng, tải lại, đổi thiết bị theo chính sách đồng bộ |
| Nâng cấp | Trạng thái chờ thanh toán tách khỏi thành công. Ẩn gợi ý nâng cấp khi không tăng hạn mức | Hiện số đã dùng, thời gian đặt lại và phí hạ tầng. Nâng cấp xong trở lại đúng bản nháp hoặc bước cài đặt, không gửi tự động |

**Bộ tiêu chí giao diện.** Kiểm tra 320, 360, 375, 390, 412, 768, 1.024, 1.280 và 1.440 px. Chạy cả tiếng Việt và Anh, sáng và tối, bàn phím, cảm ứng và mức phóng đại 200%. Không có cuộn ngang toàn trang. Không có hai lớp điều hướng che cùng vùng. Vùng chạm chính mục tiêu tối thiểu 44 × 44 CSS px. Dòng cuối, nút Gửi, cảnh báo và menu phải tiếp cận được khi mở bàn phím và có vùng an toàn. Đối với thư mẫu ngắn không cảnh báo, nội dung đầu tiên nhìn thấy ngay tại 320 × 640. Mở thư tối đa một lần chạm từ danh sách, mở trả lời một lần từ thư. Nút chỉ có biểu tượng phải có tên đọc được. Đóng lớp phủ trả tiêu điểm về nơi mở.

**Đánh giá với người dùng.** Đề xuất 5 người mới và 5 người đang dùng, tách kết quả theo thiết bị. Cho tự tìm hóa đơn, đổi hộp, trả lời đúng địa chỉ, soạn rồi thu nhỏ, xử lý hết lượt và quay lại cấu hình. Mục tiêu ít nhất 9/10 hoàn thành từng việc không cần hướng dẫn, không nhầm người gửi, không mất nháp. Không thu nội dung thư trong phân tích hành vi.

## 8. Vận hành, quyền và dữ liệu

### Phạm vi quyền đề xuất

| Vai trò | Cho phép | Giới hạn |
| --- | --- | --- |
| Chủ workspace | Hợp đồng, quyền quản trị, duyệt chuyển MX, quản lý kết nối và xuất dữ liệu theo chính sách | Xác thực lại trước thay chủ, đổi tài khoản hạ tầng, thay MX, xuất toàn bộ hoặc xóa vĩnh viễn |
| Quản trị viên | Quản lý thành viên, miền và bí danh được phân công. Quản lý thanh toán nếu được ủy quyền | Không thay chủ hoặc tự nâng quyền. Tách quyền thanh toán khỏi đọc nội dung |
| Thành viên | Đọc và gửi từ các hộp được cấp. Tác vụ nhóm yêu cầu gói hỗ trợ | Kiểm tra phạm vi trên tìm kiếm, đính kèm, tệp gốc, gợi ý người nhận, AI, ghi chú, xuất và thao tác hàng loạt |
| Hỗ trợ | Xem mã tham chiếu, trạng thái, lỗi đã lọc và lần thử lại | Mặc định không xem nội dung, khóa và OTP. Hỗ trợ có quyền đặc biệt cần lý do, thời hạn và nhật ký |

- **Phiên và kết nối.** Kiểm tra tư cách thành viên từ nguồn hiện tại trên máy chủ. Khi đổi workspace phải đóng hoặc lưu nháp theo đúng phạm vi, hủy yêu cầu cũ, xóa cache và làm mới quyền. Thu hồi phiên khi mất quyền. Dùng quyền nhà cung cấp tối thiểu theo chức năng. Phân tách môi trường và khách, theo dõi hết hạn, luân chuyển khóa có giai đoạn kiểm tra và thu hồi. Không ghi khóa, mã đăng nhập, nội dung MIME, địa chỉ đầy đủ hoặc liên kết thanh toán vào log.
- **Nội dung thư.** Duy trì lọc HTML, iframe cách ly, chặn ảnh ngoài mặc định và cảnh báo trước liên kết đáng ngờ. Hiển thị rõ kết quả chưa xác minh. Giới hạn kích thước, kiểu và bộ nhớ xử lý tệp. Không mở tự động tệp chưa đánh giá. Kiểm tra quyền đọc lại ngay trước tải. Tách quyền dùng AI với quyền gửi nội dung sang nhà cung cấp ngoài.
- **Sự cố.** Có công tắc ngắt riêng checkout, thay DNS, gửi, AI hoặc từng workspace. Ưu tiên giữ nhận, đọc và xuất thư theo quyền. Khi phát hiện gửi trùng, dừng tiêu thụ lệnh liên quan, giữ bản ghi và đối soát trước khi mở lại. Khi sai quyền hoặc mất dữ liệu, cô lập phạm vi ảnh hưởng và thực hiện quy trình thông báo theo hợp đồng.
- **Sao lưu.** [Tác vụ hiện có](../.github/workflows/backup.yml) xuất D1 hằng tuần, kiểm tra khôi phục và lưu tại R2. Kiểm kê thêm MIME, nội dung đã phân tích, file, liên kết chỉ mục, lịch gửi, suppression, hóa đơn, cấu hình DNS và khóa phục hồi. Với BYOC, làm rõ nguồn nào khách phải sao lưu và điều khoản MailVault được đọc. Không sao chép thư khách ra ngoài tài khoản khi chưa có thỏa thuận.
- **Khôi phục.** Dùng môi trường cô lập, khóa gửi và thông báo ra ngoài. Phục hồi metadata, đối chiếu manifest và nội dung, dựng lại chỉ mục, kiểm tra quyền, so khớp thanh toán và lệnh gửi phát sinh sau mốc phục hồi. Xác định điểm dữ liệu cuối cùng có thể lấy lại. Không chạy lại thư hẹn giờ cũ khi chưa kiểm tra. Diễn tập hàng quý và trước thay đổi dữ liệu lớn.

### Chỉ số cần theo dõi

Các ngưỡng sau là mục tiêu thử nghiệm, chưa có số đo vận hành. Mọi cảnh báo cần mã truy vết và người trực nhận trách nhiệm.

| Tín hiệu | Ngưỡng đề xuất | Phản ứng |
| --- | --- | --- |
| Thu tiền nhưng quyền chưa khớp | Có ít nhất 1 trường hợp quá 5 phút | Đối soát lại, báo hỗ trợ sau 15 phút. Dừng checkout kênh lỗi nếu lặp |
| Lệnh gửi không rõ kết quả | Có lệnh quá 5 phút hoặc phải gửi lại không có bằng chứng | Khoanh vùng, tra mã lệnh. Không gửi lại tự động |
| Thất lạc thư đã nhận vào kho, gửi lặp đã xác nhận hoặc đọc sai phạm vi | 1 trường hợp | Ngắt chức năng liên quan, giữ bằng chứng và ưu tiên khôi phục |
| Nhận vào kho đến hiển thị | p95 dưới 60 giây ở tải thử đã công bố, hàng lỗi không tăng liên tục | Kiểm tra hàng đợi, bộ phân tích, D1/R2 và tốc độ xử lý |
| Mở danh sách | p95 dưới 800 ms phía API ở tải thử, tách riêng độ trễ nhà cung cấp | Kiểm tra số truy vấn, kích thước trang và thời gian gọi chéo tài khoản |
| Hạn mức | Không có cấp vượt, sai số sổ và số thực bằng 0 sau đối soát | Tạm khóa nhận thêm tài nguyên tương ứng, đối soát và hoàn phần giữ sai |
| Khôi phục | Mục tiêu mất tối đa 15 phút metadata, khôi phục trong 4 giờ | Chỉ công bố cam kết sau diễn tập đủ cả metadata và nội dung |

Thống kê hành trình theo mã workspace giả danh, gồm xem giá, kiểm tra trước, tạo checkout, xác nhận trả tiền, DNS sẵn sàng, nhận thư thử, gửi thử, giao bên ngoài và phản hồi đầu tiên. Đo tỷ lệ rơi và thời gian p50/p95 từng bước. Tách thời gian chờ khách thêm DNS khỏi thời gian xử lý hệ thống.

## 9. Kế hoạch triển khai và nghiệm thu

**Ước lượng sơ bộ** cho A đến E là 31–48 ngày công. Thời gian theo lịch còn tùy cách phân công và khả năng làm song song. Giả định có backend, frontend, kiểm thử và vận hành tham gia, dùng lại hệ thống hiện có. Chưa tính chờ duyệt nhà cung cấp, di chuyển khối lượng lớn và thử nghiệm độc lập ngoài Cloudflare.

| Thứ tự | Phụ trách chính | Khối lượng dự kiến | Điều kiện bàn giao |
| --- | --- | ---: | --- |
| A. Đóng mốc hiện trạng | Kỹ thuật vận hành và kiểm thử | 2–3 | Đối chiếu bản đang chạy, cấu hình môi trường, ma trận dữ liệu, cơ chế quay lui và số đo ban đầu. Dùng miền thử riêng |
| B. Thanh toán và hạn mức | Backend và phụ trách thanh toán | 8–12 | P0-01, P0-04. Sự kiện bền, chống cấp trùng, quản lý chỗ cho miền và thành viên, xử lý hạ gói |
| C. Cấu hình và gửi | Backend thư và vận hành | 10–15 | P0-02, P0-03. Kiểm tra trước, xác nhận MX, thử hai chiều, gửi có mã lệnh, đối soát, trạng thái từng đích |
| D. Giao diện và gói | Frontend, sản phẩm và backend | 6–10 | Hoàn thiện P1-01 đến P1-03 với API từ B và C. Đo thiết bị thật, phân trang và quản trị phiên bản gói |
| E. Phục hồi và ra mắt | Kiểm thử, vận hành và hỗ trợ | 5–8 | P0-05. Diễn tập, cảnh báo, tài liệu hỗ trợ, kiểm thử tải và ký xác nhận tiêu chí bên dưới |
| F. Hạ tầng độc lập | Kiến trúc và vận hành | Đánh giá lại sau thử nghiệm nhỏ | Chỉ chạy trên tên miền nội bộ. Đạt mục tiêu và mô hình chi phí trong [kế hoạch riêng](./PORTABILITY-PLAN.md) |

### Ca nghiệm thu bắt buộc

Phạm vi hiện tại loại SePay (B2) theo quyết định của chủ dự án. Giữ ca B2 bên dưới làm tiêu chí nếu mở lại cổng này.

| Mã | Mô phỏng trên staging hoặc bằng dữ liệu giả | Kết quả cần đạt |
| --- | --- | --- |
| B1 | Đổi PRO sang TEAM, Dodo chấp nhận nhưng chưa xác nhận. Đóng trang, mở lại, webhook đến hai lần | Gói cũ còn hiệu lực đến khi được xác nhận. Một lần đổi quyền. Không tạo chứng từ sai giá |
| B2 | SePay cùng mã, giao dịch lặp, trả thiếu, trả thừa, thanh toán trễ, sai tài khoản và đúng giao dịch | Chỉ khoản hợp lệ đúng workspace cộng đúng một kỳ. Sai lệch có tác vụ hỗ trợ |
| B3 | Gián đoạn sau lưu sự kiện, đồng bộ song song, thanh toán và hoàn tiền khác kỳ đến đảo thứ tự | Không bỏ sót, không cộng hai lần hoặc thu hồi nhầm kỳ. Sổ khớp nhà cung cấp |
| Q1 | Với từng gói và từng tài nguyên, còn một chỗ, chạy 50 yêu cầu cùng lúc. Lặp quanh 00:00 UTC | Tối đa một yêu cầu mới được giữ trong cùng kỳ. Không âm, hoàn đúng ngày, cache không quyết định quyền |
| Q2 | Mời, chấp nhận, thêm miền, tạo bí danh chính và hạ gói trong lúc đang thao tác | Không cấp vượt, không mất dữ liệu, không giữ chỗ vĩnh viễn. Kiểm tra tổng tại 100, 250 và 2.000 bí danh |
| Q3 | Gia hạn sát lúc quét hết hạn, hủy cuối kỳ, PAST_DUE có và không có hạn riêng | Quét không ghi đè gia hạn. Quyền hiển thị khớp API ở trước, đúng và sau mốc hết hạn |
| D1 | MX đã có dịch vụ khác, từ chối chuyển, DNS chậm, Worker vừa tạo xong thì mất kết nối | Không tự đổi MX khi chưa duyệt, thử lại dùng tài nguyên cũ, khôi phục được trạng thái ban đầu |
| D2 | Workers Free, Workers Paid thiếu miền gửi, Paid đủ điều kiện, một miền nhận được nhưng không gửi được | Thiết lập và thông báo giá chính xác. Chỉ cho gửi thử đúng phạm vi, không báo sẵn sàng sai |
| S1 | Bấm hai lần, phản hồi bị mất sau khi bên gửi chấp nhận, một lệnh được giao lặp | Một mã lệnh, một lượt, không tự phát thư thứ hai. Có kết quả hoặc trạng thái cần đối soát |
| S2 | Nhiều người nhận gồm Bcc, một đích bị trả, một đích giao thành công, một khiếu nại | Hiện đúng từng kết quả, chặn đúng đích, Bcc không lộ. Thử lại không gửi lại cho người đã nhận |
| A1 | Hai workspace, ba vai trò, đổi workspace giữa lúc tải thư, thu hồi thành viên trong khi có phiên | Không hiển thị dữ liệu, nháp, file, thông báo hoặc quyền từ phạm vi cũ. Backend từ chối tác vụ không được cấp |
| R1 | Khôi phục DB, thư và tệp tại mốc đã chọn, phát lại hàng đợi trong môi trường đóng | Khớp manifest và quyền, không thất lạc thư đã cam kết lưu, không gửi thư thật, có số đo phục hồi |
| U1 | Các cỡ màn hình mục 7, ngắt mạng giữa lúc soạn, luồng từ mua đến trả lời | Không chồng lớp, giữ nội dung, không nhầm địa chỉ, trở về đúng bước. Đo đạt mục tiêu người dùng |

### Trình tự phát hành và quay lui

- [CI](../.github/workflows/ci.yml) chỉ triển khai production khi chạy thủ công trên `main` với `deploy_production=true`. Việc đẩy mã lên main chỉ kích hoạt kiểm tra. Trước phát hành cần xác nhận môi trường, quyền phê duyệt và bản đã triển khai. Tách thay đổi schema khỏi chuyển luồng ghi. Thêm trường tương thích ngược, điền dữ liệu theo lô, so khớp, rồi chuyển đọc. Chưa xóa cột cũ trong cùng đợt.
- Triển khai máy chủ hỗ trợ hai phiên bản trước, sau đó Worker khách thử nghiệm rồi giao diện. Chạy đối chiếu quyền ở chế độ chỉ đọc. Không gọi nhà cung cấp gửi hoặc thanh toán hai lần để so sánh.
- Chỉ mở thử nội bộ khi kiểm thử liên quan đạt. Sau toàn bộ P0 và các tiêu chí liên quan đạt, mở lần lượt nhóm khách tự nguyện, 5%, 25%, 100% nếu đủ mẫu. Mỗi đợt theo dõi tối thiểu 24 giờ và đủ giao dịch nhận, gửi, gia hạn. Đợt nhỏ ít giao dịch cần kéo dài.
- Khi có sai quyền, sai tiền, thất lạc thư hoặc gửi lặp, dừng mở rộng và ngắt tác vụ liên quan. Quay về phiên bản tương thích dữ liệu, giữ sổ sự kiện mới, đối soát lệnh dở trước mở lại. Không khôi phục đè DB cũ làm mất giao dịch vừa phát sinh. Hoàn tác DNS riêng theo xác nhận chủ miền.

**Điều kiện cho phép mở bán.** P0-01 đến P0-05 có bằng chứng đạt B1, B3, Q1–Q3, D1–D2, S1–S2, A1 và R1. U1 đạt trên thiết bị thật cho phần phát hành. Có người chịu trách nhiệm thanh toán, hỗ trợ và vận hành, lịch trực, cảnh báo và hướng dẫn quay lui. Gói TEAM và AGENCY cần thêm nghiệm thu phân trang, đúng giới hạn và quyền nhóm. Nếu một điều kiện chưa đạt, giữ phạm vi thử nghiệm phù hợp.

## 10. Bằng chứng kiểm thử và cách tái hiện

Kiểm tra trên bản làm việc dùng Node 25.9.0, pnpm 10.33.2, Chrome và Miniflare cục bộ. CI dùng Node 24, cần xác nhận lại trên CI. Các ca thử không dùng API thanh toán thật, chuyển DNS hoặc gửi mail thật.

| Hạng mục | Kết quả cục bộ |
| --- | --- |
| Kiểm tra tĩnh | TypeScript, ESLint, kiểm tra hợp đồng CSS, build web, đóng gói Worker bằng Wrangler dry-run và `git diff --check` đều đạt |
| Web | 141/141 ca Vitest. Toàn bộ 73/73 ca Playwright đạt, gồm 44 ca máy tính và 29 ca điện thoại giả lập. Bao gồm lớp phủ, tiếng Việt, REVIEW và gửi bằng dữ liệu giả |
| Đo bố cục | Dữ liệu BYOC tiếng Việt, kiểm tra chiều rộng tài liệu ở 320, 375, 390 và 412 px trong danh sách và màn đọc. Không tràn ngang toàn trang. Nút Gửi trong khung 320 × 640. Chưa thử bàn phím mềm, trình đọc màn hình hoặc Safari thật |
| Worker | Lượt chạy toàn bộ sau khi cập nhật mô phỏng đạt 723/723 ca trong 72 tệp, mất 485 giây |
| Hồi quy đã thêm | [BYOC](../apps/worker/test/integration/v6-phase2-backend.test.ts) giữ lượt 49/50, tạo đồng thời khi có 249/250 bí danh, trùng bí danh PAUSED, kiểm tra người nhận và tiêu đề. [Billing](../apps/worker/test/integration/v5-security-billing.test.ts) xác nhận giữ PRO đến sự kiện đổi TEAM. [Mailbox](../apps/web/e2e/v6-overhaul.spec.ts) kiểm tra khung đọc, danh sách, chọn nhiều, miền gửi và thu nhỏ cửa sổ |

Thực hiện trong bản sao riêng với dữ liệu phát triển trống. Tác vụ Playwright dùng Worker cục bộ trên cổng 8787 và tạo dữ liệu mẫu D1/R2. Chỉ đặt `PLAYWRIGHT_CHANNEL=chrome` khi máy có Chrome. Các lệnh không yêu cầu triển khai.

```sh
pnpm build:sovereign
pnpm typecheck && pnpm lint && pnpm check:css
pnpm --filter @mailvault/worker exec vitest run --testTimeout=60000 --hookTimeout=90000
pnpm build:web && pnpm --filter @mailvault/web test
cd apps/web
PLAYWRIGHT_CHANNEL=chrome pnpm exec playwright test --timeout=75000
```

**Tài liệu vận hành đi kèm** — [Hướng dẫn xử lý sự cố hiện có](./OPS-RUNBOOK.md), [khởi tạo hạ tầng](./INFRA-BOOTSTRAP-GUIDE.md), [bảo đảm giao dịch D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/), [giới hạn Email Service](https://developers.cloudflare.com/email-service/platform/limits/) và [đối chiếu nhà cung cấp](./PORTABILITY-PLAN.md). Các thao tác vận hành từ xa cần kế hoạch thay đổi đã được duyệt.
