/**
 * Words for the public "Rời Gmail trong 2 phút" page, in Vietnamese, English and Japanese.
 *
 * The rest of the app speaks vi/en through lib/i18n; this page is also a landing page for
 * Japan, so it carries its own three-language dictionary and a page-local language switch
 * (?lang=ja works as a shareable link). Technical names (IMAP, SMTP, POP, Send mail as) stay
 * as the apps print them.
 */
export type ExitLang = "vi" | "en" | "ja";
export const EXIT_LANGS: ExitLang[] = ["vi", "en", "ja"];

export interface ExitCopy {
  langName: string;
  metaTitle: string;
  eyebrow: string;
  title: string;
  lede: string;
  ctaStart: string;
  ctaStartAuthed: string;
  ctaHow: string;
  heroNote: string;
  changeTitle: string;
  stops: string;
  stopsBody: string;
  keeps: string;
  keepsBody: string;
  gives: string;
  givesBody: string;
  stepsTitle: string;
  stepsLede: string;
  steps: Array<{ title: string; body: string; time: string }>;
  appsTitle: string;
  appsLede: string;
  apps: Array<{ name: string; body: string }>;
  serversTitle: string;
  serversLede: string;
  incoming: string;
  outgoing: string;
  username: string;
  usernameValue: string;
  password: string;
  passwordValue: string;
  copy: string;
  copied: string;
  importTitle: string;
  importBody: string;
  importPoints: string[];
  priceTitle: string;
  priceLede: string;
  pricePeople: string;
  priceWorkspace: string;
  priceWorkspaceNote: string;
  priceUs: string;
  priceUsNote: string;
  priceFree: string;
  priceFreeNote: string;
  pricePerMonth: string;
  priceSave: string;
  priceSeePlans: string;
  faqTitle: string;
  faq: Array<{ q: string; a: string }>;
  bottomTitle: string;
  bottomBody: string;
  source: string;
}

