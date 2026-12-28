---
title: "MailVault — Cổng IMAP/SMTP (thêm alias vào Gmail, Outlook, Apple Mail)"
subtitle: "Spec kỹ thuật v1 · PR #56 · 28/12/2026"
lang: vi
---

# Tóm tắt cho chủ sở hữu

**Mục tiêu.** Mỗi địa chỉ (alias) MailVault có thể được thêm vào ứng dụng Gmail, Outlook, Apple Mail, Thunderbird… như một hộp thư IMAP bình thường: đọc thư, gắn sao, chuyển thư mục, xoá, gửi thư bằng chính alias đó, và nhận thông báo thư mới.

**Vì sao cần.** Gmail trên web sẽ ngừng "Kiểm tra thư từ tài khoản khác" (POP) từ tháng 1/2027. Ứng dụng Gmail/Outlook trên điện thoại vẫn hỗ trợ IMAP, và Gmail "Gửi thư dưới dạng" (SMTP) vẫn giữ. IMAP là con đường bền vững còn lại.

**Cách làm.** Cloudflare Workers không nhận được kết nối TCP từ ngoài vào (Spectrum cho Worker cần gói Pro và chỉ một cổng/zone), nên một dịch vụ nhỏ chạy trên VPS GreenCloud Hà Nội nói IMAP/SMTP với ứng dụng thư, còn mọi dữ liệu vẫn nằm ở MailVault (D1 + R2). VPS **không lưu thư** — mất VPS thì dựng lại trong vài phút, không mất gì.

**Trạng thái hôm nay (28/12/2026).**

| Hạng mục | Trạng thái |
| --- | --- |
| Spec này | Xong (`docs/imap-gateway/SPEC.md` trong PR, bản PDF kèm theo) |
| Worker: migration `0050`, API `/gw/v1/*`, mật khẩu ứng dụng `/api/gateway/*` | Xong trong PR #56 (draft), test xanh. **Chưa deploy production.** |
| Dịch vụ cổng `apps/mail-gateway` (IMAP 993/143, SMTP 465/587) | Xong, 16 unit test + 8 test end-to-end với Worker thật (wrangler dev), imapflow và nodemailer |
| Giao diện: Cài đặt › Tài khoản & bảo mật › "Thêm vào Gmail, Outlook, Apple Mail" | Xong (tạo/thu hồi mật khẩu, thông số máy chủ, hướng dẫn, tải hồ sơ iPhone, lịch sử đăng nhập) |
| VPS `vps01` (103.199.19.144) | **Đã cài**, chứng chỉ Let's Encrypt cho `imap.tungjp.store` + `smtp.tungjp.store`, đang ở chế độ **disabled** (trang trạng thái: https://imap.tungjp.store/) |
| DNS | Đã tạo A/AAAA DNS-only cho `imap.tungjp.store`, `smtp.tungjp.store` |

**Việc cần anh duyệt để chạy thật** (chi tiết §15):

1. Merge PR #56 → CI tự áp migration `0050_imap_gateway.sql` lên D1 production và deploy Worker. *(Thao tác production, cần anh đồng ý.)*
2. Đặt secret `GATEWAY_SHARED_SECRET` (và tuỳ chọn `GATEWAY_PASSWORD_PEPPER`) cho Worker, gắn custom domain `mvgw.tungjp.store` vào Worker và **không** đặt Cloudflare Access trước nó.
3. Bật cổng trên VPS (`GW_MODE=live`) — Hark làm được ngay sau bước 1–2.
4. (Tuỳ chọn) Đổi PTR của IPv4 từ `mail.logivn.com` sang `smtp.tungjp.store`.

**Giới hạn nên biết.** Thông báo đẩy tức thì phụ thuộc ứng dụng: Mail trên Mac, Thunderbird, Outlook desktop dùng IMAP IDLE (gần như tức thì); Outlook di động đồng bộ qua máy chủ Microsoft (vài phút); Gmail và Apple Mail trên iPhone kiểm tra theo chu kỳ (15 phút/30 phút/thủ công) vì Apple/Google không cho push với tài khoản IMAP bên ngoài. Muốn báo tức thì trên điện thoại vẫn nên giữ thông báo đẩy của MailVault.

**Chi phí.** VPS đã có sẵn (4 vCPU/8 GB, dùng chưa tới 5%). Phía Cloudflare: thêm khoảng 6.000 request/ngày cho việc hỏi "có gì mới" (15 s/lần) cộng vài request cho mỗi thao tác của ứng dụng thư, vài trăm–vài nghìn dòng D1 cho mỗi lần đồng bộ hộp thư — nằm gọn trong gói Workers hiện tại. Chứng chỉ Let's Encrypt miễn phí.

---

# 1. Phạm vi

**Trong v1**

- IMAP4rev1 qua TLS (993 implicit TLS, 143 + STARTTLS bắt buộc trước đăng nhập), đủ cho Gmail app, Outlook (di động + desktop), Apple Mail (iOS/macOS), Thunderbird.
- SMTP submission (465 implicit TLS, 587 + STARTTLS bắt buộc), chỉ cho người đã đăng nhập, chỉ gửi bằng đúng alias đã đăng nhập.
- Mật khẩu ứng dụng theo từng alias, băm khi lưu, hiện một lần, thu hồi được, có phạm vi `imap`/`smtp`.
- Đồng bộ cờ hai chiều với MailVault: đã đọc ⇄ `\Seen`, gắn sao ⇄ `\Flagged`.
- Thư mục: INBOX, Sent, Archive, Trash, Junk, và `Labels/<nhãn>`. Thư đang chờ ở Sàng lọc (Screener) không hiện.
- Thông báo: IMAP IDLE, được Worker đẩy qua WebSocket (MailboxHub) + hỏi định kỳ.
- Bảo mật: TLS ≥ 1.2, khoá tạm khi đoán mật khẩu, fail2ban, nhật ký đăng nhập, ký HMAC giữa VPS và Worker.
- Vận hành: systemd, trang trạng thái, tự gia hạn chứng chỉ, triển khai/rollback một lệnh.

