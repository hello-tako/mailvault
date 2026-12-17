import { useEffect, useState } from "react";
import type { LocalPartPhrases, RulePhrases } from "@mailvault/shared/constants";
import { en } from "./i18n-en";

/**
 * A string layer, deliberately not a framework.
 *
 * English is the source of truth and is bundled eagerly as the fallback dictionary so
 * `t()` stays synchronous from frame 1. Vietnamese lives in `./i18n-vi` and is loaded
 * lazily via `initI18n()` (call before `createRoot` in `main.tsx`) and `setLang("vi")`.
 *
 * Three kinds of text deliberately stay English: technical names (SPF, DKIM, MX, OTP,
 * Cloudflare, Email Routing), errors the Cloudflare API wrote verbatim, and `appliedRuleNote`
 * — the words a rule had at the moment it filed a message, stored with the message. The
 * last one cannot be translated after the fact without rewriting history.
 */

export type Lang = "en" | "vi";
export const LANGS: Lang[] = ["vi", "en"];
const STORAGE_KEY = "mailvault-lang";

type Dict = Record<string, string>;

export { en };

let viDict: Dict | null = null;
let viPromise: Promise<Dict> | null = null;

function notify(): void {
  for (const fn of listeners) fn();
}

function loadVi(): Promise<Dict> {
  if (viDict) return Promise.resolve(viDict);
  if (!viPromise) {
    viPromise = import("./i18n-vi")
      .then((mod) => {
        viDict = mod.vi;
        return mod.vi;
      })
      .catch((err: unknown) => {
        viPromise = null;
        throw err;
      });
  }
  return viPromise;
}

export function detectLang(browserLanguage: string, stored: string | null): Lang {
  if (stored === "en" || stored === "vi") return stored;
  return String(browserLanguage).toLowerCase().startsWith("vi") ? "vi" : "en";
}

function readStored(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

let current: Lang = detectLang(
  typeof navigator !== "undefined" ? navigator.language : "en",
  readStored(),
);
const listeners = new Set<() => void>();

if (typeof document !== "undefined") document.documentElement.lang = current;

if (current === "vi") {
  void loadVi()
    .then(() => {
      if (current === "vi") notify();
    })
    .catch(() => undefined);
}

/**
 * Ensures the active locale's dictionary chunk is loaded before the first render.
 * Safe to call repeatedly; concurrent calls share the same dynamic import promise.
 */
export async function initI18n(): Promise<void> {
  if (current === "vi") {
    await loadVi();
    if (current === "vi") notify();
  }
}

export function lang(): Lang {
  return current;
}

export function setLang(next: Lang): void {
  current = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* private mode: the choice just won't survive a reload */
  }
  if (typeof document !== "undefined") document.documentElement.lang = next;
  tellServiceWorker(next);
  notify();
  if (next === "vi" && !viDict) {
    void loadVi()
      .then(() => {
        if (current === "vi") notify();
      })
      .catch(() => undefined);
  }
}

/**
 * The service worker has no access to localStorage, so it cannot look the choice up
 * itself. It is told on every change and on startup; until it hears, it uses the browser
 * language — which is exactly what the app itself would have chosen.
 */
export function tellServiceWorker(next: Lang): void {
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: "mailvault-lang", value: next });
  } catch {
    /* no worker registered yet */
  }
}

export function t(key: string, vars?: Record<string, string | number>): string {
  const dict = current === "vi" ? viDict : en;
  const raw = dict?.[key] ?? en[key] ?? key;
  if (!vars) return raw;
  return raw.replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? ""));
}

/** Re-renders the tree when the language changes; every string is read through `t()`. */
export function useLang(): Lang {
  const [, force] = useState(0);
  useEffect(() => {
    const bump = () => force((n) => n + 1);
    listeners.add(bump);
    return () => {
      listeners.delete(bump);
    };
  }, []);
  return current;
}

export function languageName(l: Lang): string {
  return l === "vi" ? "Tiếng Việt" : "English";
}

/** Phrases for the one validator that runs live in the form, so the reason is in the UI language. */
export function localPartPhrases(): LocalPartPhrases {
  return {
    empty: t("lp.empty"),
    tooLong: (max, n) => t("lp.tooLong", { max, n }),
    badChar: (c) => t("lp.badChar", { c }),
    doubleDot: t("lp.doubleDot"),
    startsWith: t("lp.startsWith"),
    endsWith: t("lp.endsWith"),
    reserved: (v) => t("lp.reserved", { v }),
  };
}

/** The same, for the sentence that describes a rule. */
export function rulePhrases(): RulePhrases {
  return {
    from: (domain) => t("rule.phFrom", { domain }),
    subjectContains: (s) => t("rule.phSubject", { s }),
    inDomain: t("rule.phDomain"),
    onAlias: t("rule.phAlias"),
    withCode: t("rule.phWithCode"),
    withoutCode: t("rule.phNoCode"),
    withAttachment: t("rule.phWithAtt"),
    withoutAttachment: t("rule.phNoAtt"),
    archived: t("rule.phArchived"),
    tagged: (tag) => t("rule.phTagged", { t: tag }),
    join: t("rule.phJoin"),
    byRule: t("rule.phBy"),
    everything: t("rule.phAll"),
  };
}
