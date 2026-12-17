import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { initI18n, lang, tellServiceWorker } from "./lib/i18n";
// Fonts are bundled (CSP allows `font-src 'self' data:`) and subsetted to
// Vietnamese / Latin-ext / Latin in `./styles/base.css`.
import "./styles.css";

void initI18n().finally(() => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});

// The service worker is only useful (and only allowed) on a secure origin. Registering it
// is not consent to notifications — that happens in Settings → notifications.
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => undefined);
    // A worker has no localStorage, so the language choice has to be pushed to it.
    void navigator.serviceWorker.ready.then(() => tellServiceWorker(lang())).catch(() => undefined);
  });
}