**Ngoài v1 (để sau)**

- Thư mục Drafts trên máy chủ (ứng dụng giữ nháp trên máy; tạo "Drafts" bị từ chối có lời giải thích).
- CONDSTORE/QRESYNC, NOTIFY, COMPRESS, BINARY, SORT/THREAD.
- Một mật khẩu cho *tất cả* alias (v1: mỗi mật khẩu một alias — đúng yêu cầu "tài khoản alias").
- Xoá vĩnh viễn qua IMAP (mặc định tắt, xem §6.5).

# 2. Kiến trúc

```
 Gmail / Outlook / Apple Mail / Thunderbird
        │  IMAPS 993 · IMAP+STARTTLS 143 · SMTPS 465 · Submission+STARTTLS 587
        ▼
 ┌──────────────────────────── VPS vps01 (GreenCloud Hà Nội, Ubuntu 24.04) ───────────────────────────┐
 │ mail-gateway (Node 22, systemd, user mvgw, không ghi đĩa)                                         │
 │  ├─ IMAP engine (src/imap/*)   ├─ SMTP (smtp-server)   ├─ cache RAM thư gốc (LRU 512 MB)          │
 │  ├─ ChangeWatcher: WebSocket /gw/v1/live + poll /gw/v1/changes mỗi 15 s                            │
 │  └─ trang trạng thái https://imap.tungjp.store/ (+ autoconfig/autodiscover XML)                    │
 └───────────────────────────────────────────────┬────────────────────────────────────────────────────┘
                                                 │ HTTPS, mỗi request ký HMAC-SHA256 + chống phát lại
                                                 ▼
 ┌──────────────── Cloudflare Worker mail-vault · host riêng mvgw.tungjp.store (không Access) ────────┐
 │ /gw/v1/*  → gateway/app-passwords.ts · gateway/mailbox.ts · gateway/submit.ts                      │
 │ D1: imap_mailboxes, imap_uids, imap_message_flags, gateway_app_passwords, gateway_auth_events …   │
 │ R2: thư gốc .eml (đọc trực tiếp)   ·   Email Sending (gửi + ký DKIM)   ·   MailboxHub (DO)          │
 └────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

**Nguyên tắc.**

1. *Stateless gateway*: VPS chỉ giữ trạng thái của từng kết nối (bảng số thứ tự ↔ UID của hộp thư đang mở — bắt buộc theo IMAP) và cache RAM. UID, UIDVALIDITY, cờ, mật khẩu đều ở D1.
2. *Một nguồn sự thật*: thư mục IMAP là "góc nhìn" trên bảng `messages`, không phải bản sao. Hành động IMAP gọi đúng các hàm MailVault web đang dùng (`setFlag`, `moveMessagesToTrash`, `setMessagesSpam`, `requestMessagesDeletion`, nhãn…), nên web và điện thoại luôn khớp.
3. *Gửi đi một đường*: SMTP không tự gửi ra Internet; thư được chuyển cho `sendOutbound` của Worker (Email Sending của Cloudflare ký DKIM, lưu bản Đã gửi, áp danh sách chặn và hạn mức ngày).

**Vì sao không dùng Cloudflare Access cho API cổng.** Access trả trang đăng nhập cho client không phải trình duyệt; service token của Access không có email nên `verifyAccessIdentity` hiện tại coi là chưa xác thực. Vì vậy API cổng nằm trên **host riêng** `mvgw.tungjp.store` giống cách cổng mã khách hàng `code.tungjp.store` đang làm: host đó chỉ trả lời `/gw/v1/*`, mọi đường khác 404; các host khác trả 404 cho `/gw/*` khi `GATEWAY_ORIGIN` đã đặt.

# 3. Giao thức hỗ trợ

## 3.1 IMAP

| Nhóm | Hỗ trợ |
| --- | --- |
| Lệnh cơ bản | CAPABILITY, NOOP, LOGOUT, ID, ENABLE, NAMESPACE, CHECK |
| Đăng nhập | LOGIN, AUTHENTICATE PLAIN (có SASL-IR), AUTHENTICATE LOGIN. Trên 143 trước STARTTLS: `LOGINDISABLED`, LOGIN trả `NO [PRIVACYREQUIRED]` |
| Thư mục | LIST/LSUB/XLIST (kể cả `LIST (SPECIAL-USE)` và `RETURN (SPECIAL-USE)`), STATUS, SELECT, EXAMINE, CREATE (= tạo nhãn), SUBSCRIBE/UNSUBSCRIBE (OK), DELETE/RENAME (từ chối, quản lý nhãn trên web), CLOSE, UNSELECT |
| Thư | FETCH/UID FETCH (UID, FLAGS, INTERNALDATE, RFC822.SIZE, ENVELOPE, BODYSTRUCTURE, BODY, BODY[…]/BODY.PEEK[…] với HEADER, HEADER.FIELDS(.NOT), TEXT, MIME, số phần, <partial>; RFC822, RFC822.HEADER, RFC822.TEXT; macro ALL/FAST/FULL), STORE/UID STORE (FLAGS, +FLAGS, −FLAGS, .SILENT), SEARCH/UID SEARCH, COPY/UID COPY, MOVE/UID MOVE, EXPUNGE/UID EXPUNGE, APPEND (xem §6.6), IDLE |
| Mở rộng | `IMAP4rev1 LITERAL+ SASL-IR ID ENABLE IDLE NAMESPACE UIDPLUS MOVE SPECIAL-USE UNSELECT CHILDREN` + `AUTH=PLAIN AUTH=LOGIN` (chỉ sau TLS) |
| Tên thư mục | Modified UTF-7 (RFC 3501 §5.1.3), nên nhãn tiếng Việt như "Hóa đơn" hiển thị đúng |

Ràng buộc RFC được giữ: không gửi EXPUNGE không yêu cầu trong lúc trả lời FETCH/STORE/SEARCH (dạng số thứ tự) — thư bị xoá ở nơi khác được giữ "bóng" đến lệnh an toàn kế tiếp (NOOP, IDLE, lệnh UID…); UID tăng dần, không tái sử dụng; COPYUID/UIDPLUS trả đúng ánh xạ.

## 3.2 SMTP

- 465: TLS ngay từ đầu. 587: STARTTLS bắt buộc trước AUTH (`allowInsecureAuth=false`).
- AUTH PLAIN/LOGIN bằng mật khẩu ứng dụng có phạm vi `smtp`.
- `MAIL FROM` và header `From:` **đều phải** là alias đã đăng nhập; sai → 550.
- Người nhận: To/Cc lấy theo header giao với envelope; còn lại trong envelope = Bcc (không lộ trong header). Không có To → 554 (MailVault cần ít nhất một người To).
- Kích thước tối đa 20 MB (`MAX_MESSAGE_BYTES`), tối đa 50 người nhận/thư, 60 thư/giờ/alias ở cổng + hạn mức ngày của Worker (`MAX_SENDS_PER_DAY`).
- Chống gửi trùng: khoá idempotency = SHA-256 của nội dung + alias, nên client gửi lại khi mất phản hồi không tạo hai thư.
- Mã lỗi: alias không gửi được/đang tắt/danh sách chặn → 550; quá lớn → 552; hết hạn mức → 451; Worker không tới được → 451/454 (client tự thử lại).

# 4. Ánh xạ thư mục

| IMAP | SPECIAL-USE | Điều kiện trên `messages` (luôn kèm `alias_id = alias đăng nhập`, chưa bị xoá, `ingest_status` = COMMITTED) |
| --- | --- | --- |
| `INBOX` | — | `direction='IN'`, `archived=0`, chưa vào Thùng rác, không spam, không đang hoãn (snooze), không bị Sàng lọc giữ |
| `Sent` | `\Sent` | `direction='OUT'`, chưa vào Thùng rác |
| `Archive` | `\Archive` | `direction='IN'`, `archived=1` ("Đã lưu"), chưa vào Thùng rác, không spam |
| `Trash` | `\Trash` | `trashed_at IS NOT NULL` (Thùng rác 30 ngày) |
| `Junk` | `\Junk` | `is_spam=1`, chưa vào Thùng rác |
| `Labels/<tên>` | — | có nhãn đó, chưa vào Thùng rác, không spam (giống Gmail: thư vừa ở INBOX/Archive vừa ở nhãn) |

`Labels` là thư mục cha `\Noselect \HasChildren`. Sàng lọc: nếu cột `messages.screener_state` tồn tại (migration 0041 ở nhánh screener), thư `pending` bị loại khỏi INBOX/Archive/nhãn; cổng dò cột này lúc chạy nên không phụ thuộc thứ tự merge.

**Hành động → MailVault**

| Thao tác trong ứng dụng | Kết quả trong MailVault |
| --- | --- |
| Đọc thư (BODY[] không PEEK) / đánh dấu đã đọc | `is_read=1` |
| Gắn cờ | `starred=1` |
| Trả lời/chuyển tiếp (`\Answered`, `$Forwarded`) | lưu ở `imap_message_flags`, mọi thiết bị đều thấy |
| Chuyển vào Archive | `archived=1` (bỏ spam, khôi phục khỏi Thùng rác nếu cần) |
| Chuyển về INBOX | `archived=0`, bỏ spam, khôi phục |
| Chuyển vào Trash / xoá (`\Deleted` + EXPUNGE ở thư mục thường) | vào Thùng rác 30 ngày (hoàn tác được) |
| Chuyển vào Junk | `is_spam=1` |
| Sao chép vào `Labels/X` | gắn nhãn X |
| Chuyển từ INBOX vào `Labels/X` | gắn nhãn + lưu trữ (kiểu Gmail) |
| Chuyển từ `Labels/X` sang chỗ khác / EXPUNGE trong nhãn | gỡ nhãn X |
| Thư đã nhận → `Sent`, thư đã gửi → INBOX/Archive/Junk | từ chối `NO [CANNOT]` |

# 5. UID và UIDVALIDITY

Bảng `imap_mailboxes(alias_id, mailbox_key, uidvalidity, uidnext, synced_seq, …)` và `imap_uids(alias_id, mailbox_key, uid, message_id)`; `mailbox_key` là `INBOX|Sent|Archive|Trash|Junk|label:<labels.id>` (theo id nhãn nên đổi tên nhãn không đổi UID).

- **UIDVALIDITY** cố định khi dòng hộp thư được tạo (số giây kể từ 2020, khác 0, 32-bit). Chỉ đổi nếu dòng bị xoá (ví dụ xoá nhãn rồi tạo lại = id mới = hộp thư mới).
- **Đối chiếu (reconcile)** trong một D1 batch (một giao dịch): xoá dòng của thư đã rời thư mục; thêm dòng cho thư mới vào với UID = `uidnext + ROW_NUMBER() OVER (ORDER BY received_at, id) − 1`; cập nhật `uidnext = max(uidnext, MAX(uid)+1)`. `uidnext` chỉ tăng ⇒ UID không bao giờ tái sử dụng; thư quay lại thư mục nhận UID mới lớn hơn — đúng chuẩn.
- **Rẻ khi không có gì đổi**: mọi thay đổi trong MailVault đã ghi `sync_log` (cờ, chuyển, thư đến, xoá). Con trỏ toàn cục = `sqlite_sequence` của `sync_log` (dự phòng `MAX(seq)`). Nếu con trỏ chưa đổi và lần đối chiếu cuối < 5 phút thì bỏ qua (1 lệnh đọc). Cứ 5 phút ép đối chiếu đầy đủ để bắt các đường ghi không qua `sync_log`.
- `ON DELETE CASCADE` từ `messages` sang `imap_uids`/`imap_message_flags`; từ `aliases` sang mọi bảng cổng.
- Va chạm đồng thời: INSERT OR IGNORE trên cả khoá (uid) lẫn (message_id) + D1 tuần tự hoá ghi ⇒ không trùng UID.

# 6. Cờ, tìm kiếm, xoá, APPEND

## 6.1 Cờ

Bitmask: 1 `\Seen` (= `is_read`), 2 `\Flagged` (= `starred`), 4 `\Answered`, 8 `$Forwarded`, 16 `\Draft`, 32 `\Deleted` (4–32 trong `imap_message_flags`). PERMANENTFLAGS = cả sáu (EXAMINE: rỗng). Từ khoá tuỳ ý không được lưu. Thay đổi chỉ có cờ phụ vẫn bump `sync_log` để thiết bị khác thấy.

## 6.2 Thay đổi từ nơi khác

Mỗi phiên lưu `lastSeq`. Khi con trỏ toàn cục khác `lastSeq` (sau lệnh, khi NOOP, hoặc trong IDLE khi watcher báo), cổng gọi `/mailbox/select` và so sánh: thư mất → `* n EXPUNGE` (nếu được phép), cờ đổi → `* n FETCH (UID u FLAGS (…))`, thư mới → `* N EXISTS`.

## 6.3 SEARCH

Cổng dịch cú pháp IMAP thành cây JSON (số thứ tự → khoảng UID), Worker biên dịch sang SQL có tham số: ALL, (UN)SEEN/ANSWERED/DELETED/DRAFT/FLAGGED, NEW/OLD/RECENT, BEFORE/ON/SINCE, SENTBEFORE/SENTON/SENTSINCE, FROM/TO/CC/SUBJECT (LIKE có escape), BODY/TEXT (FTS5 `messages_fts` + preview), HEADER (Message-ID, Subject, From, To, Cc, In-Reply-To, References), LARGER/SMALLER, UID, tập số thứ tự, NOT, OR, nhóm ngoặc; `CHARSET` bỏ qua (UTF-8). Độ sâu tối đa 32, tối đa 500 khoảng UID.

## 6.4 EXPUNGE

- Thư mục thường: thư `\Deleted` → Thùng rác (hoàn tác được 30 ngày), xoá cờ `\Deleted`.
- Nhãn: gỡ nhãn.
- **Trash**: mặc định **từ chối** `NO [CANNOT]` — xoá vĩnh viễn trên web cần passkey (step-up), cổng không được là đường vòng qua bước đó. Thùng rác vẫn tự dọn sau 30 ngày. Bật được bằng biến `GATEWAY_ALLOW_PURGE=true` (khi đó dùng `requestMessagesDeletion` — xoá bền vững như web).

## 6.5 APPEND

- Vào `Sent`: trả OK và bỏ bản sao — MailVault đã lưu bản Đã gửi khi SMTP gửi đi (tránh trùng trong Đã gửi khi Apple Mail/Thunderbird tự APPEND).
- Thư mục khác: `NO [CANNOT]` (thư chỉ vào MailVault bằng đường nhận hoặc gửi).
- `CREATE Drafts/Notes/Templates/Outbox`: từ chối có giải thích; ứng dụng giữ nháp trên máy.

# 7. Mật khẩu ứng dụng

- **Định dạng**: 16 chữ thường a–z, hiển thị `abcd efgh ijkl mnop` (giống mật khẩu ứng dụng Google — người dùng quen), ≈ 2⁷⁵ khả năng, sinh bằng CSPRNG với rejection sampling. Khoảng trắng/gạch/hoa-thường được bỏ qua khi nhập.
- **Lưu trữ**: `secret_hash = HMAC-SHA256(pepper, salt ‖ password)`, salt 128-bit mỗi dòng, `hint` = 4 ký tự cuối. Với bí mật ngẫu nhiên 75 bit, hàm băm nhanh có khoá là đúng (KDF chậm chỉ cần cho mật khẩu người tự đặt) và giữ đăng nhập trong ngân sách CPU của Worker. `GATEWAY_PASSWORD_PEPPER` (tuỳ chọn): lộ bản export D1 vẫn không thử đoán offline được. Đổi pepper = vô hiệu mọi mật khẩu.
- **Hiện một lần**: chỉ phản hồi `POST /api/gateway/app-passwords` chứa mật khẩu; danh sách chỉ có `hint`.
- **Thu hồi**: `DELETE /api/gateway/app-passwords/:id` đặt `revoked_at`; mọi request của cổng mang `aliasId + passwordId` và Worker kiểm tra lại mỗi lần ⇒ thiết bị bị ngắt ở **lệnh kế tiếp** (`* BYE [AUTHENTICATIONFAILED]`), không phải lần đăng nhập sau.
- **Phạm vi**: `imap`, `smtp` (mặc định cả hai). Alias bị tắt ⇒ đăng nhập thất bại `inactive`.
- **Nơi tạo**: Cài đặt › Tài khoản & bảo mật › "Thêm vào Gmail, Outlook, Apple Mail": chọn địa chỉ + tên thiết bị → mật khẩu hiện trong khung vàng (nút Chép, Tải hồ sơ cho iPhone/iPad/Mac `.mobileconfig` điền sẵn máy chủ + mật khẩu, tạo ngay trên trình duyệt, không qua máy chủ).

# 8. API cổng (Worker)

Tất cả `POST` JSON trừ ghi chú; host `GATEWAY_ORIGIN`; đều ký HMAC.

| Đường | Việc |
| --- | --- |
| `GET /gw/v1/health` | `{ok, version, seq, purge}` |
| `GET /gw/v1/changes` | `{seq}` — con trỏ thay đổi toàn cục (poll 15 s) |
| `GET /gw/v1/live` | WebSocket tới MailboxHub; nhận `new-mail` ngay khi thư được commit |
| `/gw/v1/auth` | `{username, password, proto, remoteIp, client}` → `{ok, identity{aliasId, address, passwordId, scopes…}}` hoặc 401 `{outcome}` |
| `/gw/v1/mailboxes` | danh sách thư mục + `uidvalidity, uidnext, messages, unseen` (đối chiếu nếu cần) |
| `/gw/v1/mailbox/select` | đối chiếu + toàn bộ `[uid, flags]` |
| `/gw/v1/mailbox/create` | tạo nhãn |
| `/gw/v1/messages/meta` | `uid, id, size, internalDate, flags` (≤ 5000 UID/lần) |
| `/gw/v1/messages/raw` | thư gốc từ R2 (`message/rfc822`, stream), chỉ khi UID thuộc thư mục của alias |
| `/gw/v1/messages/store` | thêm/bớt/đặt cờ |
| `/gw/v1/messages/copy` | COPY/MOVE → `{uidvalidity, mapping[[src,dst]]}` |
| `/gw/v1/messages/expunge` | EXPUNGE / UID EXPUNGE |
| `/gw/v1/messages/search` | cây tìm kiếm → UID |
| `POST /gw/v1/submit?aliasId&passwordId&mailFrom&rcpt…` | thân = thư MIME; trả `{ok, messageId}` hoặc 422 `{smtpCode, code, message}` |

**Chữ ký**: header `X-MV-GW-Timestamp` (giây, lệch ≤ 300 s), `X-MV-GW-Nonce` (16–64 ký tự), `X-MV-GW-Signature = hex HMAC-SHA256(secret, METHOD⏎PATH⏎QUERY-đã-sắp-xếp⏎TS⏎NONCE⏎sha256(body))`; WebSocket dùng `gw_ts/gw_nonce/gw_sig` trên query. Hai secret song song (`GATEWAY_SHARED_SECRET`, `_NEXT`) để xoay vòng không gián đoạn. Request thay đổi dữ liệu ghi nonce vào `gateway_nonces` (phát lại → 409), cron hằng giờ dọn. Tuỳ chọn `GATEWAY_ALLOWED_IPS` (IPv4 + IPv6 của VPS) so với `CF-Connecting-IP`. Không cấu hình secret ⇒ 503 `GATEWAY_DISABLED` (an toàn khi deploy trước).

**API quản trị** (sau Cloudflare Access + CSRF như mọi route chủ): `GET /api/gateway/setup`, `GET|POST /api/gateway/app-passwords`, `DELETE /api/gateway/app-passwords/:id`, `GET /api/gateway/audit`.

# 9. Thông báo thư mới

1. Thư đến → hàng đợi ingest commit → `notifyNewMail` → MailboxHub phát `new-mail` cho mọi socket, gồm socket của cổng (`/gw/v1/live`).
2. Cổng hỏi ngay `/gw/v1/changes`, con trỏ tăng ⇒ phát sự kiện `change` ⇒ mọi phiên đang IDLE đồng bộ và gửi `* N EXISTS`.
3. Thay đổi từ web (đọc, gắn sao, chuyển) không qua hub ⇒ được bắt bởi poll 15 s (cấu hình `GW_POLL_INTERVAL_MS`).
4. IDLE gửi `* OK Still here` mỗi 4 phút để NAT không cắt; phiên tự đăng xuất sau 30 phút không hoạt động (RFC ≥ 30 phút).

**Hành vi theo ứng dụng (thực tế cần biết)**

| Ứng dụng | Cách lấy thư mới |
| --- | --- |
| Apple Mail macOS, Thunderbird, Outlook Windows/Mac, K-9/FairEmail | IMAP IDLE — vài giây |
| Outlook iOS/Android | Máy chủ Microsoft kết nối IMAP thay cho điện thoại rồi đẩy thông báo — thường 1–5 phút |
| Gmail iOS/Android (tài khoản IMAP) | Đồng bộ theo chu kỳ của Gmail (thường ~15 phút, có lúc nhanh hơn khi mở app) |
| Apple Mail iOS/iPadOS | Không push với IMAP ngoài; "Tìm nạp dữ liệu mới" 15/30/60 phút hoặc thủ công; IDLE chỉ khi app đang mở |

Push iOS thật cho IMAP ngoài cần `XAPPLEPUSHSERVICE` với chứng chỉ của macOS Server (đã ngừng) — không làm. Giải pháp tức thì trên điện thoại: thông báo đẩy sẵn có của MailVault (PWA/Web Push).

# 10. TLS, tên miền, cấu hình tự động

- **Host**: `imap.tungjp.store`, `smtp.tungjp.store` → A `103.199.19.144`, AAAA `2404:fbc0:0:21ba::a`, **DNS-only (mây xám)**, TTL 300. *Đã tạo.*
- **Chứng chỉ**: một chứng chỉ Let's Encrypt cho cả hai tên (certbot `--standalone`, HTTP-01 trên cổng 80). Hết hạn 28/3/2027, `certbot.timer` tự gia hạn; deploy hook chép sang `/etc/mail-gateway/tls` (root:mvgw 0640) và `systemctl reload` (SIGHUP: kết nối mới dùng chứng chỉ mới, kết nối cũ giữ nguyên). Không cần đặt token Cloudflare trên VPS.
- **TLS**: tối thiểu TLS 1.2 trên mọi cổng (thực tế bắt tay TLS 1.3, chuỗi ISRG hợp lệ).
- **Host API**: `mvgw.tungjp.store` = custom domain của Worker (proxied), không Access.
- **Cấu hình tự động** (đã có sẵn trên trang trạng thái của cổng):
  - Thunderbird/Android: `https://imap.tungjp.store/mail/config-v1.1.xml` và `/.well-known/autoconfig/mail/config-v1.1.xml`.
  - Outlook desktop: `POST https://imap.tungjp.store/autodiscover/autodiscover.xml`.
  - Apple: hồ sơ `.mobileconfig` tạo trong giao diện.
  - Bản ghi SRV đề xuất cho **mỗi tên miền alias** `<d>` (RFC 6186/8314, tuỳ chọn, chưa tạo):
    `_imaps._tcp.<d> SRV 0 1 993 imap.tungjp.store.` · `_imap._tcp.<d> SRV 0 1 143 imap.tungjp.store.` · `_submissions._tcp.<d> SRV 0 1 465 smtp.tungjp.store.` · `_submission._tcp.<d> SRV 0 1 587 smtp.tungjp.store.`
    (`autoconfig.<d>` CNAME cần thêm chứng chỉ cho từng tên — để v1.1.)
- **PTR**: VPS không gửi thư ra Internet (thư đi qua Cloudflare Email Sending), nên PTR không ảnh hưởng khả năng giao thư; đề xuất đặt `smtp.tungjp.store` cho IPv4 (và IPv6 nếu panel cho) để khớp xuôi–ngược.

# 11. Bảo mật

| Mối đe doạ | Biện pháp |
| --- | --- |
| Nghe lén | Chỉ TLS ≥ 1.2; cổng 143/587 bắt STARTTLS trước khi đăng nhập (`LOGINDISABLED`, `PRIVACYREQUIRED`, SMTP `allowInsecureAuth=false`) |
| Đoán mật khẩu | 2⁷⁵ khả năng; Worker khoá tên đăng nhập sau 10 lần sai/15 phút và IP sau 20 lần; cổng chặn IP sau 10 lần (15 phút) + trễ tăng dần tới 5 s; fail2ban cấm IP 1 giờ (tăng dần tới 1 tuần) theo dòng `MVGW_AUTH_FAIL` |
| Lộ mật khẩu | Băm có salt + pepper; hiện một lần; thu hồi có hiệu lực ngay; nhật ký cho biết thiết bị/IP/lần cuối |
| Giả mạo cổng gọi Worker | HMAC + timestamp + nonce dùng một lần + (tuỳ chọn) danh sách IP; host riêng chỉ trả `/gw/v1/*` |
| Gửi giả danh / relay mở | AUTH bắt buộc; MAIL FROM và From: phải là alias; `sendOutbound` kiểm tra alias ACTIVE + tên miền đã bật gửi; không bao giờ là MX |
| Truy cập chéo alias | Mọi truy vấn có `alias_id`; tải thư gốc chỉ khi UID thuộc thư mục của alias |
| Xoá phá hoại | EXPUNGE ở Trash bị từ chối mặc định; mọi xoá khác vào Thùng rác 30 ngày |
| Lộ dữ liệu trên VPS | Không lưu thư trên đĩa; systemd sandbox (`ProtectSystem=strict`, `NoNewPrivileges`, chỉ `CAP_NET_BIND_SERVICE`, `PrivateTmp`, …); log không chứa mật khẩu/tiêu đề/nội dung |
| Tràn tài nguyên | ≤ 30 kết nối/IP, ≤ 2000 tổng, dòng lệnh ≤ 64 KB, literal ≤ 21 MB, `MemoryMax=3G`, cache RAM giới hạn |
| Nhật ký | `gateway_auth_events` (giữ 90 ngày) — hiện trong Cài đặt; journald trên VPS |

Hardening để sau: yêu cầu passkey (step-up) khi tạo mật khẩu ứng dụng nếu đã đăng ký passkey; cảnh báo khi đăng nhập từ quốc gia mới.

# 12. Vận hành

- **Cài đặt**: `scripts/deploy-gateway.sh` (build + test → tar → scp → `deploy/install.sh` trên VPS). Release ở `/opt/mail-gateway/releases/<thời-gian>-<sha>`, `current` là symlink, giữ 5 bản. `--rollback` quay về bản trước; `--status` xem trạng thái.
- **systemd**: `mail-gateway.service` (user `mvgw`, Restart=always, reload = SIGHUP).
- **Cấu hình**: `/etc/mail-gateway/gateway.env` (root:mvgw 0640), tạo một lần ở chế độ `disabled`, không bị ghi đè khi cập nhật.
- **Sức khoẻ**: `http://127.0.0.1:8025/health` (JSON) và https://imap.tungjp.store/ (trang tiếng Việt): trạng thái ok/disabled/degraded, listener, hạn chứng chỉ, Worker API, WebSocket, số phiên, IP bị chặn, cache.
- **Log**: `journalctl -u mail-gateway -f` (JSON). **Cấm IP**: `fail2ban-client status mail-gateway`.
- **Cập nhật hệ điều hành**: unattended-upgrades (đã bật bởi baseline). Node 22 LTS từ NodeSource.
- **Sao lưu**: không cần — VPS không có dữ liệu. Dữ liệu cổng nằm trong D1, đã có backup tuần hiện tại.
- **Mất VPS**: dựng VPS mới, chạy `deploy-gateway.sh`, trỏ DNS → xong; ứng dụng thư không cần cài lại (UID nằm ở D1).

# 13. Hiệu năng & chi phí

- Mỗi lệnh IMAP thường = 1 request Worker (STATUS/LIST có cache 3–10 s; FETCH lấy metadata theo lô 1000 UID; thư gốc cache RAM 512 MB theo id thư, tải song song 6).
- Đồng bộ lần đầu một hộp thư 5.000 thư với Apple Mail (BODYSTRUCTURE cho tất cả) ≈ 5.000 lần đọc R2 qua Worker trong vài phút; các lần sau gần như chỉ còn poll.
- Poll 15 s = 5.760 request/ngày cho toàn bộ cổng (không phụ thuộc số thiết bị) + WebSocket một kết nối.
- D1: đối chiếu bỏ qua khi không có thay đổi; khi có, xử lý theo tập (2 câu SQL) chứ không theo từng thư.
- VPS 4 vCPU/8 GB: dư cho hàng trăm kết nối IDLE (mỗi phiên vài chục KB).

# 14. Kiểm thử

| Lớp | Nội dung | Nơi |
| --- | --- | --- |
| Worker integration (vitest + Miniflare D1/R2) | ký/phát lại/503/host isolation; mật khẩu hiện một lần, băm, đúng alias, thu hồi cắt phiên, phạm vi, khoá sau 10 lần + audit; danh sách thư mục, UID tăng không tái dùng, UIDVALIDITY cố định; raw chỉ cho UID hợp lệ; cờ ⇄ is_read/starred, `\Answered`; MOVE Archive/Trash, COPY nhãn, từ chối Sent; EXPUNGE → Trash, Trash từ chối xoá vĩnh viễn; SEARCH; SMTP gửi + vào Sent; From sai → 550 | `apps/worker/test/integration/gateway.test.ts` (17 test) |
| Gateway unit | tokenizer + literal/LITERAL+, quote, mUTF-7, sequence set, SEARCH parser, cờ/ngày, chữ ký khớp Worker, MIME tree, BODYSTRUCTURE, section byte-exact, ENVELOPE (nhóm, tên có dấu phẩy, mặc định sender/reply-to), LF trần | `apps/mail-gateway/test/unit/*` (16 test) |
| End-to-end | `wrangler dev` (D1/R2/queue/DO thật) + cổng + **imapflow** + **nodemailer**: trang sức khoẻ; sai mật khẩu & đăng nhập không TLS bị từ chối; STARTTLS 143; LIST special-use, FETCH envelope/bodystructure/source/part; cờ, SEARCH, MOVE; **IDLE nhận EXISTS khi thư mới đến qua email handler**; SMTP 465 gửi + 550 khi giả danh + STARTTLS 587; thu hồi cắt phiên | `apps/mail-gateway/test/integration/e2e.test.ts` (8 test, chạy trong CI) |
| Thủ công trước go-live | Gmail Android/iOS, Outlook iOS/Android, Apple Mail iOS (hồ sơ), Mail macOS, Thunderbird: thêm tài khoản, đọc/gắn sao/chuyển/xoá, gửi + trả lời (kiểm tra luồng hội thoại), thư tiếng Việt + tệp đính kèm, đo độ trễ thông báo | danh sách trong §15 |

CI (`verify`) chạy toàn bộ: typecheck, lint, CSS contract, test Worker/web, Playwright, và 4 bước của cổng (npm ci, npm audit, unit, e2e).

# 15. Triển khai, go-live và rollback

**Đã làm (không đụng production Worker)**

1. DNS: `imap`/`smtp.tungjp.store` A + AAAA, DNS-only.
2. VPS: cài release, systemd, fail2ban jail, certbot + chứng chỉ, chế độ `disabled`. IMAP trả `* BYE [UNAVAILABLE] … not enabled yet`, SMTP trả `421`, trang https://imap.tungjp.store/ ghi "Đã cài đặt — chưa bật".

**Go-live (cần anh duyệt bước 1–2)**

1. **Merge PR #56** → job `deploy` tự `d1 migrations apply --remote` (tạo 6 bảng mới, chỉ thêm, không sửa bảng cũ) rồi deploy Worker. Ngay sau deploy, API cổng vẫn trả 503 vì chưa có secret — an toàn.
2. **Secret + host**:
   - `wrangler secret put GATEWAY_SHARED_SECRET` (giá trị `openssl rand -base64 48`; Hark tạo và đặt cùng giá trị trên VPS).
   - (khuyến nghị) `wrangler secret put GATEWAY_PASSWORD_PEPPER`.
   - Gắn custom domain `mvgw.tungjp.store` → Worker `mail-vault` (qua API như `code.tungjp.store`). Xác nhận **không có** Access application nào phủ `mvgw.tungjp.store` (token hiện tại không đọc được Access).
   - `wrangler.jsonc` đã có `GATEWAY_ORIGIN`, `GATEWAY_IMAP_HOST`, `GATEWAY_SMTP_HOST`, `GATEWAY_ALLOWED_IPS=103.199.19.144,2404:fbc0:0:21ba::a`.
3. **VPS**: sửa `/etc/mail-gateway/gateway.env`: `GW_MODE=live`, `GW_API_BASE=https://mvgw.tungjp.store`, `GW_SHARED_SECRET=<như trên>` → `systemctl restart mail-gateway` → trang trạng thái phải "Đang hoạt động", `workerApi.ok=true`, `push.websocket=true`.
4. Tạo mật khẩu ứng dụng cho một alias thử, thêm vào Gmail/Outlook/Apple Mail theo §14.
5. (Tuỳ chọn) PTR, SRV cho từng tên miền alias.

**Rollback**

- Tắt nhanh không cần deploy: VPS `GW_MODE=disabled` + restart (ứng dụng thư nhận BYE/421), hoặc xoá secret `GATEWAY_SHARED_SECRET` trên Worker (API trả 503).
- Bản cổng lỗi: `scripts/deploy-gateway.sh --rollback`.
- Worker: rollback phiên bản như thường lệ (workflow `rollback.yml`); migration 0050 chỉ thêm bảng, để nguyên không ảnh hưởng gì; nếu cần xoá hẳn: `DROP TABLE` 6 bảng `gateway_*`/`imap_*`.

**Va chạm migration**: `main` dừng ở 0040; nhánh screener và hardening đã dùng 0041 và có thể dùng tiếp vài số. Chọn 0050 để tránh trùng; wrangler áp mọi migration chưa có trong ledger theo thứ tự tên, nên 0041–0049 merge sau vẫn chạy bình thường. `scripts/check-schema.mjs` so ledger với thư mục nên không cần sửa.

# 16. Vì sao tự viết engine IMAP (Node) và dùng `smtp-server`

| Lựa chọn | Đánh giá |
| --- | --- |
| **smtp-server** (Node, cùng tác giả nodemailer) | Trưởng thành, dùng rộng rãi, xử lý STARTTLS/AUTH/SIZE/pipelining — **chọn cho SMTP** |
| Thư viện IMAP server cho Node (`imapkit`, `@tinkink/imap-server` alpha, `imap-server` 2013, `poste`…) | Hoặc chỉ để test, hoặc alpha/bỏ dở — không đủ tin cậy |
| WildDuck `imap-core` | Chất lượng tốt nhưng gắn với WildDuck (MongoDB, Redis), giấy phép EUPL-1.2, không tách gói |
| Go `emersion/go-imap` | v2 server còn beta, v1 gần như ngừng; thêm một ngôn ngữ/toolchain vào repo TypeScript |
| Dovecot + đồng bộ Maildir | Hai nguồn sự thật, lưu thư trên VPS — trái nguyên tắc stateless |
| **Engine IMAP tự viết, TypeScript** | Phần cần thiết hẹp và kiểm soát được (parser + literal, MIME byte-range, ENVELOPE/BODYSTRUCTURE, SEARCH → SQL, UIDPLUS/MOVE/IDLE), test bằng client thật (imapflow) trong CI — **chọn** |

# 17. Tệp liên quan (PR #56, nhánh `feat/imap-gateway`)

- `apps/worker/migrations/0050_imap_gateway.sql`
- `apps/worker/src/gateway/{signing,app-passwords,mailbox,submit}.ts`, `src/routes/{gateway,gateway-admin}.ts`, `src/index.ts` (cô lập host, dọn nonce), `src/env.ts`, `wrangler.jsonc`
- `apps/mail-gateway/` (dịch vụ, test, `deploy/`), `scripts/deploy-gateway.sh`
- `apps/web/src/pages/console/MailAppsCard.tsx`, `pages/settings/SettingsScreen.tsx`, `lib/api.ts`, `lib/i18n-{vi,en}.ts`, `styles/shell.css`
- `.github/workflows/ci.yml` (bước kiểm tra cổng), `pnpm-workspace.yaml` (loại `apps/mail-gateway` khỏi workspace pnpm — dự án npm riêng)
