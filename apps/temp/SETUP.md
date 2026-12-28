# MailVault Temp — owner setup

> ## Change of 2026-12-28 (PR "temp bets"): API + email backend only
>
> Owner decision: Tempmail is **a card on the MailVault landing** (`apps/web`, component
> `src/components/temp/TempMailCard.tsx`), not a site. This worker no longer ships pages or
> static assets. What that means for go-live, in order:
>
> 1. **Migrations:** apply `0003_acceptance.sql` (Acceptance Map) on `mailvault-temp-db`:
>    `npx wrangler d1 migrations apply mailvault-temp-db --remote` (temp account, proxy unset).
> 2. **Deploy the worker** (`npx wrangler deploy`); `npm run build` is now only a dry-run. The
>    API host is `https://mailvault-temp.netungnguyen.workers.dev` (keep `workers_dev: true`).
>    `cskh.dev` stays a custom-domain route but every non-API request there is a **301 to the
>    landing** (`/abuse`, `/policy` → `#/temp-policy`). Email Routing catch-all stays as is.
> 3. **Rate-limit bindings** `TEMP_ASN` (41004), `TEMP_DC` (41005), `TEMP_NET` (41006) are new
>    (people-only layer). Same Free-plan caveat as the other three (fail open if refused).
> 4. **Turnstile widget hostnames:** add `mail.tung.codes`, `mail.tungjp.store`,
>    `mail.omnipos.tech` to the "MailVault Temp" widget (Cloudflare dash → Turnstile). The
>    worker now accepts a token only when it was solved on one of those hosts.
> 5. **CORS allowlist** is `DEFAULT_ALLOWED_ORIGINS` in `src/config.ts` (the three landing
>    origins). Add a preview origin with the `ALLOWED_ORIGINS` var if needed. Pool domains are
>    never allowed origins.
> 6. **MAILVAULT_URL** secret = `https://mail.tung.codes` (used for the 301 and the absolute
>    claim URL; the card itself uses the same-origin `path`). Defaults to that if unset.
> 7. **Main MailVault deploy** (needs owner approval, not part of this temp deploy): the
>    landing card ships with `apps/web`; the main worker's CSP now allows the temp API origin
>    (`TEMP_API_ORIGIN`, default the workers.dev host above) for fetch/WebSocket and
>    `https://challenges.cloudflare.com` for the Turnstile script/frame. Build-time overrides
>    for the card: `VITE_TEMP_API`, `VITE_TEMP_SITEKEY` (defaults are the live values).
> 8. **Pool domains** are a list: `POOL_DOMAINS` (bootstrap) or rows in D1 `domains` via
>    `POST /admin/domains` (wins once one is active). `cskh.dev` is just the first.
>
> Everything below about a brand domain, the static site, `build:site`, OG cards and
> `SITE_ORIGIN` is **obsolete** and kept only as history.

> **Live since 2026-12-28:** account `a8d5bbfdd24f6b24ffc988b622216ea7` (Free), pool + brand
> `cskh.dev` (custom domain) and `mailvault-temp.netungnguyen.workers.dev`, D1
> `92b25798-c18e-49dd-8a35-a8c0f89315ec` (APAC, migrations 0001+0002), Turnstile site key
> `0x4AAAAAAHEykG1XqXKn26kI`, Email Routing catch-all → worker. Steps below remain the
> reference for adding domains or rebuilding.

Everything in this PR runs locally and in CI. **Nothing is deployed and no Cloudflare
resource exists yet.** These are the exact steps the owner does once, by hand, to go live.
Design: `DESIGN.md` §0–§23 (MailVault Temp on Workers Free).

Rules that hold throughout:

- Use a **new, separate, free Cloudflare account** that only holds tempmail. Never the
  MailVault account, never its API token.
- **Never** use the owner's real domains (or any subdomain of them) as pool or brand
  domains. The worker, the admin API, the onboarding script and a unit test all refuse them.
- Pool domains only receive mail. There is no `send_email` binding.

---

## 1. Create the temp Cloudflare account (free)

1. Sign up at https://dash.cloudflare.com/sign-up with an email used only for this
   (for example a MailVault mailbox alias). Free plan, no card needed for Workers Free.
2. Note the **Account ID** (dashboard → Workers & Pages → right sidebar).

## 2. Buy domains (owner spends the money)

| What | How many | Notes |
|---|---|---|
| Pool domains | 3–5 to start | Cheap TLDs are fine (`.click`, `.xyz`, `.top`…). They will get blocklisted over time; that is expected. Distinct registrable domains, not subdomains of one. |
| Brand domain | 1 | Hosts the site + API (e.g. `temp-something.com`). Not a pool domain. |

For each domain: add it as a site on the **temp account** (Free plan) and switch the
nameservers at the registrar. Wait until the zone shows **Active**.

## 3. Local tooling, signed in to the temp account

