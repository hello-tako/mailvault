import { type ReactNode, type SVGProps } from "react";

/**
 * Bespoke crisp 1.75px-stroke SVG icon set + MailVault sovereign emblem.
 * No external icon font or bundle overhead; every monochrome icon inherits `currentColor`.
 */

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Icon({ size = 20, children, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

/**
 * Sovereign MailVault emblem: geometric vault shield folded around a modern envelope wing
 * with Cobalt Sapphire & Deep Indigo gradient. Matches `/favicon.svg` 1:1.
 */
export function VaultMark({ size = 28, ...rest }: IconProps) {
  // Neo-pop mark: a lemon tile with an ink outline, hard shadow and envelope glyph.
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 34 34"
      fill="none"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      <rect x="4" y="4" width="28" height="28" rx="8" fill="#141414" />
      <rect x="1.5" y="1.5" width="28" height="28" rx="8" fill="#FFE14D" stroke="#141414" strokeWidth="2.4" />
      <rect x="8" y="10" width="15" height="11" rx="2" fill="#ffffff" stroke="#141414" strokeWidth="2" />
      <path d="M8.8 11.2 15.5 16.2l6.7-5" stroke="#141414" strokeWidth="2" strokeLinejoin="round" />
      <circle cx="24.5" cy="8" r="3.4" fill="#FF6B4A" stroke="#141414" strokeWidth="1.8" />
    </svg>
  );
}

/* ── Navigation & Workspace Icons ───────────────────────────────────────── */

export function IconGauge(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M4 18a8 8 0 1 1 16 0" />
      <path d="m14.5 10.5-3.2 3.7" />
      <circle cx="12" cy="14.6" r="1.1" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function IconGlobe(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="12" cy="12" r="8.2" />
      <path d="M3.8 12h16.4M12 3.8c2.4 2.6 2.4 13.8 0 16.4M12 3.8c-2.4 2.6-2.4 13.8 0 16.4" />
    </Icon>
  );
}

export function IconAlias(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="12" cy="12" r="3.4" />
      <path d="M15.4 12v1.6a2.4 2.4 0 0 0 4.8 0V12a8.2 8.2 0 1 0-4.6 7.3" />
    </Icon>
  );
}

export function IconInbox(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M3.6 13.5 6 5.4A1.8 1.8 0 0 1 7.7 4h8.6a1.8 1.8 0 0 1 1.7 1.4l2.4 8.1" />
      <path d="M3.6 13.5h4.1l1 2.4h6.6l1-2.4h4.1v4.3a2 2 0 0 1-2 2H5.6a2 2 0 0 1-2-2z" />
    </Icon>
  );
}

export function IconSliders(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M5 6h14M5 12h14M5 18h14" />
      <circle cx="9.5" cy="6" r="2" fill="var(--surface)" />
      <circle cx="15" cy="12" r="2" fill="var(--surface)" />
      <circle cx="8" cy="18" r="2" fill="var(--surface)" />
    </Icon>
  );
}

export function IconUsers(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="9" cy="8.5" r="3.2" />
      <path d="M3.5 19a5.5 5.5 0 0 1 11 0" />
      <circle cx="16.5" cy="9.5" r="2.4" />
      <path d="M16 14.5a4.5 4.5 0 0 1 4.5 4.5" />
    </Icon>
  );
}

export function IconSearch(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.8-3.8" />
    </Icon>
  );
}

export function IconBuilding(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M4 20h16" />
      <path d="M6 20V5.5A1.5 1.5 0 0 1 7.5 4h9A1.5 1.5 0 0 1 18 5.5V20" />
      <path d="M9.5 8h1M13.5 8h1M9.5 12h1M13.5 12h1M10.5 20v-3.5a1.5 1.5 0 0 1 3 0V20" />
    </Icon>
  );
}

export function IconSwitch(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m7 9 5-5 5 5" />
      <path d="m7 15 5 5 5-5" />
    </Icon>
  );
}

/* ── Mail Actions & Commercial SaaS Icons ───────────────────────────────── */

export function IconCompose(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
    </Icon>
  );
}

export function IconReply(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M9 14 4 9l5-5" />
      <path d="M20 20v-5a6 6 0 0 0-6-6H4" />
    </Icon>
  );
}

