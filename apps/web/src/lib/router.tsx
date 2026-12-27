import { useCallback, useEffect, useState } from "react";

/**
 * A ~40-line hash router. Chosen over a router dependency to keep the SPA tiny; a
 * private personal tool doesn't need history-mode routing, nested loaders, or SSR.
 * Routes live under the URL hash (e.g. #/inbox/m123) so the Worker's SPA fallback
 * serves index.html for every path and the client owns navigation.
 */
function currentLocation(): { path: string; query: URLSearchParams } {
  const hash = window.location.hash;
  if (!hash && window.location.pathname && window.location.pathname !== "/") {
    return {
      path: window.location.pathname,
      query: new URLSearchParams(window.location.search),
    };
  }
  const raw = hash.slice(1) || "/";
  const [path, qs] = raw.split("?");
  return { path: path || "/", query: new URLSearchParams(qs ?? "") };
}

export function navigate(to: string, replace = false): void {
  const target = `#${to}`;
  const sameHash = window.location.hash === target;
  if (replace) window.location.replace(target);
  else window.location.hash = target;
  if (sameHash) {
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  }
}

/** The path the address bar holds right now (not what a render last saw). */
export function currentPath(): string {
  return currentLocation().path;
}

export function useRoute(): { path: string; query: URLSearchParams } {
  const [loc, setLoc] = useState(currentLocation);
  useEffect(() => {
    const onChange = () => setLoc(currentLocation());
    window.addEventListener("hashchange", onChange);
    // The hash can move between the first render and this subscription (a fast redirect,
    // a test driving the URL); pick up whatever it is now rather than miss that change.
    setLoc((prev) => {
      const next = currentLocation();
      return next.path === prev.path && next.query.toString() === prev.query.toString() ? prev : next;
    });
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return loc;
}

/** Match "/messages/:id" against "/messages/abc" -> { id: "abc" }, or null. */
export function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const pp = pattern.split("/").filter(Boolean);
  const ap = path.split("/").filter(Boolean);
  if (pp.length !== ap.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pp.length; i++) {
    const seg = pp[i]!;
    const val = ap[i]!;
    if (seg.startsWith(":")) {
      try {
        params[seg.slice(1)] = decodeURIComponent(val);
      } catch {
        return null;
      }
    } else if (seg !== val) return null;
  }
  return params;
}

export function Link({
  to,
  className,
  children,
  onClick,
  ...rest
}: {
  to: string;
  className?: string;
  children: React.ReactNode;
  onClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void;
} & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "onClick">) {
  const handle = useCallback(
    (e: React.MouseEvent<HTMLAnchorElement>) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      onClick?.(e);
      if (e.defaultPrevented) return;
      e.preventDefault();
      navigate(to);
    },
    [to, onClick],
  );
  return (
    <a {...rest} href={`#${to}`} className={className} onClick={handle}>
      {children}
    </a>
  );
}
