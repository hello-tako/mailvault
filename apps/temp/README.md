# apps/temp — MailVault Temp (`mailvault-temp`)

Disposable-inbox **API + email backend**, built to run entirely on **Cloudflare Workers Free**
in a **separate Cloudflare account**. It has no site: its only UI is the Tempmail card on the
MailVault landing (`apps/web/src/components/temp/`), which calls this API cross-origin
(owner decision 2026-12-28). Pool domains (e.g. `cskh.dev`) only receive mail; any web request
to them is a 301 to the landing. Owner go-live steps: [`SETUP.md`](./SETUP.md). Strategy:
`plan/DIFFERENTIATION.md` T1–T5.

This folder is its own **npm** project (own `package-lock.json`), excluded from the pnpm
workspace. The main CI verifies it; the main deploy job never deploys it.

```
src/index.ts            fetch: /api/*, /admin/* (CORS allowlist) — anything else 301 → landing; email(); scheduled()
src/config.ts           limits, CORS allowlist (landing origins), owner-domain deny-list for the pool
src/inbox/do.ts         TempInbox: one SQLite DO per inbox, WS hibernation, alarm purge, sealed storage
src/seal.ts             Sealed Inbox envelope (ECDH P-256 → HKDF → AES-256-GCM); copy in apps/web
src/acceptance.ts       Acceptance Map: (site, pool domain, day) counts, buffered, D1 0003
src/guard/network.ts    people-only layer: hosting-ASN list, /24·/48 prefixes
src/ingest/email.ts     email(): size → HMAC/slot (no DO) → mode → rate limit → mime-lite → DO → map
src/ingest/mime-lite.ts byte-capped header/body/charset parse for OTP + links + auth verdict
src/ingest/site.ts      PSL-lite registrable domain + "where are you signing up?" query parsing
src/http/api.ts         /api/v1/* + /admin/* (minimal router, no framework)
src/budget/*            GREEN/AMBER/RED/BLACK thresholds + 5-minute cron (+ acceptance retention)
test/unit, test/integration, test/bench   vitest; integration boots the worker in workerd
e2e/                    Playwright: the landing card (main worker) ↔ this API, 1440 + 390; shots.ts
scripts/domain-onboard.mjs    manual Email Routing onboarding for one pool domain
```

## API (all behind the landing's Origin; creation also behind Turnstile)

| Route | Auth | What |
|---|---|---|
| `GET /api/v1/inbox/connect` (WS) | Turnstile + Origin (create) or `bearer.` subprotocol (resume) | create/resume; `seal=<P-256 pub>` makes a sealed inbox |
| `GET /api/v1/inbox`, `…/messages/:id/raw`, `POST …/extend`, `DELETE /api/v1/inbox` | bearer | list (ETag), raw (ciphertext when sealed), extend, delete |
| `POST /api/v1/claim?w=keep\|blocked` | bearer | MailVault sign-up `path` + `url` with the signed claim ticket |
| `GET /api/v1/acceptance?q=` | bearer | Acceptance Map lookup |
| `POST /api/v1/rejected` | bearer | "this site refused my address" signal |
| `GET /api/v1/status`, `POST /api/v1/waitlist`, `POST /api/v1/report` | — | mode, waitlist (PoW), abuse report |
| `POST /api/v1/inboxes` | — | **dev/test only** (404 in production: no keyless create) |

## Local

```bash
npm ci
npm run typecheck
npm test                     # unit + integration (workerd) + CPU benches
# e2e: build the landing against the local API, then run both servers
(cd ../.. && VITE_TEMP_API=http://127.0.0.1:8790 VITE_TEMP_SITEKEY= pnpm build:web)
npx playwright test          # starts e2e/serve.sh (API :8790) + e2e/serve-web.sh (landing :8791)
```

Send a test mail to a local inbox:

```bash
curl -X POST "http://127.0.0.1:8790/cdn-cgi/local/email?from=a@example.com&to=<address>" --data-binary @mail.eml
```
