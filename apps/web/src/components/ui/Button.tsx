import { Link } from "../../lib/router";

/**
 * Buttons carry their job in their colour: lemon = primary action, coral = send / CTA,
 * ink = strong secondary, violet = AI, ghost = quiet. A press sinks into the shadow.
 */
export type ButtonVariant = "default" | "primary" | "send" | "ink" | "ghost" | "danger" | "tonal" | "ai";
export type ButtonSize = "sm" | "md" | "lg";

export function buttonClass({
  variant = "default",
  size = "md",
  block = false,
  className = "",
}: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
  className?: string;
}): string {
  const v = variant === "default" ? "" : variant === "ai" ? "btn-ai" : variant;
  const s = size === "sm" ? "small" : size === "lg" ? "lg" : "";
  return ["btn", v, s, block ? "block" : "", className].filter(Boolean).join(" ");
}

export function Button({
  variant,
  size,
  block,
  className,
  type = "button",
  children,
  ...rest
}: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type={type} className={buttonClass({ variant, size, block, className })} {...rest}>
      {children}
    </button>
  );
}

/** A router link that looks like a button. */
export function ButtonLink({
  to,
  variant,
  size,
  block,
  className,
  children,
  ...rest
}: {
  to: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
  className?: string;
  children: React.ReactNode;
} & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href">) {
  return (
    <Link to={to} className={buttonClass({ variant, size, block, className })} {...rest}>
      {children}
    </Link>
  );
}

/** Square icon-only button; `label` is required because there is no visible text. */
export function IconButton({
  label,
  className = "",
  type = "button",
  children,
  ...rest
}: { label: string } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type={type} className={`icon-btn ${className}`.trim()} aria-label={label} title={label} {...rest}>
      {children}
    </button>
  );
}

/** The coral floating action button on phones (compose). */
export function Fab({
  label,
  className = "",
  children,
  ...rest
}: { label: string } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={`fab ${className}`.trim()} aria-label={label} title={label} {...rest}>
      {children}
    </button>
  );
}