const vi: ExitCopy = {
  langName: "Tiếng Việt",
  metaTitle: "Rời Gmail trong 2 phút — MailVault",
  eyebrow: "Gmail ngừng lấy thư POP từ tháng 1/2027",
  title: "Rời Gmail trong 2 phút",
  lede:
    "Gmail sắp thôi kéo thư từ hộp thư khác về. Đưa địa chỉ trên tên miền của bạn sang MailVault, rồi đọc và gửi ngay trong app Gmail, Outlook hay Apple Mail như cũ.",
  ctaStart: "Bắt đầu miễn phí",
  ctaStartAuthed: "Mở trình hướng dẫn",
  ctaHow: "Xem các bước",
  heroNote: "Không cần cài gì thêm. Mỗi thiết bị có một mật khẩu ứng dụng riêng, thu hồi lúc nào cũng được.",
  changeTitle: "Điều gì thay đổi",
  stops: "Gmail ngừng",
  stopsBody: "Lấy thư từ tài khoản khác bằng POP và Gmailify trên Gmail web. Từ 1/2026 đã không thêm mới được; cách đang dùng sẽ ngừng hẳn vào tháng 1/2027.",
  keeps: "Gmail vẫn giữ",
  keepsBody: "“Gửi thư dưới dạng” (Send mail as) qua SMTP, và app Gmail trên điện thoại vẫn thêm được tài khoản IMAP bên ngoài.",
  gives: "MailVault cho bạn",
  givesBody: "IMAP và SMTP cho mọi địa chỉ trên tên miền của bạn, thông báo đẩy khi có thư mới, và công cụ chuyển thư cũ sang.",
  stepsTitle: "Bốn bước, khoảng hai phút",
  stepsLede: "Trình hướng dẫn trong MailVault dẫn bạn qua từng bước, có nút sao chép cho mọi giá trị và tự kiểm tra kết nối.",
  steps: [
    { title: "Chọn địa chỉ", body: "Địa chỉ trên tên miền của bạn, ví dụ ban@tenmien.vn.", time: "15 giây" },
    { title: "Tạo mật khẩu ứng dụng", body: "16 chữ cái, chỉ hiện một lần, riêng cho từng thiết bị.", time: "10 giây" },
    { title: "Thêm vào ứng dụng", body: "Dán máy chủ, tên đăng nhập và mật khẩu. iPhone và Mac: tải hồ sơ cấu hình là xong.", time: "1 phút" },
    { title: "Kiểm tra và chuyển thư cũ", body: "MailVault báo ngay khi ứng dụng đăng nhập thành công. Thư cũ từ Gmail chuyển sang ở chế độ chạy nền.", time: "15 giây" },
  ],
  appsTitle: "Chạy trong ứng dụng bạn đang dùng",
  appsLede: "Không bắt bạn đổi thói quen. Thư vẫn nằm trong MailVault, ứng dụng chỉ là cửa sổ để đọc.",
  apps: [
    { name: "App Gmail (Android, iPhone)", body: "Thêm tài khoản › Khác › IMAP. Nhận thông báo như hộp thư Gmail." },
    { name: "Gmail web — Gửi thư dưới dạng", body: "Gửi từ địa chỉ tên miền ngay trong Gmail qua SMTP của MailVault." },
    { name: "Outlook", body: "Windows, Mac và điện thoại: thêm tài khoản IMAP với hai máy chủ bên dưới." },
    { name: "Apple Mail", body: "Tải hồ sơ .mobileconfig, mở là tài khoản được thêm sẵn, kể cả mật khẩu." },
  ],
  serversTitle: "Thông số máy chủ",
  serversLede: "Giống nhau cho mọi ứng dụng. Trình hướng dẫn điền sẵn địa chỉ và mật khẩu của bạn.",
  incoming: "Thư đến (IMAP)",
  outgoing: "Thư đi (SMTP)",
  username: "Tên đăng nhập",
  usernameValue: "Địa chỉ đầy đủ, ví dụ ban@tenmien.vn",
  password: "Mật khẩu",
  passwordValue: "Mật khẩu ứng dụng tạo trong MailVault",
  copy: "Sao chép",
  copied: "Đã chép",
  importTitle: "Mang theo thư cũ",
  importBody: "Kéo toàn bộ thư từ Gmail hay bất kỳ máy chủ IMAP nào về MailVault, giữ nguyên ngày gửi, trạng thái đã đọc và gắn sao.",
  importPoints: [
    "Chỉ đọc: không xoá, không đánh dấu gì trên hộp thư cũ",
    "Tạm dừng, tiếp tục, chạy lại không bị trùng (lọc theo Message-ID)",
    "Mật khẩu được mã hoá và tự xoá ngay khi chuyển xong",
  ],
  priceTitle: "Một giá cho cả tài khoản, không tính theo đầu người",
  priceLede: "Google Workspace tính tiền cho từng người. MailVault tính cho cả tài khoản, cả nhà hay cả nhóm nhỏ dùng chung.",
  pricePeople: "Số người dùng",
  priceWorkspace: "Google Workspace",
  priceWorkspaceNote: "Business Starter, trả theo năm, mỗi người",
  priceUs: "MailVault Pro",
  priceUsNote: "Cả tài khoản: {domains} tên miền, {aliases} địa chỉ",
  priceFree: "MailVault Free",
  priceFreeNote: "{domains} tên miền, {aliases} địa chỉ, IMAP/SMTP đầy đủ",
  pricePerMonth: "/tháng",
  priceSave: "Tiết kiệm {amount}/tháng",
  priceSeePlans: "Xem tất cả các gói",
  faqTitle: "Câu hỏi thường gặp",
  faq: [
    { q: "Gmail có ngừng hoạt động không?", a: "Không. Gmail chỉ ngừng lấy thư từ tài khoản khác bằng POP và bỏ Gmailify trên web. Tài khoản Gmail của bạn vẫn dùng bình thường." },
    { q: "Thông báo thư mới có nhanh không?", a: "Có. Cổng IMAP hỗ trợ IDLE nên app Gmail, Apple Mail và Outlook nhận thư mới gần như tức thì." },
    { q: "Chuyển thư cũ có an toàn không?", a: "MailVault chỉ đọc hộp thư cũ. Mật khẩu được mã hoá AES-256-GCM khi chờ chạy và bị xoá ngay khi xong, khi bạn huỷ, hoặc sau 7 ngày không hoạt động." },
    { q: "Với Gmail, tôi cần gì để chuyển thư cũ?", a: "Bật xác minh 2 bước, tạo một mật khẩu ứng dụng của Google, và bật IMAP trong cài đặt Gmail. Trình hướng dẫn có đường dẫn tới từng chỗ." },
    { q: "Thu hồi một thiết bị thế nào?", a: "Mỗi thiết bị có mật khẩu riêng. Thu hồi trong Cài đặt › Tài khoản & bảo mật, thiết bị đó bị ngắt ngay lệnh kế tiếp." },
  ],
  bottomTitle: "Đừng đợi thư ngừng về mới đổi",
  bottomBody: "Thiết lập trước khi Gmail tắt POP, thư của bạn không bị gián đoạn ngày nào.",
  source: "Nguồn: trợ giúp Gmail về POP và Gmailify (cập nhật 16/12/2026); giá Google Workspace tại Mỹ, trả theo năm (12/2026).",
};

