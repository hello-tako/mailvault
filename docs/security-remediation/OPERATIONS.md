# Security remediation operations

This runbook covers the schema gate, remote migration order, deployment rollback limits, and recommended GitHub controls. It documents operator actions; it does not perform production operations or change GitHub settings.

## CI schema gate and migration order

Pushes and pull requests in `.github/workflows/ci.yml` run verification only. Production deploy is manual: an authorized owner dispatches the workflow on `main` with `acknowledge_production_deploy=true`; the `production` GitHub environment should also require human approval. The deploy job runs only after `verify` succeeds.

The schema checker (`apps/worker/scripts/check-schema.mjs`) is read-only. `--remote --preflight` reads `SELECT name FROM d1_migrations ORDER BY name`, rejects unknown or duplicate names and malformed receipts, and reports expected migrations still pending. The normal `--remote` check requires every expected migration to be applied. These gates compare migration names, not SQL contents or checksums. A separate pull-request CI check enforces append-only history by rejecting edits, deletions and renames of existing migration files, and fails on duplicate numeric prefixes. The schema-gate unit tests cover preflight with pending migrations, a complete ledger, malformed/incomplete receipts, unknown/duplicate migration names, explicit success, and an unreadable database.

Before the first remote write, the deploy job exports D1 with `scripts/ops/d1-offline-backup.mjs`, validates SHA-256/row counts and restores the dump into isolated SQLite with `scripts/ops/d1-restore-verify.mjs`, then stores the snapshot at `mail-vault-backups/d1/predeploy-latest.sql` with its manifest. A failed export, restore check or R2 upload blocks migration. The dated weekly backup workflow remains the historical recovery copy. After the snapshot, CI applies remote migrations, runs the full read-only schema gate, verifies the SHA-256 of the Worker bundle built and dry-run-tested by `verify`, and deploys that exact artifact with `--no-bundle`; it does not rebuild the Worker at publish time.

Recommended order:

1. Review each new SQL migration and its data effects; run all `verify` checks and migration compatibility tests. Confirm the manual deploy is on the reviewed `main` revision and has explicit owner acknowledgement.
2. Let CI pass the read-only remote preflight and backup/isolated-restore gate. Do not bypass a failed or unavailable gate.
3. CI applies the remote migrations and runs `cd apps/worker && node scripts/check-schema.mjs --remote`. Stop on any migration or schema-gate failure; do not deploy.
4. CI verifies the recorded Worker digest and deploys the already-tested bundle. Confirm the resulting production version in deployment status. Worker rollback does not reverse D1 migrations.

Migrations are append-only and are not rolled back by deploying an earlier Worker. Treat migration failures as a halt-and-recover event: do not hand-edit `d1_migrations` or attempt an improvised down migration. Prepare and review a forward repair or use the approved database recovery procedure.

## Worker rollback is not database rollback

The manual `Roll back production` workflow deploys an already-uploaded Worker version at 100%; it does not restore D1 or reverse migrations. It retains the `production` environment and requires a UUID-shaped version ID. It now also requires the operator to set `acknowledge_production_rollback` to true. The workflow validates both acknowledgement and version ID before its first Cloudflare API call, lists recent versions for operator context, validates again immediately before deployment, and checks the live deployment afterward. Choose a version only after checking that it is known good and compatible with the current D1 state. The rollback workflow does not depend on the `verify` job. The GitHub production environment's own approval controls (not confirmed in this review) are additional protection, not a substitute for this acknowledgement.

The migration compatibility test (`apps/worker/test/integration/migrations.test.ts`) applies the migrations to fresh and legacy fixtures, checks foreign keys and retained mail fields, and executes representative old query shapes. Its comment is intentional: old query shapes remain syntactically valid on the additive schema, but that does **not** prove old Worker behavior is semantically safe.

Local verification: the schema-gate unit tests pass 14/14; fresh and legacy migration
compatibility tests pass 2/2. The migration fixture parser handles trigger bodies without
splitting their internal semicolons. This is local Miniflare evidence, not a remote
ledger or production-runtime receipt.

- Migrations `0013`–`0015` add lifecycle columns/tables, deletion protections/jobs, and outbound idempotency state without dropping the old columns used by those sample queries. A pre-migration Worker may still parse those queries, but it does not understand the new durable deletion/send state or enforce the new code-path invariants. Do not infer a safe rollback solely from the compatibility test.
- Migration `0016_revoke_legacy_sender_auth.sql` clears stored inbound `auth_verdict` and `auth_json` because the old evidence was not trustworthy. A Worker version predating the sender-auth hardening can reintroduce the unsafe interpretation for newly received mail. After `0016`, deploying such a version is an explicit security downgrade and is not an acceptable routine rollback. Prefer a forward fix. Any emergency exception requires security-owner approval and a documented containment/recovery plan; traffic rollback alone cannot undo the data change or make old verification trustworthy.

