-- 0040 — bind staged binary attachments and scheduled sends to a workspace.
--
-- These tables predate workspace-aware routing. A legacy row can only be assigned safely when
-- exactly one workspace exists; when ownership is ambiguous, attachment rows remain inaccessible
-- until expiry and pending sends are preserved as FAILED for explicit owner rescheduling.

ALTER TABLE staged_attachments
  ADD COLUMN workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL;

ALTER TABLE scheduled_sends
  ADD COLUMN workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS staged_attachments_workspace_exp_idx
  ON staged_attachments (workspace_id, expires_at ASC);

CREATE INDEX IF NOT EXISTS scheduled_sends_workspace_due_idx
  ON scheduled_sends (workspace_id, state, send_at ASC);

-- The pre-workspace application had one global mailbox. Do not guess if the new control plane
-- already contains more than one workspace; an unscoped attachment will expire without access.
UPDATE staged_attachments
   SET workspace_id = (SELECT id FROM workspaces ORDER BY created_at ASC LIMIT 1)
 WHERE workspace_id IS NULL
   AND (SELECT COUNT(*) FROM workspaces) = 1;

-- Existing schedules can be retained only when that same single-owner mapping is unambiguous.
UPDATE scheduled_sends
   SET workspace_id = (SELECT id FROM workspaces ORDER BY created_at ASC LIMIT 1)
 WHERE workspace_id IS NULL
   AND (SELECT COUNT(*) FROM workspaces) = 1;

-- Never dispatch an old schedule with unknown ownership. Keep payload_json/R2 payload intact so
-- the owner can recreate it after reviewing the scope; do not silently send it in another tenant.
UPDATE scheduled_sends
   SET state = 'FAILED',
       error = 'WORKSPACE_SCOPE_REQUIRED: legacy scheduled send needs owner rescheduling',
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE workspace_id IS NULL AND state = 'WAITING';

-- New writes must carry an existing workspace. Legacy NULL rows remain available only to the
-- expiry sweeper and are never returned by scoped read/claim/delete/dispatch helpers.
CREATE TRIGGER IF NOT EXISTS staged_attachments_workspace_required
BEFORE INSERT ON staged_attachments
WHEN NEW.workspace_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'staged attachment workspace_id required');
END;

CREATE TRIGGER IF NOT EXISTS scheduled_sends_workspace_required
BEFORE INSERT ON scheduled_sends
WHEN NEW.workspace_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'scheduled send workspace_id required');
END;
