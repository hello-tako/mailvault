# Gmail-exit importer — design

Pull old mail from Gmail or any IMAP server into one MailVault alias: progress, resumable,
deduplicated by Message-ID, rate-limited, credentials encrypted and erased after use.

## Where the fetch runs: the gateway VPS, not a Worker + Queue

| | VPS (`apps/mail-gateway`) — chosen | Worker + Queue + `cloudflare:sockets` |
| --- | --- | --- |
| IMAP client | imapflow (mature; already the gateway's test client) | would need a hand-written IMAP client in the Worker |
| Long sessions | one connection per job for hours; IDLE-free FETCH loop | every queue message re-connects + re-SELECTs; CPU/wall limits per invocation |
| Gmail politeness | one session, paced FETCH | many short logins look like abuse to Google |
| Outbound to arbitrary hosts | yes, with a resolve-then-connect guard | yes, but no control over the egress IP / DNS answer |
| Moving parts added | none (same process, same signed API, same deploy) | queue, consumer, DLQ, socket code |

All **state** stays in the Worker (D1), so the VPS remains stateless: it holds a job only while it
holds the lease, and a crash just lets the lease expire.

## Flow

```
Web (owner)                        Worker (D1 + R2)                          Gateway VPS (GW_IMPORT=on)
POST /api/import/jobs ───────────▶ import_jobs row, status=queued,
  {alias, host|gmail, user, pw}     credential_enc = AES-GCM(pw)             every 15 s:
                                                                              POST /gw/v1/import/claim ──▶ lease 120 s,
                                    ◀──────────────────────────────────────  decrypted creds + folder cursors
                                                                              resolvePublic(host) → connect (SNI = host)
                                                                              LIST → plan: INBOX, then \All (Gmail) or
                                                                                every folder but Trash/Junk/Drafts
                                                                              per folder: EXAMINE, UID SEARCH [SINCE]
                                    /gw/v1/import/progress (folder, uidvalidity, total) — resets cursor if UIDVALIDITY changed
                                                                              per batch of 50: FETCH (UID SIZE FLAGS
                                                                                INTERNALDATE ENVELOPE)
                                    /gw/v1/import/known (Message-IDs) ──▶ skip before download
                                                                              BODY.PEEK[] each new message
                                    /gw/v1/import/message?folder&uid&flags&internalDate&archive  (raw body)
                                      → stageEmail + commitIngest (import mode), label "Imported · <user>",
                                        \Seen→read, \Flagged→starred, non-INBOX→archived, cursor = max(uid)
                                    /gw/v1/import/progress (lastUid, skippedLarge, skippedDuplicate)
                                    /gw/v1/import/finish (done | failed | retry) → credential wiped (done/failed)
GET /api/import/jobs/:id ◀──────── counters, folders, status (polled every 3 s by the UI)
```

Every gateway call renews the lease (heartbeat). A paused or cancelled job, or a lease taken by
another worker, answers **409 STOP** and the worker drops the job immediately.

## Resumability

- Cursor per `(job, folder)`: `uidvalidity`, `last_uid`, `total`, `done`. Advanced by each stored
  message and by each batch's progress call (covers skipped UIDs).
- New UIDVALIDITY → cursor reset to 0; dedupe makes the re-scan cheap.
- Lease 120 s; expired lease = claimable again (process restart, VPS reboot, deploy).
- Transient errors (`connect_failed`, `tls_failed`, `source_error`) → `retry`: re-queued with
  back-off 1, 2, 4, 8 min; the 5th failure marks the job failed.
- Pause keeps the sealed credential (≤ 7 days); resume re-queues with the cursors intact.
- Auth failure wipes the credential; resume asks for the password again and continues from the cursors.

## Dedupe

1. Before download: `known()` checks Message-IDs against the target alias (`provider_message_id`).
2. At store time: Message-ID again, then the ingest dedupe key (recipient + SHA-256 of the raw
   bytes) and deletion tombstones — a message the owner deleted is not resurrected by re-importing
   identical bytes.
3. Gmail labels: INBOX is read first (lands in the inbox), then All Mail (archived); the copy in All
   Mail is skipped as known.

## Security

- **Credential at rest**: `saas/crypto.ts` envelope — AES-256-GCM, key HKDF-derived from
  `ENCRYPTION_MASTER_KEY`, AAD = `mailvault-import:<job id>` (a sealed value cannot be moved to
  another job). Never returned by any `/api` response or logged. Wiped (`credential_enc = NULL`,
  `credential_wiped_at` stamped) on done, failed, cancel, auth failure, and by the hourly sweep after 7
  days of inactivity. Import is refused (503) when the key is not configured (production).
- **In transit**: browser → Worker over HTTPS; Worker → VPS only inside a signed, nonce-protected
  `/gw/v1` response to the authenticated gateway. The VPS keeps it in memory for the job and clears its
  reference when the job ends.
- **Source connection**: implicit TLS on 993 or mandatory STARTTLS on 143 (`doSTARTTLS: true`);
  certificate verified against the typed host name; plaintext IMAP not offered.
- **SSRF**: the Worker accepts public DNS names only (no IP literals, no `.local/.internal/...`); the
  VPS resolves the name and refuses any answer in private, loopback, link-local, CGNAT, ULA,
  multicast or documentation ranges, then connects to the vetted address (no rebinding window).
- **Read-only source**: `mailboxOpen(readOnly)` = EXAMINE, bodies via `BODY.PEEK[]`; nothing is
  deleted, moved or marked on the old mailbox.
- **No side effects in MailVault**: import mode skips the owner's rules (which can forward or call
  webhooks), DSN correlation, DKIM/ARC/BIMI network lookups and the queue consumer (so no push
  notifications for years of old mail).