## Passkey challenge troubleshooting

Passkey options return `{ options, challenge }`, with `options.challenge` exactly equal to the separately returned, server-stored `challenge`. Registration and step-up verification requests must send `{ response, challenge }` with `challenge` at the top level; do not move it into the credential `response`. The Worker consumes the matching, unexpired, purpose-bound challenge once and passes it as `expectedChallenge` to SimpleWebAuthn, which validates the challenge in the authenticator's signed `clientDataJSON` along with origin/RP and credential proof. Missing, mismatched, or replayed challenges are rejected. If the UI reports a missing challenge, check this request shape and preserve the cryptographic verifier; do not bypass it or trust a client-supplied challenge without matching the stored server challenge.

## Recommended GitHub protections (not applied here)

Read-only evidence checked on 2026-10-07 for `vn-tak/mailvault`:

- `gh repo view` reports default branch `main`; the checked-out baseline is commit `e966b67f0c56f5d5dab0c57d52e1927797e81d9b` (`Stop the view from stealing its overlays' containing block (#11)`). GitHub's branch endpoint reports `protected: false` for `main` at that baseline.
- `gh api repos/vn-tak/mailvault/rulesets --paginate` returned an empty list.
- The classic branch-protection endpoint returned HTTP 403 (`Resource not accessible by integration`), so its detailed settings could not be inspected. The production environment endpoint returned 404; its approval/restriction configuration is likewise unverified. These are read limitations, not settings changes.

Recommended owner-configured controls:

1. Protect `main`: require pull requests, at least one independent approval, dismiss stale approvals and require approval of the latest reviewable push, require conversations resolved, and require the `verify` status check before merge. Require branches to be up to date if the team can sustain the merge queue. Do not make the required check optional to accommodate a red CI run.
2. Block force pushes and branch deletion; disallow routine administrator bypass. If the single-owner team cannot provide an independent reviewer, document that limitation and use a deliberate, narrow exception rather than weakening the required CI check.
3. Configure the `production` environment with required human reviewers (where available, disallow self-approval), deployment restricted to `main`, and the Cloudflare credentials stored only as environment secrets. Keep the workflow's explicit production acknowledgement and version validation.
4. Keep workflow token permissions least-privilege (`contents: read` here), permit only reviewed/pinned actions, and retain CI as a required gate for both deploy and rollback code changes.

These recommendations are not evidence that corresponding settings currently exist; the read-only checks above did not confirm them.

## Rollback workflow action reference verification

On 2026-10-07, GitHub CLI read-only commit lookups against the official action repositories resolved the refs used by `rollback.yml` to these upstream commit objects:

