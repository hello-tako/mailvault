# MailVault Temp — owner setup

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
| `vars.MAILVAULT_URL` | MailVault main product origin used by the claim / CTA links |

Then create the schema:

```bash
npx wrangler d1 migrations apply mailvault-temp-db --remote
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
| `CLAIM_SECRET` | signs claim tickets to MailVault (`/register?src=temp&claim=…`); MailVault main needs the same value to verify them |
| `ADMIN_TOKEN` | Bearer for `/admin/*` (≥ 24 chars) |
| `TURNSTILE_SECRET` | step 5 |
| `CF_ANALYTICS_TOKEN` + `CF_ACCOUNT_ID` | optional: Account Analytics **Read** token on the temp account; lets the 5-minute cron cross-check usage with GraphQL Analytics. Without it the cron uses the worker's own metering only. |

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
npm run build:site
npx wrangler deploy
```

(Or enable `.github/workflows/temp-deploy.yml`: add repo secrets `TEMP_CF_API_TOKEN`,
`TEMP_CF_ACCOUNT_ID`, variables `TEMP_SITE_ORIGIN`, `TEMP_TURNSTILE_SITE_KEY`,
`TEMP_MAILVAULT_URL`, set variable `TEMP_DEPLOY_ENABLED=true`, then run it by hand. It
is `workflow_dispatch` only; the main CI never deploys `mailvault-temp`.)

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

**Move the temp account to Workers Paid ($5/mo)** when any of these hold (DESIGN.md §17): RED on
≥ 2 days in a week; 7-day average peak ratio ≥ 60 %; `email()` exceededCpu > 0.1 % or p99 CPU > 7 ms;
waitlist > 200/week.

## What the owner must provide (summary)

- New free Cloudflare account + its Account ID
- 3–5 pool domains + 1 brand domain, added as zones on that account
- D1 database id, Turnstile site key + secret
- Secrets: ADDR_KEY, IP_SALT, CLAIM_SECRET (shared with MailVault main), ADMIN_TOKEN, optional analytics token
- MailVault main origin for `MAILVAULT_URL`, and a decision on the claim-ticket receiver in MailVault (`/register?src=temp&claim=` is not implemented on the MailVault side yet)
- Legal review of the draft Terms / Privacy / AUP / Law-enforcement pages