export function IconReplyAll(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M7 14 2 9l5-5" />
      <path d="M12 14 7 9l5-5" />
      <path d="M22 20v-5a6 6 0 0 0-6-6H7" />
    </Icon>
  );
}

export function IconForward(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m15 14 5-5-5-5" />
      <path d="M4 20v-5a6 6 0 0 1 6-6h10" />
    </Icon>
  );
}

export function IconStar(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m12 3.2 2.6 5.3 5.9.9-4.3 4.2 1 5.9L12 16.7 6.8 19.5l1-5.9-4.3-4.2 5.9-.9L12 3.2Z" />
    </Icon>
  );
}

export function IconSent(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m21 3-9.8 9.8" />
      <path d="m21 3-6.5 18-3.3-7.2L4 10.5 21 3Z" />
    </Icon>
  );
}

export function IconClock(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3.2 1.8" />
    </Icon>
  );
}

export function IconShieldAlert(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M12 3 4.5 6.2v5.4c0 4.8 3.2 8.7 7.5 9.9 4.3-1.2 7.5-5.1 7.5-9.9V6.2L12 3Z" />
      <path d="M12 8.5v4" />
      <circle cx="12" cy="15.8" r="0.8" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function IconTrash(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M4 6.5h16" />
      <path d="M9.5 6.5V4.8c0-.7.6-1.3 1.3-1.3h2.4c.7 0 1.3.6 1.3 1.3v1.7" />
      <path d="M6.5 6.5 7.4 19a1.8 1.8 0 0 0 1.8 1.6h5.6a1.8 1.8 0 0 0 1.8-1.6l.9-12.5" />
      <path d="M10 10.8v5.8M14 10.8v5.8" />
    </Icon>
  );
}

export function IconCloud(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M7 18.5h10.2a4.3 4.3 0 0 0 .8-8.5A6 6 0 0 0 6.5 8.5a4.5 4.5 0 0 0 .5 10Z" />
    </Icon>
  );
}

export function IconSparkles(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M12 3.5 13.7 8.3 18.5 10 13.7 11.7 12 16.5 10.3 11.7 5.5 10 10.3 8.3 12 3.5Z" />
      <path d="M18.5 15.5 19.3 17.7 21.5 18.5 19.3 19.3 18.5 21.5 17.7 19.3 15.5 18.5 17.7 17.7 18.5 15.5Z" />
    </Icon>
  );
}

/** Official 4-color Google "G" emblem for OAuth sign-in buttons. */
export function IconGoogle({ size = 18, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      <path
        d="M21.8 12.23c0-.72-.06-1.42-.18-2.09H12v3.96h5.5a4.7 4.7 0 0 1-2.04 3.09v2.56h3.3c1.93-1.78 3.04-4.4 3.04-7.52Z"
        fill="#4285F4"
      />
      <path
        d="M12 22.2c2.76 0 5.07-.91 6.76-2.45l-3.3-2.56c-.91.61-2.08.98-3.46.98-2.66 0-4.91-1.8-5.72-4.21H2.87v2.64A10.2 10.2 0 0 0 12 22.2Z"
        fill="#34A853"
      />
      <path
        d="M6.28 13.96a6.12 6.12 0 0 1 0-3.92V7.4H2.87a10.2 10.2 0 0 0 0 9.2l3.41-2.64Z"
        fill="#FBBC05"
      />
      <path
        d="M12 5.83c1.5 0 2.85.52 3.91 1.53l2.93-2.93C17.06 2.78 14.76 1.8 12 1.8A10.2 10.2 0 0 0 2.87 7.4l3.41 2.64C7.09 7.63 9.34 5.83 12 5.83Z"
        fill="#EA4335"
      />
    </svg>
  );
}

export function IconCheck(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </Icon>
  );
}

export function IconCheckCircle(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8.6 12.2 2.3 2.3 4.6-4.8" />
    </Icon>
  );
}

export function IconClose(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m6 6 12 12M18 6 6 18" />
    </Icon>
  );
}

export function IconCopy(p: IconProps) {
  return (
    <Icon {...p}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5" />
    </Icon>
  );
}

export function IconExternal(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M14.5 4.5h5v5" />
      <path d="M10.5 13.5 19.5 4.5" />
      <path d="M18.5 13.5v4.2a1.8 1.8 0 0 1-1.8 1.8H6.3a1.8 1.8 0 0 1-1.8-1.8V7.3a1.8 1.8 0 0 1 1.8-1.8h4.2" />
    </Icon>
  );
}