| Workflow ref                                                  | Upstream commit subject                               | Committer date | Lookup                                                                                                   |
| ------------------------------------------------------------- | ----------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------- |
| `actions/checkout@11d5960a326750d5838078e36cf38b85af677262`   | `backport fixes to releases-v4 (#2524)`               | 2026-07-16     | [official commit](https://github.com/actions/checkout/commit/11d5960a326750d5838078e36cf38b85af677262)   |
| `pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1`  | `Revert "feat!: run the action on Node.js 24 (#205)"` | 2026-03-11     | [official commit](https://github.com/pnpm/action-setup/commit/b906affcce14559ad1aafd4ab0e942779e9f58b1)  |
| `actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020` | `Bump @action/cache from 4.0.2 to 4.0.3 (#1262)`      | 2025-04-02     | [official commit](https://github.com/actions/setup-node/commit/49933ea5288caeca8642d1e84afbd3f7d6820020) |

Each exact ref was queried with `gh api repos/{official-owner}/{action}/commits/{ref}`; the returned commit object's `sha` matched the workflow ref. These reads confirm the refs resolve to commits in the official repositories; GitHub's API did not return a `verification.verified` value, so this check does not assert signed-commit verification. CI's upload/download artifact refs were also resolved read-only: `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` (v4.6.2 release preparation, 2025-03-19) and `actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093` (v4.3.0 release preparation, 2025-04-24). CI action references are outside this runbook's edit scope.

## Staging reconciliation and uncertain completion

Migrations `0018` and `0019` persist outbound and inbound R2 write sets before writes.
The existing hourly scheduler calls `drainDeletionJobs`, which first performs a bounded
inbound sweep. It does not remove valid STAGED queue/DLQ input. Message-backed objects
stay on the writer-fenced deletion path; unlinked tombstoned manifests are re-swept
hourly, including after an empty/successful pass or provider failure.

An alias purge cannot finish until its inbound writers are settled and a subsequent
successful R2 cleanup is confirmed. Expired, unsettled inbound writes remain uncertain;
message cleanup records `INBOUND_STAGE_UNCERTAIN` rather than reporting DONE. Outbound
cleanup likewise refuses `OUTBOUND_STAGE_UNCERTAIN`. Do not clear manifests, expire
identity tombstones, or reset sticky uncertainty based solely on lease expiry, an empty
R2 list, or a single DELETE. Retained manifests/tombstones grow without an automatic
retention cutoff; capacity monitoring and a separately reviewed retirement policy are
operator prerequisites. There is no implemented automatic safe retirement proof.

For a separately authorized operator investigation, inspect metadata first (no mail body):

```sql
SELECT state, writes_settled, cleanup_confirmed, COUNT(*) AS count
FROM inbound_staging GROUP BY state, writes_settled, cleanup_confirmed;
SELECT state, error_code, COUNT(*) AS count
FROM deletion_jobs GROUP BY state, error_code;
```

No production query or cleanup was run in this remediation. Provider completion bounds,
Vectorize late writes after a dead worker, and semantic-disable purge recovery remain
explicit P1/unknown boundaries. A failed purge is not a successful deletion receipt.


## Private Mail v1 staging canary gates

`0041_private_mail_v1.sql` is additive and depends on the workspace-scope baseline at `0040_staged_attachment_workspace_scope.sql`. The Worker feature remains default-closed unless `PRIVATE_MAIL_ENABLED=true` and the resolved workspace ID is present in `PRIVATE_MAIL_CANARY_WORKSPACES`. The production Wrangler file has not been given either flag. `apps/worker/wrangler.staging.jsonc` now binds the owner-provisioned staging D1/R2 storage/ingest and scheduler queues, keeps Private Mail false with an empty allowlist, disables `workers.dev`, omits `send_email` and staging routes, and declares a separate Durable Object namespace to be created only by a future authorized staging deployment. The operator-only staging backups bucket is not a Worker binding. No staging migration or deployment has been run. The staging zone still lacks the required MX/SPF records, so real inbound delivery cannot be tested until the owner separately authorizes DNS and Email Routing changes; no DNS or routing changes were made.

Before staging migration, export D1, verify the dump and restore it in an isolated database, and save the existing D1+R2 recovery receipts. Apply `0040` then `0041` only to staging and check the migration ledger. After any later migration, repeat compatibility and restore verification. Do not hand-edit `d1_migrations`, apply a down migration, or use production as a canary. To stop the feature, disable the staging feature flag and clear its exact workspace allowlist; preserve address tombstones and purge receipts.

Private mailbox content is D1-only. At 600 seconds, ingress, queue commit, message-list and message-detail paths deny access; metadata remains available. The scheduled sweep runs on the existing five-minute cron and processes bounded batches of 100. Physical removal is asynchronous and must not be described as complete until the durable `private_mail_purge_jobs` receipt is `DONE`. Proposed purge-age targets and required alerting are documented in `docs/private-mail/CANARY-COMMERCIAL-PLAN.md`; those targets are proposed, and no live staging receipt or on-call alert has been verified here.

For an authorized staging check, aggregate lifecycle state without selecting IDs or message data:

```sql
SELECT state, reason, error_code, COUNT(*) AS jobs,
       MIN(requested_at) AS oldest_requested_at,
       MAX(completed_at) AS latest_completed_at
FROM private_mail_purge_jobs
GROUP BY state, reason, error_code;

SELECT COUNT(*) AS unfinished_jobs,
       CAST((julianday('now') - MIN(julianday(requested_at))) * 86400 AS INTEGER) AS oldest_unfinished_seconds
FROM private_mail_purge_jobs
WHERE state <> 'DONE';
```

The second query returns only aggregate counts and age, not mailbox identifiers. Confirm staging receipt age and alerts before expanding the allowlist. Provider terms, abuse/takedown operations, privacy notice, jurisdictional review, real inbound delivery, retry/DLQ recovery, purge SLA, and measured unit economics remain external release gates. No production deployment or shared-environment write was performed by this run.
