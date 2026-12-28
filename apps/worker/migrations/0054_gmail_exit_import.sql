-- 0054 — Gmail-exit: import old mail from Gmail or any IMAP server into a MailVault alias.
--
-- The fetch itself runs on the IMAP/SMTP gateway VPS (apps/mail-gateway, src/importer): it
-- claims a job over the signed gateway API, reads the source mailbox read-only, and hands
-- each message back to the Worker, which stores it through the normal ingest path. The
-- Worker keeps all state here, so the VPS can restart at any point and the job resumes.
--
-- Numbered 0054 on purpose: 0051–0053 are reserved by other open branches. Wrangler applies
-- any migration missing from the ledger in filename order, so the gap is harmless.
--
-- Additive only: new tables, no change to an existing column.

-- One import job: a source account, the alias it lands in, progress counters and a lease.
-- The source password is stored ONLY as an AES-256-GCM envelope (saas/crypto.ts, key derived
-- from ENCRYPTION_MASTER_KEY, AAD bound to the job id) and is set to NULL the moment the job
-- finishes, fails on authentication, is cancelled, or sits untouched for 7 days.
CREATE TABLE IF NOT EXISTS import_jobs (
  id                TEXT PRIMARY KEY,
  alias_id          TEXT NOT NULL REFERENCES aliases(id) ON DELETE CASCADE,
  -- gmail | imap (preset only changes the defaults the UI offered)
  provider          TEXT NOT NULL DEFAULT 'imap',
  host              TEXT NOT NULL,
  port              INTEGER NOT NULL,
  -- tls = implicit TLS (993); starttls = upgrade required (143). Plaintext is never allowed.
  security          TEXT NOT NULL CHECK (security IN ('tls', 'starttls')),
  username          TEXT NOT NULL,
  credential_enc    TEXT,
  -- inbox = INBOX only; all = every selectable folder except Trash/Junk (Gmail: All Mail)
  scope             TEXT NOT NULL DEFAULT 'inbox' CHECK (scope IN ('inbox', 'all')),
  -- Only mail on/after this date (YYYY-MM-DD), or NULL for everything.
  since_date        TEXT,
  label_id          TEXT,
  status            TEXT NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'running', 'paused', 'done', 'failed', 'cancelled')),
  -- Short machine code for the last error (auth_failed, connect_failed, tls_failed, ...).
  error_code        TEXT,
  error_detail      TEXT,
  total_messages    INTEGER NOT NULL DEFAULT 0,
  imported          INTEGER NOT NULL DEFAULT 0,
  skipped_duplicate INTEGER NOT NULL DEFAULT 0,
  skipped_large     INTEGER NOT NULL DEFAULT 0,
  failed            INTEGER NOT NULL DEFAULT 0,
  bytes_imported    INTEGER NOT NULL DEFAULT 0,
  max_messages      INTEGER NOT NULL DEFAULT 50000,
  -- Transient failures (connect/timeout) re-queue the job with a back-off; 5 = give up.
  attempts          INTEGER NOT NULL DEFAULT 0,
  -- Lease held by the gateway worker that is running the job; expired = claimable again.
  lease_owner       TEXT,
  lease_expires_at  INTEGER,
  created_by        TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  started_at        TEXT,
  finished_at       TEXT,
  credential_wiped_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_import_jobs_status ON import_jobs (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_import_jobs_alias ON import_jobs (alias_id, created_at DESC);

-- Resume cursor per source folder. A changed UIDVALIDITY resets last_uid to 0; the
-- Message-ID dedupe makes the re-scan cheap and never stores a message twice.
CREATE TABLE IF NOT EXISTS import_job_folders (
  job_id        TEXT NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  folder        TEXT NOT NULL,
  uidvalidity   INTEGER NOT NULL DEFAULT 0,
  last_uid      INTEGER NOT NULL DEFAULT 0,
  total         INTEGER NOT NULL DEFAULT 0,
  done          INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (job_id, folder)
);