const en: ExitCopy = {
  langName: "English",
  metaTitle: "Leave Gmail in 2 minutes — MailVault",
  eyebrow: "Gmail stops fetching POP mail in January 2027",
  title: "Leave Gmail in 2 minutes",
  lede:
    "Gmail is about to stop pulling mail in from other mailboxes. Move the address on your own domain to MailVault, then keep reading and sending from the Gmail app, Outlook or Apple Mail as before.",
  ctaStart: "Start free",
  ctaStartAuthed: "Open the setup guide",
  ctaHow: "See the steps",
  heroNote: "Nothing to install. Every device gets its own app password, revocable any time.",
  changeTitle: "What changes",
  stops: "Gmail stops",
  stopsBody: "Fetching mail from other accounts over POP, and Gmailify on Gmail web. New setups closed in January 2026; existing ones stop in January 2027.",
  keeps: "Gmail keeps",
  keepsBody: "“Send mail as” over SMTP, and the Gmail mobile app can still add outside IMAP accounts.",
  gives: "MailVault gives you",
  givesBody: "IMAP and SMTP for every address on your domain, push notifications for new mail, and a tool to bring your old mail along.",
  stepsTitle: "Four steps, about two minutes",
  stepsLede: "The guide inside MailVault walks you through each step, with a copy button for every value and a live connection check.",
  steps: [
    { title: "Pick an address", body: "An address on your own domain, like you@yourdomain.com.", time: "15 s" },
    { title: "Create an app password", body: "16 letters, shown once, one per device.", time: "10 s" },
    { title: "Add it to your app", body: "Paste the servers, username and password. iPhone and Mac: download the profile and you're done.", time: "1 min" },
    { title: "Check and bring old mail", body: "MailVault tells you the moment your app signs in. Old Gmail mail moves over in the background.", time: "15 s" },
  ],
  appsTitle: "Works in the apps you already use",
  appsLede: "No new habits. Your mail lives in MailVault; the app is just the window you read it through.",
  apps: [
    { name: "Gmail app (Android, iPhone)", body: "Add account › Other › IMAP. Notifications like a Gmail inbox." },
    { name: "Gmail web — Send mail as", body: "Send from your domain address inside Gmail through MailVault SMTP." },
    { name: "Outlook", body: "Windows, Mac and mobile: add an IMAP account with the two servers below." },
    { name: "Apple Mail", body: "Download the .mobileconfig profile; opening it adds the account, password included." },
  ],
  serversTitle: "Server settings",
  serversLede: "The same for every app. The guide fills in your address and password for you.",
  incoming: "Incoming (IMAP)",
  outgoing: "Outgoing (SMTP)",
  username: "Username",
  usernameValue: "Your full address, e.g. you@yourdomain.com",
  password: "Password",
  passwordValue: "An app password created in MailVault",
  copy: "Copy",
  copied: "Copied",
  importTitle: "Bring your old mail",
  importBody: "Pull everything from Gmail or any IMAP server into MailVault, keeping original dates, read state and stars.",
  importPoints: [
    "Read-only: nothing is deleted or marked in the old mailbox",
    "Pause, resume, run again — no duplicates (matched by Message-ID)",
    "The password is encrypted and erased the moment the import ends",
  ],
  priceTitle: "One price for the account, not per person",
  priceLede: "Google Workspace charges for every person. MailVault charges for the account — share it with the household or a small team.",
  pricePeople: "People",
  priceWorkspace: "Google Workspace",
  priceWorkspaceNote: "Business Starter, billed yearly, per person",
  priceUs: "MailVault Pro",
  priceUsNote: "The whole account: {domains} domains, {aliases} addresses",
  priceFree: "MailVault Free",
  priceFreeNote: "{domains} domain, {aliases} addresses, full IMAP/SMTP",
  pricePerMonth: "/mo",
  priceSave: "Save {amount}/mo",
  priceSeePlans: "See all plans",
  faqTitle: "Questions",
  faq: [
    { q: "Is Gmail shutting down?", a: "No. Gmail only stops fetching mail from other accounts over POP and drops Gmailify on the web. Your Gmail account keeps working." },
    { q: "Are new-mail notifications fast?", a: "Yes. The IMAP gateway supports IDLE, so the Gmail app, Apple Mail and Outlook see new mail almost instantly." },
    { q: "Is importing old mail safe?", a: "MailVault only reads the old mailbox. The password is sealed with AES-256-GCM while the job waits, and erased when it finishes, when you cancel, or after 7 idle days." },
    { q: "What do I need to import from Gmail?", a: "Turn on 2-Step Verification, create a Google app password, and enable IMAP in Gmail settings. The guide links to each one." },
    { q: "How do I cut off a device?", a: "Every device has its own password. Revoke it in Settings › Account & security; that device is disconnected on its next command." },
  ],
  bottomTitle: "Don't wait for mail to stop arriving",
  bottomBody: "Set it up before Gmail turns POP off and your mail never misses a day.",
  source: "Sources: Gmail Help on POP and Gmailify (updated Dec 16, 2026); Google Workspace US pricing, annual plan (Dec 2026).",
};

