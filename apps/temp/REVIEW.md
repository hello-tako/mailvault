# MailVault Temp (PR #54) — review findings and status

Branch `feat/temp-plane-mvp`, app `apps/temp`. PR stays **draft**; nothing is deployed and no
Cloudflare resource exists. Code comments cite this file as `REVIEW.md <id>`.

Severity: **H** high (abuse or quota blow-up that takes the service down / costs money),
**M** medium (privacy leak, cheap abuse, wrong metering), **L** low (hardening, hygiene).

## A. Security / correctness findings

| ID | Sev | Finding | Fix | Commit | Pinned by |
|---|---|---|---|---|---|
| H1 | High | Any well-formed bearer token (WS resume, REST, replace) woke a Durable Object, so invented addresses could burn DO requests/rows for free. | Worker verifies the address HMAC + slot before touching any DO; per-address rate limit. | b054f3e | `test/integration/security.test.ts` "H1" (2 tests) |
| H2 | High | Row metering under-counted: workerd bills `CREATE TABLE` as 2 rows, and purge rows (written later by alarms) were not counted, so the day could overrun the 100k DO rows-written quota and leave purges unable to run. | Meter real cursor counts; create `msg` table lazily on first mail; reserve purge rows at write time (`purge_reserve`) and include them in the mode ratio. Migration `0002_budget_reserve.sql`. | b054f3e | `test/integration/inbox.test.ts` (4 + 3 + 1 rows, equal reserve), `test/unit/mode-config.test.ts` |
| M1 | Med | Address `{adj}.{noun}.{ttt}` could be reissued in the same hour after a purge, handing a previous user's mail-stream to a new visitor. | `{adj}.{noun}.{s}{rr}{ttt}` — 2 random chars. | b054f3e | security.test "M1" |
| M2 | Med | Old token for "replace" travelled in the URL query (ends up in logs). | Sent as `replace.<token>` WebSocket subprotocol; `?replace=` ignored. | b054f3e | security.test "M2" |
| M3 | Med | Usage flushes and D1 writes themselves were not metered; GraphQL cross-check used wrong filters/fields. | Flush every 60 s / 200 events, meter D1 writes; GraphQL uses date filters, DO duration GB-s, D1 `rowsWritten` (field names checked against the published schema, §B). | b054f3e | integration row counts; GraphQL path untested against live API |
| M4 | Med | Waitlist proof-of-work could be precomputed/replayed; no daily ceiling. | PoW bound to the UTC day; daily waitlist cap returns `busy` + `resetAt`. | b054f3e | security.test "M4" |
| M5 | Med | A socket could flood app frames (CPU + DO duration). | 60 app frames per socket, then close 4429. | b054f3e | security.test "M5" |
| M6 | Med | If a purge alarm failed (e.g. DO rows quota exhausted), expired mail could outlive its TTL. | Alarm set **before** any row is written; failed purges parked in D1 `purge_retry` and re-driven by the cron; privacy page says where the inbox key lives. | 25f3971 | security.test "M6" |
| L1 | Low | Client hung if the 4410/4409 close frame was lost. | Client handles lost close frames. | b054f3e | inbox.test "alarm expiry" (expired frame is what the app acts on); not pinned in a browser test |
| L2 | Low | Raw `.eml` could be sniffed/rendered at the API origin. | Served as `nosniff` attachment with `CSP: sandbox`. | b054f3e | security.test "L2" |
| L3 | Low | Turnstile token accepted from any hostname. | Token only valid for the brand host it was solved on. | b054f3e | code review only (`src/guard/guards.ts`); no dedicated test |
| L4 | Low | Placeholder pool `sunbox.click` is a real third-party domain; production would also accept `.example/.test` pools. | `sunbox.example`; production ignores reserved placeholder domains and fails closed with no pool. | b054f3e | security.test "L4" |

### Additional assurance added

| Item | What | Commit |
|---|---|---|
| §A1 Reader XSS corpus | 32 hostile vectors wrapped in real MIME, rendered through the browser reader in jsdom + a real-browser hostile-mail e2e. | a49dd3b |
| §B2 `email()` CPU benchmark | Synthetic 200-mail corpus; measures process CPU (best of 3) so a loaded CI runner can't fail it. Target p99 < 5 ms. | a71834c, e7cd7b9, 2ccb2fb |
| OG cards | Static 1200×630 PNG per locale (`scripts/og.mjs`, committed). | a71834c |
| Ops workflows | Read-only blocklist check, DNS health, weekly report; no-op unless `TEMP_OPS_ENABLED=true`. | 66c6030 |
| Claim link | Temp signs `{local, locale, exp}` with `CLAIM_SECRET`; MailVault main verifies at `POST /api/saas/temp-claim` (`TEMP_CLAIM_SECRET`, off when unset); register page shows the suggestion and stores it in `sessionStorage["mailvault-temp-claim"]`; onboarding pre-fills the primary name from it. Shared test vector. | 3da7fc4, 0bf3df0 |
| Visual | Reader code box on phone; waitlist/remind form button aligned to input height (was offset 12 px by the upsell margin); phone progress bar gets its own row; busy-page card padding consistent. | f9e6952, 96b06d1 |

## B. Capacity (corrected)

Tightest Workers Free quota is **DO rows written, 100k/day**. A typical visitor with 1 mail
writes 4 (create: schema 2 + insert 1 + alarm 1) + 3 (first mail: lazy table 2 + insert 1)
= 7 rows and reserves 7 more for its purge = **14 rows**. RED (no new inboxes) starts at 80 %:
80,000 / 14 ≈ **5,700 → ~6,000 active visitors/day** (≈5,000 with 2 mails each).
The original design figure of **15k/day is not reachable on Workers Free**; Workers Paid
($5/mo) removes the cap (see SETUP "Move to Workers Paid").

## C. Remaining (not fixable in code / unverified)

| Item | Owner | Notes |
|---|---|---|
| Legal pages (Terms, Privacy, AUP, Law-enforcement) | Owner + lawyer | Drafts only; need operator identity, address/contact, governing law & jurisdiction, data-request process. |
| Purge re-drive when a DO cannot start at all | Unverified | If DO requests (not rows) are exhausted, the cron's re-drive also fails until the daily reset; covered in Miniflare only, not on real Cloudflare. Mail stays undeliverable/unreadable meanwhile but rows persist past TTL until reset. |
| Rate Limiting binding on Free | Unverified | `wrangler deploy --dry-run` passes; real deploy may reject `ratelimits` on Free. Code fails open; Turnstile + daily cap still apply. |
| Real `email()` CPU p99 | Unverified | Bench is local; watch Workers Logs after go-live (target < 5 ms, move to Paid if > 7 ms). |
| Claim pre-fill across tabs | Known limit | Onboarding reads `sessionStorage`, so the suggested name only pre-fills when onboarding continues in the sign-up tab; a verification link opened in a new tab starts with the default. |
| Capacity vs design | Decision | ~6,000/day on Free vs 15k design (§B). |
| Owner-provided inputs | Owner | Separate free CF account, 3–5 pool + 1 brand domain, D1 id, Turnstile keys, secrets, `TEMP_CLAIM_SECRET` on MailVault main, repo vars/secrets for workflows — see `apps/temp/SETUP.md`. |
