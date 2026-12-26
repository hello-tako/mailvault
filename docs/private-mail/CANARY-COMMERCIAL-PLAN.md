# Private Mail v1 — canary and commercialization plan

## Current release boundary

The Worker feature is default-closed: `PRIVATE_MAIL_ENABLED` must be exactly `true`, and the resolved workspace must be named in `PRIVATE_MAIL_CANARY_WORKSPACES`. The production Wrangler config does not set either flag, and this work did not change it. A standalone `apps/worker/wrangler.staging.jsonc` now points to the supplied staging D1, storage bucket, and queues; it sets the feature flag to `false`, clears the workspace allowlist, disables `workers.dev`, and declares a separate `MailboxHub` namespace for a future staging deployment. The backup bucket is not exposed to Worker code. This config has not been deployed or used for a remote migration.

Do not use the production Worker or production D1 for the canary. The owner-provisioned staging resources are D1 `mail-vault-staging-db` (`50a52cf8-af74-40d3-b440-e9a99203495e`), R2 `mail-vault-staging-storage` and `mail-vault-staging-backups`, and the four staging ingest/scheduler queues with their DLQs (24-hour retention). No staging Analytics Engine dataset, authenticated staging owner/workspace, or Access-protected HTTP hostname/team/audience has been supplied; analytics is unbound and the API has no private route or Access identity configuration. The declared Durable Object namespace is created only if a separate staging deployment is authorized. GET-only Email Routing checks found required MX/SPF records missing for `mailvault-staging.takolio.com`; DNS and routing remain unchanged, so real inbound delivery is blocked. No anonymous mode or outbound capability is in scope.

## Before the first staging write

1. Confirm the exact staging Worker, D1 database, R2 bucket, queue, mail-routing destination, and allowlisted workspace. Confirm that none aliases production resources. Keep the canary zone and test sender under operator control.
2. Export staging D1, verify the dump checksum and row counts, and restore it into an isolated database. Run the existing D1+R2 recovery drill and save its receipt. Back up R2 separately; the private-mail v1 content itself is D1-only, while the application still depends on R2 for ordinary mail.
3. Apply migrations `0040` and `0041` only to staging in append-only order; verify the D1 migration ledger and run schema/migration checks against that staging binding. Do not hand-edit the migration ledger or use a down migration. The feature can be disabled without changing the schema.
4. Verify that staging mail routing reaches this Worker before durable-alias processing, private address lookups take precedence, unknown/expired private addresses cannot fall through to regular alias handling, and no production sender or mailbox can receive the synthetic test mail.
5. Enable only in staging: `PRIVATE_MAIL_ENABLED=true`, `PRIVATE_MAIL_CANARY_WORKSPACES=<exact staging workspace ID>`. Keep the default limits unless a reviewed test requires lower values: 10 creates/workspace/hour, 20 inbound messages per inbox lifetime, 3 active inboxes/workspace, 20 messages/inbox, 100,000 characters/body, and the Worker message-byte cap. Leave production flags unset/false.

## Staging verification sequence

Use synthetic messages with no real OTPs or personal content. Create an inbox and verify `expiresAt - createdAt = 600 seconds`, stable replay with the same idempotency key, and a different reserved address with a new key. Verify exact workspace isolation and that only an owner/admin on the owning workspace can use the route.

Test plain-text mail end-to-end and confirm the parsed content is stored only in private-mail D1 tables. Confirm attachment-bearing messages are rejected; no raw EML, HTML, attachment object, standard `messages` row, FTS/Vectorize entry, push/WebSocket notification, or AI triage is produced. Force a transient queue/D1 failure and verify retry recovers the existing staged record without duplicating a message or falling through to the durable mailbox path.

At and after the 600-second boundary, verify SMTP ingress rejection, queue-commit rejection, metadata-only inbox visibility, empty message-list/detail reads, and that the deadline never moves after refresh. Revoke an active inbox and verify reads fail immediately even while the purge receipt remains pending. Exercise queue retries and a dead-letter/replay procedure in staging, then confirm the receipt reaches `DONE` and reports content rows removed. The existing scheduled cleanup runs every five minutes with bounded batches of 100; queue pressure can extend the physical-purge time.