const ja: ExitCopy = {
  langName: "日本語",
  metaTitle: "2分で Gmail を卒業 — MailVault",
  eyebrow: "Gmail は 2027 年 1 月に POP での外部メール取得を終了",
  title: "2分で Gmail を卒業",
  lede:
    "Gmail は他のメールボックスからメールを取り込む機能を終了します。独自ドメインのアドレスを MailVault に移し、Gmail アプリ、Outlook、Apple Mail でこれまでどおり送受信できます。",
  ctaStart: "無料ではじめる",
  ctaStartAuthed: "設定ガイドを開く",
  ctaHow: "手順を見る",
  heroNote: "インストール不要。端末ごとに専用のアプリパスワードを発行し、いつでも取り消せます。",
  changeTitle: "何が変わるのか",
  stops: "Gmail が終了するもの",
  stopsBody: "POP による他アカウントからのメール取得と、Gmail ウェブ版の Gmailify。2026 年 1 月から新規設定は不可、既存の設定も 2027 年 1 月に停止します。",
  keeps: "Gmail に残るもの",
  keepsBody: "SMTP による「他のアドレスからメールを送信」(Send mail as)。スマホの Gmail アプリは外部 IMAP アカウントを引き続き追加できます。",
  gives: "MailVault でできること",
  givesBody: "独自ドメインのすべてのアドレスで IMAP と SMTP、新着メールのプッシュ通知、そして過去メールの移行ツール。",
  stepsTitle: "4 ステップ、約 2 分",
  stepsLede: "MailVault 内のガイドが一歩ずつ案内します。すべての値にコピーボタン付き、接続テストも自動です。",
  steps: [
    { title: "アドレスを選ぶ", body: "独自ドメインのアドレス(例: you@example.jp)。", time: "15 秒" },
    { title: "アプリパスワードを作成", body: "16 文字、表示は一度だけ、端末ごとに 1 つ。", time: "10 秒" },
    { title: "アプリに追加", body: "サーバー、ユーザー名、パスワードを貼り付け。iPhone と Mac はプロファイルを開くだけ。", time: "1 分" },
    { title: "確認して過去メールを移行", body: "アプリのサインインが成功するとすぐに表示されます。Gmail の過去メールはバックグラウンドで移行。", time: "15 秒" },
  ],
  appsTitle: "いつものアプリでそのまま",
  appsLede: "使い方を変える必要はありません。メールは MailVault に保管され、アプリは読むための窓になります。",
  apps: [
    { name: "Gmail アプリ (Android, iPhone)", body: "アカウントを追加 › その他 › IMAP。Gmail と同じように通知が届きます。" },
    { name: "Gmail ウェブ — 他のアドレスから送信", body: "MailVault の SMTP 経由で、Gmail から独自ドメインのアドレスで送信。" },
    { name: "Outlook", body: "Windows、Mac、モバイル: 下の 2 つのサーバーで IMAP アカウントを追加。" },
    { name: "Apple Mail", body: ".mobileconfig プロファイルを開くだけで、パスワード込みでアカウントが追加されます。" },
  ],
  serversTitle: "サーバー設定",
  serversLede: "どのアプリでも同じです。ガイドではアドレスとパスワードが自動で入ります。",
  incoming: "受信 (IMAP)",
  outgoing: "送信 (SMTP)",
  username: "ユーザー名",
  usernameValue: "メールアドレス全体(例: you@example.jp)",
  password: "パスワード",
  passwordValue: "MailVault で作成したアプリパスワード",
  copy: "コピー",
  copied: "コピー済み",
  importTitle: "過去のメールも一緒に",
  importBody: "Gmail やあらゆる IMAP サーバーから MailVault へ、送信日時・既読・スターを保ったまま取り込みます。",
  importPoints: [
    "読み取り専用: 元のメールボックスでは削除も既読化もしません",
    "一時停止・再開・再実行しても重複しません(Message-ID で照合)",
    "パスワードは暗号化され、移行が終わると即座に消去",
  ],
  priceTitle: "料金はアカウント単位、人数課金なし",
  priceLede: "Google Workspace は 1 人ごとに課金。MailVault はアカウント単位なので、家族や小さなチームで共有できます。",
  pricePeople: "利用人数",
  priceWorkspace: "Google Workspace",
  priceWorkspaceNote: "Business Starter、年払い、1 人あたり",
  priceUs: "MailVault Pro",
  priceUsNote: "アカウント全体: ドメイン {domains} 件、アドレス {aliases} 件",
  priceFree: "MailVault Free",
  priceFreeNote: "ドメイン {domains} 件、アドレス {aliases} 件、IMAP/SMTP 込み",
  pricePerMonth: "/月",
  priceSave: "毎月 {amount} お得",
  priceSeePlans: "すべてのプランを見る",
  faqTitle: "よくある質問",
  faq: [
    { q: "Gmail 自体が終了するのですか?", a: "いいえ。終了するのは POP による他アカウントからの取得と、ウェブ版の Gmailify だけです。Gmail アカウントはそのまま使えます。" },
    { q: "新着通知は速いですか?", a: "はい。IMAP ゲートウェイは IDLE に対応しているので、Gmail アプリ、Apple Mail、Outlook にほぼ即時に届きます。" },
    { q: "過去メールの移行は安全ですか?", a: "MailVault は元のメールボックスを読むだけです。パスワードは待機中 AES-256-GCM で暗号化され、完了・キャンセル時、または 7 日間操作がないと消去されます。" },
    { q: "Gmail から移行するには何が必要?", a: "2 段階認証を有効にし、Google のアプリパスワードを作成して、Gmail の設定で IMAP を有効にします。ガイドに各リンクがあります。" },
    { q: "端末のアクセスを止めるには?", a: "端末ごとにパスワードが分かれています。設定 › アカウントとセキュリティで取り消すと、その端末は次の操作で切断されます。" },
  ],
  bottomTitle: "メールが届かなくなる前に",
  bottomBody: "Gmail が POP を止める前に設定しておけば、メールは一日も途切れません。",
  source: "出典: POP と Gmailify に関する Gmail ヘルプ (2026 年 12 月 16 日更新)、Google Workspace 米国料金・年払い (2026 年 12 月)。",
};

export const EXIT_COPY: Record<ExitLang, ExitCopy> = { vi, en, ja };

/** ?lang= beats the app language; anything else falls back to Vietnamese/English by app lang. */
export function pickExitLang(query: string | null, appLang: string): ExitLang {
  if (query === "vi" || query === "en" || query === "ja") return query;
  return appLang === "en" ? "en" : "vi";
}

/** Fill {name} placeholders. */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}
