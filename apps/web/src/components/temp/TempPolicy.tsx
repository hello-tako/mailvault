import { PublicFooter, PublicNav } from "../PublicNav";
import { tempLang, type TempLang } from "./tempStrings";

/**
 * Responsible temp-mail policy (plan/DIFFERENTIATION.md T1). Lives on the landing because
 * the temp plane has no site; the temp worker 301s /abuse and /policy here.
 */
type Doc = { title: string; updated: string; sections: { h: string; p: string[] }[] };

const DOCS: Record<TempLang, Doc> = {
  vi: {
    title: "Tempmail: chính sách sử dụng có trách nhiệm",
    updated: "Cập nhật 28/12/2026",
    sections: [
      { h: "Dành cho người thật", p: ["Tempmail chỉ tạo hộp thư từ thẻ trên trang này, sau bước xác minh người thật (Cloudflare Turnstile). Không có API công khai không cần khoá: các công cụ tự động và agent dùng tempmail có API để đăng ký hàng loạt, khiến tên miền bị chặn nhanh hơn cho tất cả mọi người.", "Cần hộp thư cho agent, kiểm thử hay CI? Hãy dùng MailVault: hộp thư có danh tính, trên tên miền của chính bạn."] },
      { h: "Giới hạn chống lạm dụng", p: ["Số hộp thư mới bị giới hạn theo IP (băm với khoá đổi mỗi ngày), theo dải mạng (/24, /48) và theo nhà mạng (ASN). Mạng máy chủ và VPN trung tâm dữ liệu có hạn mức chặt hơn và bị dừng hẳn khi dịch vụ gần chạm hạn mức ngày.", "Mỗi hộp thư nhận tối đa 30 thư, sống tối đa 2 giờ rồi tự xoá."] },
      { h: "Chúng tôi lưu gì", p: ["Hộp thư mới được mã hoá: trình duyệt của bạn tạo khoá, máy chủ chỉ lưu bản mã. Ngoài bản mã, chỉ giữ tên miền người gửi, kết quả SPF/DKIM/DMARC, kích thước và thời điểm, để chống lạm dụng; tất cả bị xoá khi hộp hết hạn.", "Bản đồ chấp nhận (“Đăng ký ở đâu?”) chỉ đếm số hộp thư đã nhận được thư từ một trang (đã xác thực DKIM/DMARC) theo từng tên miền và ngày, không có địa chỉ hay nội dung, giữ 8 ngày.", "Thư từ ngân hàng, ví điện tử, sàn tiền mã hoá và cơ quan nhà nước không được lưu nội dung."] },
      { h: "Không được phép", p: ["Gian lận, mạo danh, tạo tài khoản hàng loạt, lách lệnh cấm của dịch vụ khác, nhận nội dung bất hợp pháp, quấy rối."] },
      { h: "Báo cáo lạm dụng", p: ["Gửi báo cáo kèm địa chỉ tạm và thời điểm tới abuse@ tên miền của địa chỉ đó. Chúng tôi có thể chặn người gửi, mạng hoặc tên miền vi phạm và công bố số liệu minh bạch hằng tháng (số hộp bị khoá, số báo cáo)."] },
    ],
  },
  en: {
    title: "Temp mail: responsible use policy",
    updated: "Updated 2026-12-28",
    sections: [
      { h: "For people", p: ["Inboxes are created only from the card on this page, after a human check (Cloudflare Turnstile). There is no keyless public API: automated tools and agents use API temp mail to sign up in bulk, which gets its domains blocked faster for everyone.", "Need inboxes for an agent, tests or CI? Use MailVault: identity-bound inboxes on your own domain."] },
      { h: "Abuse limits", p: ["New inboxes are limited per IP (hashed with a daily key), per network range (/24, /48) and per network operator (ASN). Hosting and datacenter-VPN networks get a much tighter limit and are paused entirely when the service nears its daily budget.", "Each inbox takes at most 30 messages and lives at most 2 hours, then deletes itself."] },
      { h: "What we keep", p: ["New inboxes are sealed: your browser makes the key and the server stores ciphertext only. Besides ciphertext we keep the sender's domain, the SPF/DKIM/DMARC verdict, size and time, for abuse handling; all of it is deleted when the inbox expires.", "The acceptance map (“Signing up where?”) only counts how many inboxes received authenticated (DKIM/DMARC) mail from a site, per pool domain and day. No addresses, no content; kept 8 days.", "Mail from banks, wallets, crypto exchanges and governments is never stored with content."] },
      { h: "Not allowed", p: ["Fraud, impersonation, bulk account creation, evading another service's bans, receiving illegal content, harassment."] },
      { h: "Reporting abuse", p: ["Send the temp address and the time to abuse@ on that address's domain. We may block offending senders, networks or domains, and we publish a monthly transparency count (inboxes blocked, reports received)."] },
    ],
  },
  ja: {
    title: "捨てアド：責任ある利用ポリシー",
    updated: "2026年12月28日更新",
    sections: [
      { h: "人のためのサービス", p: ["受信箱はこのページのカードからのみ、人間確認（Cloudflare Turnstile）の後に作成されます。キー不要の公開APIはありません。自動ツールやエージェントがAPI型の捨てアドで大量登録すると、全員のドメインが早くブロックされるためです。", "エージェントやテスト用の受信箱は MailVault（ご自身のドメイン上の、身元のある受信箱）をお使いください。"] },
      { h: "乱用対策の制限", p: ["新規作成は IP（日替わりの鍵でハッシュ化）、ネットワーク範囲（/24・/48）、事業者（ASN）ごとに制限されます。サーバーやデータセンターVPNはより厳しく、日次上限に近づくと停止します。", "1つの受信箱は最大30通・最長2時間で自動削除されます。"] },
      { h: "保存するもの", p: ["新しい受信箱は暗号化され、鍵はブラウザが作り、サーバーは暗号文のみを保存します。乱用対策のため差出人ドメイン、SPF/DKIM/DMARCの結果、サイズ、時刻のみ保持し、期限切れで削除します。", "「どこで登録しますか？」の受付マップは、認証済み（DKIM/DMARC）メールを受け取った受信箱の数をドメイン・日ごとに数えるだけで、アドレスや内容は含みません（8日間保持）。", "銀行・決済・暗号資産取引所・行政からのメールは内容を保存しません。"] },
      { h: "禁止事項", p: ["詐欺、なりすまし、アカウントの大量作成、他サービスの制限回避、違法コンテンツの受信、嫌がらせ。"] },
      { h: "乱用の報告", p: ["一時アドレスと時刻を、そのアドレスのドメインの abuse@ へお送りください。違反した送信者・ネットワーク・ドメインをブロックし、毎月の透明性レポート（ブロック数・報告数）を公開します。"] },
    ],
  },
};

export function TempPolicy({ authenticated = false }: { authenticated?: boolean }) {
  const d = DOCS[tempLang()];
  return (
    <div className="mkt-shell">
      <PublicNav authenticated={authenticated} />
      <main className="mkt-container tm-doc">
        <h1>{d.title}</h1>
        <p className="tm-doc-meta">{d.updated}</p>
        {d.sections.map((s) => (
          <section key={s.h}>
            <h2>{s.h}</h2>
            {s.p.map((p) => (
              <p key={p.slice(0, 24)}>{p}</p>
            ))}
          </section>
        ))}
        <p>
          <a className="tm-btn tm-btn--lemon" href="#/">
            ← MailVault
          </a>
        </p>
      </main>
      <PublicFooter authenticated={authenticated} />
    </div>
  );
}