## Limits

| Limit | Value | Where |
| --- | --- | --- |
| Jobs open at once | 3 | `MAX_ACTIVE_JOBS` |
| Jobs started per day | 10 | rate limit `import:create` (fail-closed) |
| Concurrent running jobs (all workers) | 2 | `IMPORT_MAX_CONCURRENT` (Worker) / `GW_IMPORT_CONCURRENCY` (VPS) |
| Pace per job | 5 msg/s | `GW_IMPORT_MAX_PER_SECOND` |
| Max message | 25 MiB (larger = counted "too large") | `IMPORT_MAX_MESSAGE_BYTES`, `GW_IMPORT_MAX_MESSAGE_BYTES` |
| Messages per job | 50 000 (then `done` with `limit_reached`) | `max_messages` |
| Credential TTL idle | 7 days | `CREDENTIAL_TTL_MS` |

## Turning it on (owner)

1. Merge + deploy the Worker (applies migration `0054_gmail_exit_import.sql`). Confirm the Worker
   secret `ENCRYPTION_MASTER_KEY` is set in production (`/api/import/status` says
   `encryption_key_unset` otherwise).
2. Deploy the gateway release (`scripts/deploy-gateway.sh`), then on the VPS add `GW_IMPORT=on` to
   `/etc/mail-gateway/gateway.env` and `systemctl restart mail-gateway`. `https://imap.tungjp.store/health`
   then shows an `importer` block. Off again = `GW_IMPORT=off` + restart.
3. Gmail users need 2-Step Verification, IMAP enabled, and a Google app password (the wizard links each).

## Tests

- Worker: `apps/worker/test/integration/gmail-exit-import.test.ts` — sealing, no echo, host/port
  validation, Gmail preset, claim/lease fencing, dedupe, dates/flags/labels/archive, resume after lost
  lease, UIDVALIDITY reset, pause/stop, auth-failure wipe + resume with password, retry back-off, 7-day
  sweep, unsigned refusal, wizard activity.
- Gateway unit: `apps/mail-gateway/test/unit/importer.test.ts` — SSRF guard, folder plan, error
  classes, runner (skip known / large, cursor, resume, UIDVALIDITY, limit), poll loop.
- Gateway end-to-end: `apps/mail-gateway/test/integration/e2e.test.ts` — a real import over IMAPS from
  the gateway itself into a second alias under `wrangler dev`, then a second run that stores nothing new.
- Web: `apps/web/e2e/gmail-exit.spec.ts` and `pages/gmail-exit/helpers.test.ts`.