## Purge receipt and proposed SLO

Logical expiry is the security boundary; scheduled physical purge is separate. A purge job records `PENDING`, `PROCESSING`, `RETRY`, or `DONE`, attempts, request/completion timestamps, removed-row count, and a fixed error code. The scheduled sweep emits fixed-vocabulary Analytics Engine outcomes and a count-only lifecycle log; it does not place inbox IDs, workspace IDs, addresses, subjects, message IDs, or bodies in the metric event.

Suggested private-canary target for owner approval: at least 99% of expired/revoked content has a `DONE` receipt within 15 minutes, with no receipt still pending/retrying beyond 30 minutes. These are proposed thresholds, not a current guarantee. Before the canary, operators must implement/confirm alerts on oldest non-DONE purge age and repeated failures; the current scheduled code retries and records failures but does not by itself prove an alert reaches an on-call operator. Stop new inbox creation if the SLO is missed; maintain immediate read denial while purge retries continue.

## Kill switch and stop conditions

The operational stop is to unset/disable `PRIVATE_MAIL_ENABLED` in staging and clear the workspace allowlist. Preserve tombstones and purge receipts; do not delete migration rows or reuse addresses. Stop the canary immediately on any cross-workspace read, content readable after expiry/revoke, accepted attachment, unowned/not-ready zone accepted, rate-limit store failure that allows creation/ingress, late mail routed to a durable alias, raw content in logs/metrics/R2, or private queue work triggering ordinary notifications/AI.

## Measurement without mailbox identifiers

The current Analytics Engine schema remains four string blobs and two numeric values. Fixed event names are `private_mail`, `private_mail_commit`, and `private_mail_purge`; outcomes/reasons are bounded labels and timing fields contain durations only. These records can measure aggregate create/stage/commit outcomes, rejection reasons, request/commit latency, and purge failure frequency without linking a metric to a workspace or mailbox. Do not add addresses, message content, local parts, inbox/workspace IDs, or per-user join keys to telemetry.

For a canary dashboard, review daily aggregates for: create attempts and idempotent replays; inbound staged/rejected by fixed reason; private queue commit stored/duplicate/expired; HTTP latency/error status; purge success/partial/failure; and D1 purge-job age and completion time. The purge job table is operational data, not an analytics export: report only aggregated counts/age buckets and do not copy identifiers into dashboards. The application currently emits generic HTTP metrics and count-only lifecycle logs; it does not implement a complete business funnel or standalone purge-age alert.

Commercial evaluation should be cohort-level and privacy-reviewed. Compare aggregate eligible workspace count, inbox create-to-first-message rate, 10-minute completion/use rate, repeat use, abuse/rejection rate, support burden, purge SLA attainment, and aggregate paid-plan conversion where billing provides a legitimate cohort measure. Analytics Engine cannot identify a person or join a mailbox to revenue, intentionally. Any future user-level conversion linkage requires a separate privacy/data-minimization decision and must not reuse inbox IDs or mail content.

Estimate unit economics from staging and an approved private canary using total incremental Worker CPU/request, D1 writes/reads, email-routing volume, queue retries, storage, observability and support/abuse handling divided by successful inbox sessions. Reconcile against actual Cloudflare/provider invoices before pricing or public expansion; this repository contains no live cost receipt. Review provider terms, abuse intake/takedown process, privacy notice, retention language and jurisdictional requirements before a commercial launch.

## Expansion decision

The current recommendation remains **private-canary preparation only**. Expand only after the owner reviews the staging restore/migration receipts, SMTP/queue/retry/DLQ evidence, cross-tenant and expiry regression results, purge-age alert receipt, provider/legal/abuse readiness, and measured unit economics. Any public anonymous service, outbound sending, bearer capability, attachments, R2 storage for temporary content, push/WebSocket, or production rollout requires a separate design and explicit owner decision.