export function IconKey(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="8.5" cy="14.5" r="4" />
      <path d="M11.5 11.5 19.5 3.5" />
      <path d="M16.5 6.5 19 9" />
      <path d="M14 9 16 11" />
    </Icon>
  );
}

export function IconLock(p: IconProps) {
  return (
    <Icon {...p}>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2.2" />
      <path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3" />
    </Icon>
  );
}

export function IconLogOut(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M9 20H5.5A1.8 1.8 0 0 1 3.7 18.2V5.8A1.8 1.8 0 0 1 5.5 4H9" />
      <path d="M15.5 16.5 20 12l-4.5-4.5" />
      <path d="M20 12H9" />
    </Icon>
  );
}

export function IconChevronDown(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m6.5 9.5 5.5 5.5 5.5-5.5" />
    </Icon>
  );
}

export function IconChevronLeft(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m14.5 6.5-5.5 5.5 5.5 5.5" />
    </Icon>
  );
}

export function IconChevronRight(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m9.5 6.5 5.5 5.5-5.5 5.5" />
    </Icon>
  );
}

export function IconFilter(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M3.5 5.5h17l-6.6 7.4v5.3l-3.8 1.8v-7.1L3.5 5.5Z" />
    </Icon>
  );
}

export function IconMoreHorizontal(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="5.5" cy="12" r="1.35" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.35" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.35" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function IconBell(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M6.5 16.5h11l-1.4-2.2V10a4.1 4.1 0 0 0-8.2 0v4.3l-1.4 2.2Z" />
      <path d="M10 19a2 2 0 0 0 4 0" />
    </Icon>
  );
}

export function IconPlus(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M12 5v14M5 12h14" />
    </Icon>
  );
}

export function IconHeartPulse(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M19.5 12.6 12 20l-7.5-7.4a4.9 4.9 0 0 1 7-6.8l.5.5.5-.5a4.9 4.9 0 0 1 7 6.8Z" />
      <path d="M7.5 12h2.2l1.2-2.4 2.1 4.6 1.3-2.2h2.2" />
    </Icon>
  );
}

export function IconWrench(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M14.7 6.3a4.5 4.5 0 0 0-5.8 5.8L4 17a2 2 0 1 0 2.8 2.8l4.9-4.9a4.5 4.5 0 0 0 5.8-5.8l-2.6 2.6-2.8-2.8 2.6-2.6Z" />
    </Icon>
  );
}

export function IconTag(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M3.8 11.4V5.5A1.7 1.7 0 0 1 5.5 3.8h5.9a1.7 1.7 0 0 1 1.2.5l7.2 7.2a1.7 1.7 0 0 1 0 2.4l-5.9 5.9a1.7 1.7 0 0 1-2.4 0l-7.2-7.2a1.7 1.7 0 0 1-.5-1.2Z" />
      <circle cx="8.2" cy="8.2" r="1.1" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function IconPaperclip(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m19.5 10.5-7.9 7.9a4.5 4.5 0 0 1-6.4-6.4l8.6-8.6a3 3 0 0 1 4.2 4.2l-8.6 8.6a1.5 1.5 0 0 1-2.1-2.1l7.9-7.9" />
    </Icon>
  );
}

export function IconPin(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m15 4 5 5-3.5 3.5.5 4-4-4-4.5 4.5-1.5-1.5L11.5 11l-4-4 4 .5L15 4Z" />
      <path d="m4.5 19.5 4-4" />
    </Icon>
  );
}

export function IconMailCheck(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M20.5 11.5V7.3a1.8 1.8 0 0 0-1.8-1.8H5.3a1.8 1.8 0 0 0-1.8 1.8v9.4a1.8 1.8 0 0 0 1.8 1.8H12" />
      <path d="m4.5 7 7.5 5.2L19.5 7" />
      <path d="m15 18 2 2 4-4" />
    </Icon>
  );
}

export function IconArchive(p: IconProps) {
  return (
    <Icon {...p}>
      <rect x="3.5" y="4.5" width="17" height="4" rx="1" />
      <path d="M5 8.5v9.7a1.8 1.8 0 0 0 1.8 1.8h10.4a1.8 1.8 0 0 0 1.8-1.8V8.5" />
      <path d="M10 13h4" />
    </Icon>
  );
}