```bash
cd apps/temp
npm ci
npx wrangler login      # log in as the TEMP account
npx wrangler whoami     # must show the temp account id, NOT the MailVault one
```

## 4. Fill `wrangler.jsonc`

| Field | Value |
|---|---|
| `account_id` | temp Account ID from step 1 |
| `d1_databases[0].database_id` | output of `npx wrangler d1 create mailvault-temp-db` |
| `routes` | uncomment, set `"pattern": "<brand domain>"` (custom domain) |
| `workers_dev` | `false` once the brand route works (the per-IP daily cap needs a custom domain) |
| `vars.POOL_DOMAINS` | comma list of the pool domains (bootstrap; D1 `domains` wins once filled) |
| `vars.SITE_ORIGIN` | `https://<brand domain>` |
| `MAILVAULT_URL` | MailVault main product origin used by the claim / CTA links. Set it as a **secret** (`wrangler secret put MAILVAULT_URL`), never in `vars`: owner domains must not appear in this file (the mode-config guard test fails). |

Then create the schema (applies **both** migrations: `0001_init.sql` and
`0002_budget_reserve.sql` — the purge reserve / D1-write / waitlist counters and the
`purge_retry` table; the worker expects both, see `REVIEW.md` H2/M6):

```bash
npx wrangler d1 migrations apply mailvault-temp-db --remote
npx wrangler d1 migrations list mailvault-temp-db --remote   # must show 0001 and 0002 applied
```

## 5. Turnstile

Dashboard → Turnstile → Add widget → mode **Managed**, hostname = brand domain.

- **Site key** (public): passed at build time as `TURNSTILE_SITE_KEY`.
- **Secret key**: `npx wrangler secret put TURNSTILE_SECRET`.

Without the secret, production refuses every inbox create (fail-closed by design).

## 6. Secrets

Generate each with `openssl rand -base64 32` and set with `npx wrangler secret put <NAME>`:

| Secret | Purpose |
|---|---|
| `ADDR_KEY` | HMAC key for addresses (rotating it invalidates live addresses: do it at a quiet hour) |
| `IP_SALT` | daily-salted IP hashing (raw IPs are never stored) |
| `CLAIM_SECRET` | signs claim tickets to MailVault (`/register?src=temp&claim=…`); set the **same value** as `TEMP_CLAIM_SECRET` on MailVault main (step 6b) |
| `ADMIN_TOKEN` | Bearer for `/admin/*` (≥ 24 chars) |
| `TURNSTILE_SECRET` | step 5 |
| `CF_ANALYTICS_TOKEN` + `CF_ACCOUNT_ID` | optional: Account Analytics **Read** token on the temp account; lets the 5-minute cron cross-check usage with GraphQL Analytics. Without it the cron uses the worker's own metering only. |

### 6b. Claim link on MailVault main (the MailVault account, not the temp one)

The receiver ships in this PR (`POST /api/saas/temp-claim`, register-page banner, onboarding
pre-fills the primary name from `sessionStorage["mailvault-temp-claim"]`). It is **off**
(`{ enabled: false }`) until the main worker has the secret:

```bash
cd apps/worker
npx wrangler secret put TEMP_CLAIM_SECRET   # same value as the temp worker's CLAIM_SECRET
```

Rotate both together; tickets signed with the old value stop verifying (they live 15 minutes).
The onboarding pre-fill reads `sessionStorage`, so it only applies when onboarding continues in
the same tab as sign-up (an email-verification link opened in a new tab starts without it).

Check the **Rate Limiting** binding: `npx wrangler deploy --dry-run` passes locally, but if the
real deploy rejects `ratelimits` on the Free plan, delete that block from `wrangler.jsonc`. The
code fails open without it; Turnstile + the daily cap still apply.

## 7. Build and deploy (manual)

```bash
cd apps/temp
SITE_ORIGIN=https://<brand domain> \
TURNSTILE_SITE_KEY=<site key> \
MAILVAULT_URL=https://<mailvault origin> \
CF_BEACON_TOKEN=<optional Web Analytics token> \
npx wrangler deploy   # (2026-12-28: no site build any more)
```

(Or enable `.github/workflows/temp-deploy.yml`: add repo secrets `TEMP_CF_API_TOKEN`,
`TEMP_CF_ACCOUNT_ID`, variables `TEMP_SITE_ORIGIN`, `TEMP_TURNSTILE_SITE_KEY`,
`TEMP_MAILVAULT_URL`, set variable `TEMP_DEPLOY_ENABLED=true`, then run it by hand. It
is `workflow_dispatch` only; the main CI never deploys `mailvault-temp`.)

### 7b. Ops workflows (optional, read-only)

`temp-blocklist.yml` (daily 03:17 UTC), `temp-dns-health.yml` (every 6 h) and
`temp-weekly-report.yml` (Mon 01:05 UTC) do nothing until repository variable
`TEMP_OPS_ENABLED=true`. They never write to Cloudflare; results land in the job summary.

