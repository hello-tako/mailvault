import { domainHueClass, domainMonogram, isHexColor } from "../../lib/domainIdentity";

/** A sender's initials on a 10-hue Vault Atelier disc — vibrant, distinct identity at a glance. */
export function Monogram({ name, large }: { name: string; large?: boolean }) {
  const clean = name.trim().replace(/^"+|"+$/g, "");
  const initials = domainMonogram(clean);
  const hueClass = domainHueClass(clean);
  return (
    <span
      className={`mono-avatar ${hueClass} ${large ? "mono-avatar--lg" : ""}`.trim()}
      aria-hidden="true"
    >
      {initials}
    </span>
  );
}

/** Crisp rounded-square domain monogram badge with optional custom `#rrggbb` accent override. */
export function DomainBadge({
  name,
  accentColor,
  size = "md",
  className = "",
}: {
  name: string;
  accentColor?: string | null;
  size?: "sm" | "md";
  className?: string;
}) {
  const monogram = domainMonogram(name);
  const hasCustom = isHexColor(accentColor);
  const sizeClass = size === "sm" ? "domain-badge--sm" : "domain-badge--md";
  const hueClass = domainHueClass(name);
  return (
    <span
      className={`domain-badge ${sizeClass} ${hasCustom ? "domain-badge--custom" : hueClass} ${className}`.trim()}
      aria-hidden="true"
      style={hasCustom ? cssVars({ "--domain-accent": accentColor.trim() }) : undefined}
    >
      {monogram}
    </span>
  );
}


/** Typed helper for the only inline style the system allows: CSS custom properties. */
export function cssVars(vars: Record<`--${string}`, string | number>): React.CSSProperties {
  return vars as React.CSSProperties;
}

/** A person or account disc: photo when there is one, initial on an identity hue otherwise. */
export function Avatar({
  name,
  src,
  size = "md",
  title,
}: {
  name: string;
  src?: string | null;
  size?: "sm" | "md";
  title?: string;
}) {
  const initial = (name.trim()[0] ?? "M").toUpperCase();
  return (
    <span className={`avatar ${size === "sm" ? "sm" : ""} ${domainHueClass(name)}`.trim()} title={title}>
      {src ? <img src={src} alt="" /> : initial}
    </span>
  );
}
