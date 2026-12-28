# apps/temp — MailVault Temp (`mailvault-temp`)

Standalone disposable-inbox plane, built to run entirely on **Cloudflare Workers Free** in a
**separate Cloudflare account**. Design: `DESIGN.md` (MailVault Temp MVP). Owner go-live steps:
[`SETUP.md`](./SETUP.md).

This folder is its own **npm** project (own `package-lock.json`), excluded from the pnpm
workspace. The main CI verifies it; the main deploy job never deploys it.

```
src/index.ts            fetch (only /api/*, /admin/* — pages are static assets), email(), scheduled()
src/inbox/do.ts         TempInbox: one SQLite Durable Object per inbox, WS hibernation, alarm purge
src/ingest/email.ts     email(): size → HMAC/slot check (no DO) → mode → rate limit → mime-lite → DO
src/ingest/mime-lite.ts byte-capped header/body/charset parse for OTP + links + auth verdict
src/ingest/otp.ts       copy of apps/worker/src/mail/otp.ts (+ JA keywords)
src/ingest/address.ts   {adj}.{noun}.{slot}{hmac} addresses
src/http/api.ts         /api/v1/* + /admin/* (minimal router, no framework)
src/budget/*            GREEN/AMBER/RED/BLACK thresholds + 5-minute cron
site/                   static site build (VI default, EN, JA) + app island (site/app)
test/unit, test/integration   vitest; integration boots the worker in workerd via Miniflare
e2e/                    Playwright smoke + screenshot script against `wrangler dev`
scripts/domain-onboard.mjs    manual Email Routing onboarding for one pool domain
```

## Local

```bash
npm ci
npm run typecheck
npm test                     # unit + integration (workerd)
bash e2e/serve.sh            # http://127.0.0.1:8790/vi/  (dev bypasses Turnstile with cf=dev)
npx playwright test          # smoke, desktop 1440 + phone 390
```

Send a test mail to a local inbox:

```bash
curl -X POST "http://127.0.0.1:8790/cdn-cgi/local/email?from=a@example.com&to=<address>" --data-binary @mail.eml
```