| Kind | Name | Used by |
|---|---|---|
| variable | `TEMP_OPS_ENABLED` = `true` | all three (gate) |
| variable | `TEMP_ADMIN_URL` = `https://<brand domain>` | all three |
| variable | `TEMP_POOL_DOMAINS` = comma list | blocklist, DNS health |
| variable | `TEMP_SITE_ORIGIN` = `https://<brand domain>` | DNS health (also deploy) |
| secret | `TEMP_ADMIN_TOKEN` (= worker `ADMIN_TOKEN`) | all three |
| secret | `TEMP_CF_ACCOUNT_ID` | weekly report (also deploy) |
| secret | `TEMP_CF_ANALYTICS_TOKEN` (Account Analytics Read, temp account) | weekly report |

Deploy workflow (`temp-deploy.yml`, manual) uses secrets `TEMP_CF_API_TOKEN`, `TEMP_CF_ACCOUNT_ID` and
variables `TEMP_DEPLOY_ENABLED`, `TEMP_SITE_ORIGIN`, `TEMP_TURNSTILE_SITE_KEY`, `TEMP_MAILVAULT_URL`, optional `TEMP_CF_BEACON_TOKEN`.

## 8. Email Routing for each pool domain

Create an API token **on the temp account** with: Zone Read, DNS Edit, Email Routing
Rules Edit (all zones of that account). Then per domain:

```bash
CF_API_TOKEN=… TEMP_ADMIN_URL=https://<brand domain> TEMP_ADMIN_TOKEN=<ADMIN_TOKEN> \
  node scripts/domain-onboard.mjs --domain <pool domain>           # dry run: prints the plan
CF_API_TOKEN=… TEMP_ADMIN_URL=https://<brand domain> TEMP_ADMIN_TOKEN=<ADMIN_TOKEN> \
  node scripts/domain-onboard.mjs --domain <pool domain> --apply   # enable routing, catch-all → worker, DMARC, register + activate
```

## 9. Abuse mailbox (brand domain)

On the brand domain: Email Routing → enable → custom address `abuse@<brand>` → forward to
the owner's real inbox (verify the destination address). This is the only forwarding rule;
pool domains always go to the worker.

## 10. Smoke test

1. Open `https://<brand domain>/` → an address appears within ~2 s.
2. Send a mail from Gmail to it → it shows up live with the code chip.
3. `curl -H "authorization: Bearer $ADMIN_TOKEN" https://<brand>/admin/budget` → today's counters.
4. Watch Workers Logs for `email` / `fetch` CPU time (target p99 < 5 ms).

## Operating

| Task | Command |
|---|---|
| Force a mode | `curl -X POST -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"mode_override":"RED"}' https://<brand>/admin/settings` (`null` clears) |
| Kill switch | same endpoint with `{"kill_switch":"off"}` (no creates, no mail) or `"readonly"`; `null` clears |
| Retire a domain | `PATCH /admin/domains/<d>` `{"status":"cooldown"}` → later `retired`, and set its catch-all to Drop |
| Waitlist export | `GET /admin/waitlist?since=<ISO date>` |

**Capacity on Workers Free: about 6,000 active visitors/day**, not the 15k in the original
design. The binding limit is DO rows written (100k/day): a visitor with one mail costs ~14 rows
(7 written + 7 reserved for its purge) and new inboxes pause at 80 % (RED), so 80,000 / 14 ≈ 5,700
(≈ 5,000 with two mails each). Details: `REVIEW.md` §B.

**Move the temp account to Workers Paid ($5/mo)** when any of these hold (DESIGN.md §17): RED on
≥ 2 days in a week; 7-day average peak ratio ≥ 60 %; `email()` exceededCpu > 0.1 % or p99 CPU > 7 ms;
waitlist > 200/week.

## What the owner must provide (summary)

- New free Cloudflare account (temp only) + its Account ID
- 3–5 pool domains + 1 brand domain (never the owner's real domains), added as zones on that account
- D1 database id (then apply migrations 0001 **and** 0002), Turnstile site key + secret
- Temp worker secrets: `ADDR_KEY`, `IP_SALT`, `CLAIM_SECRET`, `ADMIN_TOKEN`, `TURNSTILE_SECRET`,
  optional `CF_ANALYTICS_TOKEN` + `CF_ACCOUNT_ID`
- MailVault main: `TEMP_CLAIM_SECRET` (same value as `CLAIM_SECRET`) and the origin for `MAILVAULT_URL`
- GitHub repo variables/secrets for the optional ops + deploy workflows (step 7b)
- Abuse mailbox forwarding target (step 9)
- **Legal:** a lawyer to finish Terms / Privacy / AUP / Law-enforcement: operator identity and
  contact address, governing law and jurisdiction, data-request process
- Decision: accept ~6,000 visitors/day on Free, or start on Workers Paid
