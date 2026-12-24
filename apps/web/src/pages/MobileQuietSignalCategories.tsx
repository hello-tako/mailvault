import {
  IconBell,
  IconCreditCard,
  IconInbox,
  IconTag,
  IconUsers,
} from "../components/Icons";
import { Link } from "../lib/router";
import { useLang } from "../lib/i18n";
import "../styles/mobile-quiet-signal-categories.css";

const CATEGORY_ITEMS = [
  {
    key: "primary",
    Icon: IconInbox,
    title: { vi: "Chính", en: "Primary" },
    detail: { vi: "Thư quan trọng và hội thoại cá nhân", en: "Important mail and personal conversations" },
  },
  {
    key: "social",
    Icon: IconUsers,
    title: { vi: "Mạng xã hội", en: "Social" },
    detail: { vi: "Cập nhật từ mạng xã hội và cộng đồng", en: "Updates from social networks and communities" },
  },
  {
    key: "updates",
    Icon: IconBell,
    title: { vi: "Cập nhật", en: "Updates" },
    detail: { vi: "Thông báo, hóa đơn và xác nhận", en: "Notifications, receipts and confirmations" },
  },
  {
    key: "promotions",
    Icon: IconTag,
    title: { vi: "Khuyến mãi", en: "Promotions" },
    detail: { vi: "Ưu đãi và nội dung tiếp thị", en: "Offers and marketing messages" },
  },
  {
    key: "finance",
    Icon: IconCreditCard,
    title: { vi: "Tài chính", en: "Finance" },
    detail: { vi: "Hoạt động ngân hàng và thanh toán", en: "Banking and payment activity" },
  },
] as const;

export function MobileQuietSignalCategories() {
  const isVi = useLang() === "vi";

  return (
    <section className="quiet-categories-page" aria-label={isVi ? "Danh mục thư" : "Mail categories"}>
      <header className="quiet-categories-heading">
        <p>{isVi ? "HỘP THƯ" : "MAILBOX"}</p>
        <h1>{isVi ? "Danh mục" : "Categories"}</h1>
        <span>
          {isVi
            ? "Duyệt thư theo nhóm nội dung"
            : "Browse messages by the kind of update"}
        </span>
      </header>

      <nav className="quiet-categories-list" aria-label={isVi ? "Các danh mục thư" : "Mail categories"}>
        {CATEGORY_ITEMS.map(({ key, Icon, title, detail }) => (
          <Link key={key} to={`/inbox?cat=${key}`} className="quiet-category-row">
            <span className="quiet-category-icon" aria-hidden="true">
              <Icon size={18} />
            </span>
            <span className="quiet-category-copy">
              <strong>{isVi ? title.vi : title.en}</strong>
              <span>{isVi ? detail.vi : detail.en}</span>
            </span>
            <span className="quiet-category-chevron" aria-hidden="true">›</span>
          </Link>
        ))}
      </nav>
    </section>
  );
}
