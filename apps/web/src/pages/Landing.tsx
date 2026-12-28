import { useEffect, useState } from "react";
import { lang, t } from "../lib/i18n";
import { Link } from "../lib/router";
import { DomainBadge } from "../components/ui";
import { PublicFooter, PublicNav } from "../components/PublicNav";
import { TempMailSection } from "../components/temp/TempMailCard";
import {
  IconCheck,
  IconCheckCircle,
  IconCloud,
  IconCopy,
  IconGlobe,
  IconInbox,
  IconKey,
  IconLock,
  IconShieldCheck,
  IconSparkles,
} from "../components/Icons";

type DemoDomainId = "all" | "tung.codes" | "omnipos.tech" | "acme.io";
type DemoToneId = "concise" | "formal" | "schedule";

interface DemoDomain {
  id: Exclude<DemoDomainId, "all">;
  monogram: string;
  hueClass: string;
  unread: number;
}

interface DemoMessage {
  id: string;
  domain: Exclude<DemoDomainId, "all">;
  domainHue: string;
  sender: string;
  initials: string;
  avatarHue: string;
  alias: string;
  time: { en: string; vi: string };
  unread: boolean;
  subject: { en: string; vi: string };
  otp?: string;
  aiSummary: { en: string; vi: string };
}

const DEMO_DOMAINS: DemoDomain[] = [
  { id: "tung.codes", monogram: "TC", hueClass: "mbx-c0", unread: 2 },
  { id: "omnipos.tech", monogram: "OP", hueClass: "mbx-c2", unread: 1 },
  { id: "acme.io", monogram: "AC", hueClass: "mbx-c1", unread: 1 },
];

const DEMO_MESSAGES: DemoMessage[] = [
  {
    id: "msg-cf-otp",
    domain: "tung.codes",
    domainHue: "mbx-c0",
    sender: "Cloudflare",
    initials: "CF",
    avatarHue: "mbx-c3",
    alias: "ops@tung.codes",
    time: { en: "1m", vi: "1p" },
    unread: true,
    subject: {
      en: "Verification code for D1 & Email Routing",
      vi: "Mã xác minh khởi tạo D1 & Email Routing",
    },
    otp: "482 910",
    aiSummary: {
      en: "One-time verification code 482 910 issued by Cloudflare for your sovereign D1 vault. Expires in 10 minutes.",
      vi: "Mã xác minh một lần 482 910 do Cloudflare cấp cho kho D1 độc lập của bạn. Hiệu lực 10 phút.",
    },
  },
  {
    id: "msg-dodo",
    domain: "omnipos.tech",
    domainHue: "mbx-c2",
    sender: "Dodo Billing",
    initials: "DB",
    avatarHue: "mbx-c2",
    alias: "billing@omnipos.tech",
    time: { en: "14m", vi: "14p" },
    unread: true,
    subject: {
      en: "Monthly payout settled — $4,280.00",
      vi: "Đối soát thanh toán tháng — $4,280.00",
    },
    aiSummary: {
      en: "Monthly SaaS payout of $4,280.00 settled cleanly with 0 chargebacks. Invoice PDF archived in your R2 bucket.",
      vi: "Khoản đối soát tháng $4,280.00 đã hoàn tất với 0 tranh chấp. Hoá đơn PDF đã lưu vào R2 của bạn.",
    },
  },
  {
    id: "msg-gh",
    domain: "tung.codes",
    domainHue: "mbx-c0",
    sender: "GitHub Releases",
    initials: "GH",
    avatarHue: "mbx-c0",
    alias: "dev@tung.codes",
    time: { en: "42m", vi: "42p" },
    unread: true,
    subject: {
      en: "Sovereign Worker v3.4 signed & deployed",
      vi: "Sovereign Worker v3.4 đã ký số & triển khai",
    },
    aiSummary: {
      en: "SHA-256 signed Worker bundle rolled out across your edge account. All health checks passed in 9ms.",
      vi: "Gói Worker ký số SHA-256 đã triển khai thành công. Toàn bộ kiểm tra biên đạt 9ms.",
    },
  },
  {
    id: "msg-acme",
    domain: "acme.io",
    domainHue: "mbx-c1",
    sender: "Minh Nguyen",
    initials: "MN",
    avatarHue: "mbx-c1",
    alias: "hello@acme.io",
    time: { en: "2h", vi: "2g" },
    unread: false,
    subject: {
      en: "Zero-downtime MX cutover for 12 domains",
      vi: "Chuyển đổi MX không gián đoạn cho 12 tên miền",
    },
    aiSummary: {
      en: "Preflight cleared 12 zones with 0 MX conflicts. Ready to activate Catch-All aliases and DMARC p=reject.",
      vi: "Preflight đã xác nhận 12 zone đạt 0 xung đột MX. Sẵn sàng bật Catch-All và DMARC p=reject.",
    },
  },
];