export function IconRefresh(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M20 11a8 8 0 1 0-2 5.3" />
      <path d="M20 5.5V11h-5.5" />
    </Icon>
  );
}

export function IconMenu(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </Icon>
  );
}

export function IconArrowLeft(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M19 12H5m6 6-6-6 6-6" />
    </Icon>
  );
}

export function IconCreditCard(p: IconProps) {
  return (
    <Icon {...p}>
      <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
      <path d="M2.5 10h19M7 15h4" />
    </Icon>
  );
}

/** A till receipt: the ledger of receipts and subscriptions. */
export function IconReceipt(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M6 2.5h12v19l-2-1.4-2 1.4-2-1.4-2 1.4-2-1.4-2 1.4v-19Z" />
      <path d="M9 7.5h6M9 11h6M9 14.5h3.5" />
    </Icon>
  );
}

export function IconShieldCheck(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M12 2.5 19.5 5.5v6c0 5-3.2 8.9-7.5 10.5C7.7 20.4 4.5 16.5 4.5 11.5v-6L12 2.5Z" />
      <path d="m8.8 12.2 2.2 2.2 4.3-4.6" />
    </Icon>
  );
}

/* ── Theme Icons ────────────────────────────────────────────────────────── */

export function IconSun(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4m0-12.8L17 7M7 17l-1.4 1.4" />
    </Icon>
  );
}

export function IconMoon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" />
    </Icon>
  );
}

export function IconAuto(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="12" cy="12" r="8.2" />
      <path d="M12 3.8v16.4" />
      <path d="M12 3.8a8.2 8.2 0 0 1 0 16.4z" fill="currentColor" stroke="none" opacity=".55" />
    </Icon>
  );
}

export function IconEye(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.8" />
    </Icon>
  );
}

export function IconEyeOff(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M3 3l18 18" />
      <path d="M10.6 10.6a2.5 2.5 0 0 0 3.5 3.5" />
      <path d="M6.7 6.7C4.2 8.3 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.8 0 3.4-.5 4.8-1.3" />
      <path d="M9.9 5.7A9.7 9.7 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16.5 16.5 0 0 1-2.5 3.3" />
    </Icon>
  );
}

/* ── Empty-state line art ───────────────────────────────────────────────── */

/* Drawn on a 96x64 grid so it holds the width of a phone card without dominating it. */
function Art({ children }: { children: ReactNode }) {
  return (
    <svg width="96" height="64" viewBox="0 0 96 64" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export function ArtMailbox() {
  return (
    <Art>
      <path d="M24 52V26a24 24 0 0 1 48 0v26" />
      <path d="M18 52h60" />
      <rect x="36" y="30" width="24" height="15" rx="2.5" />
      <path d="m36 32 12 8 12-8" />
    </Art>
  );
}

export function ArtSearch() {
  return (
    <Art>
      <path d="M22 20h34M22 30h26M22 40h18" opacity=".5" />
      <circle cx="63" cy="35" r="13" />
      <path d="m73 45 9 9" />
    </Art>
  );
}

export function ArtAlias() {
  return (
    <Art>
      <circle cx="48" cy="32" r="10" />
      <path d="M58 32v4a9 9 0 0 1 18 0v-4a28 28 0 1 0-17 25.6" />
      <path d="M20 52h14m-7-7v14" opacity=".55" />
    </Art>
  );
}

export function ArtDomain() {
  return (
    <Art>
      <circle cx="48" cy="32" r="22" />
      <path d="M26 32h44M48 10c7 8 7 36 0 44M48 10c-7 8-7 36 0 44" />
      <path d="M33 18c9 5 21 5 30 0M33 46c9-5 21-5 30 0" opacity=".55" />
    </Art>
  );
}

export function IconCommand(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3" />
    </Icon>
  );
}

export function IconGear(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </Icon>
  );
}

export function IconUser(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </Icon>
  );
}

export function IconChevronUp(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="m17.5 14.5-5.5-5.5-5.5 5.5" />
    </Icon>
  );
}

export function IconImage(p: IconProps) {
  return (
    <Icon {...p}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="m20.5 15.5-5-5-9.5 9" />
    </Icon>
  );
}

export function IconDownload(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M12 4v11M7 10l5 5 5-5M5 20h14" />
    </Icon>
  );
}