function HeroWorkspaceShowcase({ isVi }: { isVi: boolean }) {
  const [activeDomain, setActiveDomain] = useState<DemoDomainId>("all");
  const [selectedId, setSelectedId] = useState<string>(DEMO_MESSAGES[0]!.id);
  const [otpCopied, setOtpCopied] = useState(false);

  const visibleMessages =
    activeDomain === "all"
      ? DEMO_MESSAGES
      : DEMO_MESSAGES.filter((m) => m.domain === activeDomain);

  const selectedMessage =
    visibleMessages.find((m) => m.id === selectedId) ?? visibleMessages[0] ?? DEMO_MESSAGES[0]!;

  useEffect(() => {
    if (!otpCopied) return;
    const timer = setTimeout(() => setOtpCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [otpCopied]);

  function handleSelectDomain(domain: DemoDomainId) {
    setActiveDomain(domain);
    const nextList =
      domain === "all" ? DEMO_MESSAGES : DEMO_MESSAGES.filter((m) => m.domain === domain);
    if (nextList[0] && !nextList.some((m) => m.id === selectedId)) {
      setSelectedId(nextList[0].id);
    }
  }

  return (
    <div className="mkt-hero-visual">
      <div className="mkt-stage" aria-label={t("mkt.heroVisualAlt")}>
        {/* macOS / Browser chrome */}
        <div className="mkt-stage-bar">
          <div className="mkt-stage-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <div className="mkt-stage-url">
            <IconLock size={11} />
            <span>mail.tung.codes/inbox</span>
          </div>
          <span className="mkt-stage-status">
            <span>{isVi ? "D1 Chủ quyền" : "D1 Sovereign"}</span>
          </span>
        </div>

        {/* Interactive domain switcher bar */}
        <div
          className="mkt-stage-domains"
          role="tablist"
          aria-label={isVi ? "Lọc theo hộp thư tên miền" : "Filter by domain mailbox"}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeDomain === "all"}
            className={`mkt-domain-pill ${activeDomain === "all" ? "is-active" : ""}`}
            onClick={() => handleSelectDomain("all")}
          >
            <IconInbox size={13} />
            <span>{isVi ? "Mọi hộp thư" : "All Mailboxes"}</span>
            <span className="mkt-pill-count">{DEMO_MESSAGES.length}</span>
          </button>

          {DEMO_DOMAINS.map((dom) => (
            <button
              key={dom.id}
              type="button"
              role="tab"
              aria-selected={activeDomain === dom.id}
              className={`mkt-domain-pill ${activeDomain === dom.id ? "is-active" : ""}`}
              onClick={() => handleSelectDomain(dom.id)}
            >
              <span className={`mkt-mini-mono ${dom.hueClass}`} aria-hidden="true">
                {dom.monogram}
              </span>
              <span>{dom.id}</span>
              <span className="mkt-pill-count">{dom.unread}</span>
            </button>
          ))}
        </div>

        {/* Workspace body: mini sidebar + filtered inbox + live preview card */}
        <div className="mkt-stage-body">
          <div className="mkt-stage-main">
            {/* Filtered mock inbox rows */}
            <div className="mkt-stage-list" role="listbox" aria-label={t("byocmail.messagesLabel")}>
              {visibleMessages.map((msg) => {
                const isSelected = msg.id === selectedMessage.id;
                return (
                  <button
                    key={msg.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`mkt-msg-row ${isSelected ? "is-selected" : ""} ${msg.unread ? "is-unread" : ""}`}
                    onClick={() => setSelectedId(msg.id)}
                  >
                    <span className={`mkt-msg-avatar ${msg.avatarHue}`} aria-hidden="true">
                      {msg.initials}
                    </span>
                    <div className="mkt-msg-content">
                      <div className="mkt-msg-top">
                        <span className="mkt-msg-sender">
                          {msg.unread ? <span className="mkt-unread-pip" aria-hidden="true" /> : null}
                          {msg.sender}
                        </span>
                        <span className="mkt-msg-time">{isVi ? msg.time.vi : msg.time.en}</span>
                      </div>
                      <div className="mkt-msg-bottom">
                        <span className="mkt-msg-subject">
                          {isVi ? msg.subject.vi : msg.subject.en}
                        </span>
                        <span className={`mkt-msg-chip ${msg.domainHue}`}>{msg.domain}</span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Live active message detail card */}
            <div className="mkt-stage-detail">
              <div className="mkt-detail-head">
                <div className="mkt-detail-title-wrap">
                  <strong className="mkt-detail-subject">
                    {isVi ? selectedMessage.subject.vi : selectedMessage.subject.en}
                  </strong>
                  <span className="mkt-detail-alias">{selectedMessage.alias}</span>
                </div>
                <span className="mkt-verified-pill">
                  <IconShieldCheck size={13} />
                  <span>SPF / DKIM / DMARC</span>
                </span>
              </div>

              {selectedMessage.otp ? (
                <div className="mkt-otp-card">
                  <div className="mkt-otp-left">
                    <span className="mkt-otp-label">
                      {isVi ? "Mã OTP trích xuất tự động" : "Extracted OTP code"}
                    </span>
                    <code className="mkt-otp-code">{selectedMessage.otp}</code>
                  </div>
                  <button
                    type="button"
                    className={`small mkt-otp-copy ${otpCopied ? "is-copied" : ""}`}
                    onClick={() => setOtpCopied(true)}
                  >
                    {otpCopied ? <IconCheck size={13} /> : <IconCopy size={13} />}
                    <span>{otpCopied ? t("common.copied") : t("common.copy")}</span>
                  </button>
                </div>
              ) : null}

              <div className="mkt-ai-strip">
                <span className="mkt-ai-badge">
                  <IconSparkles size={12} />
                  <span>{isVi ? "Tóm tắt AI Song Não" : "Dual-Brain AI"}</span>
                </span>
                <p>{isVi ? selectedMessage.aiSummary.vi : selectedMessage.aiSummary.en}</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function ByocArchitectureDiagram({ isVi }: { isVi: boolean }) {
  return (
    <div className="mkt-diagram-card">
      <div className="mkt-diagram-top">
        <span className="mkt-diagram-kicker">
          {isVi ? "KIẾN TRÚC CLOUDFLARE BYOC" : "CLOUDFLARE BYOC PIPELINE"}
        </span>
        <span className="pill ok">
          <IconShieldCheck size={13} />
          <span>{isVi ? "0 Byte Máy chủ chung" : "Zero Host Storage"}</span>
        </span>
      </div>

      <div className="mkt-pipe">
        <div className="mkt-pipe-node is-info">
          <div className="mkt-pipe-icon">
            <IconGlobe size={18} />
          </div>
          <div className="mkt-pipe-body">
            <strong>{isVi ? "Tên miền của bạn" : "Your Domain"}</strong>
            <span>MX + SPF / DKIM / DMARC</span>
          </div>
          <code className="mkt-pipe-tag">hello@tung.codes</code>
        </div>

        <div className="mkt-pipe-connector" aria-hidden="true">
          <svg width="24" height="26" viewBox="0 0 24 26" fill="none">
            <path
              d="M12 1v20m0 0-5-5m5 5 5-5"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>TLS 1.3 SMTP</span>
        </div>

        <div className="mkt-pipe-node is-warn">
          <div className="mkt-pipe-icon">
            <IconCloud size={18} />
          </div>
          <div className="mkt-pipe-body">
            <strong>Cloudflare Email Routing</strong>
            <span>{isVi ? "Định tuyến biên Catch-All toàn cầu" : "Global edge Catch-All ingress"}</span>
          </div>
          <code className="mkt-pipe-tag">&lt; 12ms</code>
        </div>

        <div className="mkt-pipe-connector" aria-hidden="true">
          <svg width="24" height="26" viewBox="0 0 24 26" fill="none">
            <path
              d="M12 1v20m0 0-5-5m5 5 5-5"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>Worker Binding</span>
        </div>

        <div className="mkt-pipe-node is-emerald">
          <div className="mkt-pipe-icon">
            <IconShieldCheck size={18} />
          </div>
          <div className="mkt-pipe-body">
            <strong>{isVi ? "Sovereign Worker của bạn" : "Your Sovereign Worker"}</strong>
            <span>
              {isVi
                ? "Lọc HTMLRewriter XSS, tách OTP và xác thực SPF/DKIM"
                : "HTMLRewriter XSS sanitizer, OTP extractor & Auth verifier"}
            </span>
          </div>
          <code className="mkt-pipe-tag">SHA-256</code>
        </div>

        <div className="mkt-pipe-branch" aria-hidden="true">
          <svg viewBox="0 0 260 28" fill="none" preserveAspectRatio="none">
            <path
              d="M130 0v12M130 12H58v14M130 12h72v14"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>

        <div className="mkt-pipe-vaults">
          <div className="mkt-vault-box is-emerald">
            <span className="mkt-vault-chip">D1 SQLite</span>
            <strong>{isVi ? "Kho D1 của bạn" : "Your D1 SQLite"}</strong>
            <span>{isVi ? "Hội thoại, tìm kiếm & bí danh" : "Threads, search & aliases"}</span>
          </div>
          <div className="mkt-vault-box is-ai">
            <span className="mkt-vault-chip">R2 Vault</span>
            <strong>{isVi ? "Kho R2 của bạn" : "Your R2 Vault"}</strong>
            <span>{isVi ? "Thư gốc .eml & tệp đính kèm" : "Raw .eml & attachments"}</span>
          </div>
        </div>
      </div>

      <div className="mkt-diagram-foot">
        <span>AES-256-GCM</span>
        <span>{isVi ? "100% trong tài khoản Cloudflare của bạn" : "100% inside your Cloudflare account"}</span>
      </div>
    </div>
  );
}

function DualBrainAiShowcase({ isVi }: { isVi: boolean }) {
  const [tone, setTone] = useState<DemoToneId>("concise");

  const bullets = isVi
    ? [
        "Yêu cầu chuyển đổi bản ghi MX cho 12 tên miền thương hiệu vào thứ Ba 10:00.",
        "Kiểm tra Preflight hoàn tất với 0 xung đột SPF/DKIM trên toàn bộ zone.",
        "Cần xác nhận bật chính sách DMARC p=reject ngay sau khi kiểm chứng thư thử.",
      ]
    : [
        "Requests zero-downtime MX cutover for 12 brand domains on Tuesday at 10:00.",
        "Preflight completed with 0 SPF/DKIM conflicts across every Cloudflare zone.",
        "Needs confirmation to enforce DMARC p=reject right after the live probe.",
      ];

  const tones: Array<{ id: DemoToneId; label: string; draft: string }> = isVi
    ? [
        {
          id: "concise",
          label: "Ngắn gọn",
          draft:
            "Chào Minh, đã xác nhận lịch chuyển đổi thứ Ba 10:00. Mình sẽ kích hoạt DMARC p=reject ngay sau khi thư kiểm chứng đến thành công.",
        },
        {
          id: "formal",
          label: "Trang trọng",
          draft:
            "Kính gửi anh Minh, chúng tôi xác nhận toàn bộ 12 tên miền đã sẵn sàng triển khai vào 10:00 thứ Ba theo đúng quy trình không gián đoạn.",
        },
        {
          id: "schedule",
          label: "Hẹn lịch",
          draft:
            "Cảm ơn Minh, mình chốt mốc 10:00 thứ Ba và sẽ gửi báo cáo trạng thái SPF/DKIM/DMARC cho cả 12 tên miền trước 10:15.",
        },
      ]
    : [
        {
          id: "concise",
          label: "Concise",
          draft:
            "Hi Minh, confirmed for Tuesday 10:00. We will enforce DMARC p=reject immediately once the live delivery probe passes.",
        },
        {
          id: "formal",
          label: "Formal",
          draft:
            "Dear Minh, thank you for completing preflight. All 12 Cloudflare zones are approved for zero-downtime MX cutover on Tuesday at 10:00.",
        },
        {
          id: "schedule",
          label: "Schedule",
          draft:
            "Sounds great — locked in for Tuesday 10:00. I will share the signed SPF/DKIM/DMARC deliverability report by 10:15.",
        },
      ];

  const activeDraft = tones.find((item) => item.id === tone) ?? tones[0]!;

  return (
    <div className="mkt-ai-card">
      {/* System 1: Jev Security Triage */}
      <div className="mkt-ai-sys1">
        <div className="mkt-ai-panel-head">
          <div className="mkt-ai-panel-title">
            <span className="mkt-sys-tag">SYSTEM 1</span>
            <strong>Jev Security Triage</strong>
          </div>
          <span className="mkt-latency-tag">12 ms</span>
        </div>

        <div className="mkt-ai-metrics">
          <span className="pill ok">
            <IconCheckCircle size={13} />
            <span>{isVi ? "99.4% Hợp lệ" : "99.4% Legit"}</span>
          </span>
          <span className="pill ok">
            <IconShieldCheck size={13} />
            <span>SPF/DKIM Pass</span>
          </span>
          <span className="pill info">
            <IconKey size={13} />
            <span>{isVi ? "Phát hiện OTP" : "OTP Detected"}</span>
          </span>
        </div>
      </div>

      {/* System 2: FPT AI / Workers AI */}
      <div className="mkt-ai-sys2">
        <div className="mkt-ai-panel-head">
          <div className="mkt-ai-panel-title">
            <span className="mkt-sys-tag is-ai">SYSTEM 2</span>
            <strong>FPT AI / Workers AI</strong>
          </div>
          <span className="pill ai">
            <IconSparkles size={12} />
            <span>{isVi ? "Song não" : "Consensus"}</span>
          </span>
        </div>

        <ul className="mkt-ai-bullets">
          {bullets.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>

        <div className="mkt-ai-reply-block">
          <span className="mkt-ai-reply-label">
            {isVi ? "Gợi ý phản hồi thông minh" : "Smart reply tone"}
          </span>
          <div className="mkt-ai-tones" role="tablist" aria-label={t("ai.smartRepliesTitle")}>
            {tones.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tone === item.id}
                className={`mkt-ai-tone-btn ${tone === item.id ? "is-active" : ""}`}
                onClick={() => setTone(item.id)}
              >
                <IconSparkles size={12} />
                <span>{item.label}</span>
              </button>
            ))}
          </div>
          <div className="mkt-ai-draft">{activeDraft.draft}</div>
        </div>
      </div>
    </div>
  );
}

function SecurityScorecardShowcase({ isVi }: { isVi: boolean }) {
  const checks: Array<{
    code: string;
    detail: string;
    status: string;
    tone: "ok" | "info";
  }> = [
    {
      code: "MX",
      detail: isVi ? "Cloudflare Routing (3 bản ghi)" : "Cloudflare Routing (3 records)",
      status: isVi ? "Đạt" : "Pass",
      tone: "ok",
    },
    {
      code: "SPF",
      detail: "v=spf1 include:_spf.mx.cloudflare.net",
      status: isVi ? "Đạt" : "Pass",
      tone: "ok",
    },
    {
      code: "DKIM",
      detail: isVi ? "Chữ ký RSA-2048 đang hoạt động" : "2048-bit RSA signing active",
      status: isVi ? "Đạt" : "Pass",
      tone: "ok",
    },
    {
      code: "DMARC",
      detail: "p=reject; pct=100; rua=dmarc@",
      status: isVi ? "Cưỡng chế" : "Enforced",
      tone: "ok",
    },
    {
      code: "MTA-STS",
      detail: isVi ? "Bắt buộc truyền tải TLS 1.3" : "Strict TLS 1.3 transport",
      status: isVi ? "Hoạt động" : "Active",
      tone: "info",
    },
    {
      code: "BIMI",
      detail: isVi ? "Biểu trưng SVG đã xác thực" : "Verified SVG brand emblem",
      status: isVi ? "Xác thực" : "Verified",
      tone: "info",
    },
    {
      code: "Passkey Step-Up",
      detail: isVi ? "Bảo vệ thao tác nhạy cảm WebAuthn" : "WebAuthn hardware step-up guard",
      status: isVi ? "Đã bảo vệ" : "Protected",
      tone: "ok",
    },
  ];

  // Circle radius = 34 => circumference ≈ 213.63; 98% arc => 209.36
  const circumference = 2 * Math.PI * 34;
  const filled = circumference * 0.98;

  return (
    <div className="mkt-score-card">
      <div className="mkt-score-head">
        <div className="mkt-score-gauge" aria-label="98 / 100">
          <svg width="84" height="84" viewBox="0 0 84 84" aria-hidden="true">
            <circle className="mkt-gauge-track" cx="42" cy="42" r="34" />
            <circle
              className="mkt-gauge-fill"
              cx="42"
              cy="42"
              r="34"
              strokeDasharray={`${filled.toFixed(2)} ${circumference.toFixed(2)}`}
              transform="rotate(-90 42 42)"
            />
          </svg>
          <div className="mkt-gauge-value">
            <strong>98</strong>
            <span>/100</span>
          </div>
        </div>

        <div className="mkt-score-meta">
          <div className="mkt-score-domain-row">
            <DomainBadge name="tung.codes" size="sm" />
            <strong>tung.codes</strong>
            <span className="pill ok">{isVi ? "Hạng A" : "Grade A"}</span>
          </div>
          <p>
            {isVi
              ? "Độ tin cậy gửi nhận và bảo vệ mật mã Zero-Trust"
              : "Deliverability posture and Zero-Trust cryptographic checks"}
          </p>
        </div>
      </div>

      <ul className="mkt-score-list">
        {checks.map((item) => (
          <li key={item.code} className="mkt-score-row">
            <span
              className={`mkt-score-icon ${item.tone === "ok" ? "is-ok" : "is-info"}`}
              aria-hidden="true"
            >
              {item.code === "Passkey Step-Up" ? (
                <IconKey size={14} />
              ) : (
                <IconCheckCircle size={14} />
              )}
            </span>
            <span className="mkt-score-code">{item.code}</span>
            <span className="mkt-score-detail">{item.detail}</span>
            <span className={`pill ${item.tone === "ok" ? "ok" : "info"}`}>{item.status}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const FEAT_ICO_CLS = {
  lemon: "mkt-feat-ico--lemon",
  mint: "mkt-feat-ico--mint",
  violet: "mkt-feat-ico--violet",
  sky: "mkt-feat-ico--sky",
} as const;

export function Landing({ authenticated = false }: { authenticated?: boolean }) {
  const isVi = lang() === "vi";
  const startTo = authenticated ? "/onboarding" : "/register";

  return (
    <div className="mkt-shell">
      <PublicNav authenticated={authenticated} />

      <main>
        {/* Hero: big display headline with a lemon highlight, live workspace window on the right. */}
        <section className="mkt-hero">
          <div className="mkt-container">
            <div className="mkt-hero-grid">
              <div className="mkt-hero-copy">
                <span className="mkt-eyebrow">
                  <span className="mkt-eyebrow-dot" aria-hidden="true" />
                  <span>{t("mkt.eyebrow")}</span>
                </span>

                <h1 aria-label={t("mkt.heroTitle")}>
                  <span aria-hidden="true">{t("mkt.heroTitleA")}</span>{" "}
                  <span className="mkt-hl" aria-hidden="true">
                    {t("mkt.heroTitleB")}
                  </span>
                </h1>
                <p>{t("mkt.heroSubtitle")}</p>

                <div className="mkt-hero-cta">
                  <Link to={startTo} className="btn cta lg">
                    {t("mkt.heroPrimaryCta")} →
                  </Link>
                  <Link to="/pricing" className="btn lg">
                    {t("mkt.heroSecondaryCta")}
                  </Link>
                </div>

                <div className="mkt-proof-row">
                  <span className="mkt-proof-item">
                    <IconCheckCircle size={15} />
                    <span>{t("mkt.heroProof1")}</span>
                  </span>
                  <span className="mkt-proof-item">
                    <IconCheckCircle size={15} />
                    <span>{t("mkt.heroProof2")}</span>
                  </span>
                  <span className="mkt-proof-item">
                    <IconCheckCircle size={15} />
                    <span>{t("mkt.heroProof3")}</span>
                  </span>
                </div>
              </div>

              <div className="mkt-hero-stack">
                <HeroWorkspaceShowcase isVi={isVi} />
                <span className="mkt-sticker mkt-sticker--address" aria-hidden="true">
                  + hello@tung.codes
                </span>
                <div className="mkt-float-ai" aria-hidden="true">
                  <b>
                    <IconSparkles size={16} /> {t("mkt.heroAiFloatTitle")}
                  </b>
                  <small>{t("mkt.heroAiFloatBody")}</small>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Tempmail card: the temp plane's only UI, here to pull traffic (owner, 2026-12-28). */}
        <TempMailSection />

        {/* Gmail-exit: the POP shutdown is the reason to move now. */}
        <div className="gx-band">
          <div className="mkt-container gx-band-inner">
            <span className="gx-dot" aria-hidden="true" />
            <span>{t("mkt.gxBand")}</span>
            <Link to="/gmail-exit" className="gx-link">
              {t("mkt.gxBandCta")} →
            </Link>
          </div>
        </div>

        {/* Ink marquee band. */}
        <div className="mkt-marquee" aria-label={t("mkt.highlights")}>
          <div className="mkt-marquee-track">
            {[0, 1].map((loop) => (
              <span key={loop} className="mkt-marquee-run" aria-hidden={loop === 1 ? "true" : undefined}>
                {(["mkt.marquee1", "mkt.marquee2", "mkt.marquee3", "mkt.marquee4", "mkt.marquee5", "mkt.marquee6"] as const).map(
                  (k) => (
                    <span key={k} className="mkt-marquee-item">
                      <span>{t(k)}</span>
                      <em aria-hidden="true">✸</em>
                    </span>
                  ),
                )}
              </span>
            ))}
          </div>
        </div>

        {/* Four feature cards, each with its accent tile. */}
        <section className="mkt-section">
          <div className="mkt-container">
            <div className="mkt-section-head">
              <h2>{t("mkt.featTitle")}</h2>
            </div>
            <div className="mkt-feat-grid">
              {(
                [
                  ["mkt.feat1Title", "mkt.feat1Desc", IconGlobe, "lemon"],
                  ["mkt.feat2Title", "mkt.feat2Desc", IconInbox, "mint"],
                  ["mkt.feat3Title", "mkt.feat3Desc", IconSparkles, "violet"],
                  ["mkt.feat4Title", "mkt.feat4Desc", IconCloud, "sky"],
                ] as const
              ).map(([title, desc, Ico, tone]) => (
                <article key={title} className="mkt-feat-card">
                  <span className={`mkt-feat-ico ${FEAT_ICO_CLS[tone]}`} aria-hidden="true">
                    <Ico size={24} />
                  </span>
                  <h3>{t(title)}</h3>
                  <p>{t(desc)}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* Trust Metrics Band */}
        <section className="mkt-stats-band" aria-label={t("mkt.highlights")}>
          <div className="mkt-container">
            <div className="mkt-stats-grid">
              <div className="mkt-stat-card">
                <strong>{t("mkt.stat1Val")}</strong>
                <span>{t("mkt.stat1Label")}</span>
              </div>
              <div className="mkt-stat-card">
                <strong>{t("mkt.stat2Val")}</strong>
                <span>{t("mkt.stat2Label")}</span>
              </div>
              <div className="mkt-stat-card">
                <strong>{t("mkt.stat3Val")}</strong>
                <span>{t("mkt.stat3Label")}</span>
              </div>
              <div className="mkt-stat-card">
                <strong>{t("mkt.stat4Val")}</strong>
                <span>{t("mkt.stat4Label")}</span>
              </div>
            </div>
          </div>
        </section>

        {/* 3 Alternating Theme-Native Product & Architecture Showcases */}
        <section className="mkt-showcase-section">
          <div className="mkt-container">
            <div className="mkt-showcase-stack">
              {/* Showcase 1: Sovereign Cloudflare BYOC Architecture Diagram */}
              <div className="mkt-showcase-row">
                <div className="mkt-showcase-media">
                  <ByocArchitectureDiagram isVi={isVi} />
                </div>
                <div className="mkt-showcase-copy">
                  <span className="mkt-tag-pill">
                    <IconCloud size={13} />
                    <span>{t("mkt.show1Tag")}</span>
                  </span>
                  <h2>{t("mkt.show1Title")}</h2>
                  <p>{t("mkt.show1Desc")}</p>
                  <ul className="mkt-check-list">
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show1Bullet1")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show1Bullet2")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show1Bullet3")}</span>
                    </li>
                  </ul>
                </div>
              </div>

              {/* Showcase 2: Dual-Brain AI Engine Mockup */}
              <div className="mkt-showcase-row is-reversed">
                <div className="mkt-showcase-media">
                  <DualBrainAiShowcase isVi={isVi} />
                </div>
                <div className="mkt-showcase-copy">
                  <span className="mkt-tag-pill is-ai">
                    <IconSparkles size={13} />
                    <span>{t("mkt.show2Tag")}</span>
                  </span>
                  <h2>{t("mkt.show2Title")}</h2>
                  <p>{t("mkt.show2Desc")}</p>
                  <ul className="mkt-check-list">
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show2Bullet1")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show2Bullet2")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show2Bullet3")}</span>
                    </li>
                  </ul>
                </div>
              </div>

              {/* Showcase 3: Zero-Trust Deliverability & Security Scorecard */}
              <div className="mkt-showcase-row">
                <div className="mkt-showcase-media">
                  <SecurityScorecardShowcase isVi={isVi} />
                </div>
                <div className="mkt-showcase-copy">
                  <span className="mkt-tag-pill">
                    <IconShieldCheck size={13} />
                    <span>{t("mkt.show3Tag")}</span>
                  </span>
                  <h2>{t("mkt.show3Title")}</h2>
                  <p>{t("mkt.show3Desc")}</p>
                  <ul className="mkt-check-list">
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show3Bullet1")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show3Bullet2")}</span>
                    </li>
                    <li>
                      <IconCheckCircle size={17} />
                      <span>{t("mkt.show3Bullet3")}</span>
                    </li>
                  </ul>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* 3-Step 60-Second Automated Setup */}
        <section className="mkt-section is-tinted">
          <div className="mkt-container">
            <div className="mkt-section-head">
              <h2>{t("mkt.howTitle")}</h2>
              <p>{t("mkt.howSubtitle")}</p>
            </div>
            <div className="mkt-grid-3">
              <div className="mkt-feature-card">
                <div className="mkt-step-top">
                  <div className="mkt-step-num">01</div>
                  <IconKey size={18} className="mkt-step-icon" />
                </div>
                <h3>{t("mkt.step1Title")}</h3>
                <p className="mkt-feature-desc">{t("mkt.step1Desc")}</p>
              </div>
              <div className="mkt-feature-card">
                <div className="mkt-step-top">
                  <div className="mkt-step-num">02</div>
                  <IconCloud size={18} className="mkt-step-icon" />
                </div>
                <h3>{t("mkt.step2Title")}</h3>
                <p className="mkt-feature-desc">{t("mkt.step2Desc")}</p>
              </div>
              <div className="mkt-feature-card">
                <div className="mkt-step-top">
                  <div className="mkt-step-num">03</div>
                  <IconShieldCheck size={18} className="mkt-step-icon" />
                </div>
                <h3>{t("mkt.step3Title")}</h3>
                <p className="mkt-feature-desc">{t("mkt.step3Desc")}</p>
              </div>
            </div>
          </div>
        </section>

        {/* High-Contrast Sovereign Obsidian Bottom CTA Banner */}
        <section className="mkt-cta-band">
          <div className="mkt-container">
            <div className="mkt-cta-card">
              <h2>{t("mkt.bottomCtaTitle")}</h2>
              <p>{t("mkt.bottomCtaDesc")}</p>
              <div className="mkt-hero-cta centered">
                <Link to={startTo} className="btn primary lg">
                  {t("mkt.heroPrimaryCta")} →
                </Link>
                <Link to="/pricing" className="btn lg">
                  {t("mkt.heroSecondaryCta")}
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>

      <PublicFooter authenticated={authenticated} />
    </div>
  );
}
