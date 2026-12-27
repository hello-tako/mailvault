-- Additive. Keep historical invoices, subscriptions and webhook receipts intact.
CREATE TABLE billing_inbox (
  provider TEXT NOT NULL, event_id TEXT NOT NULL, envelope TEXT,
  state TEXT NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','DONE','REVIEW')),
  received_at TEXT NOT NULL, retry_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  review_reason TEXT, event_type TEXT, invoice_id TEXT, reported_amount INTEGER, currency TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, event_id)
);
CREATE INDEX billing_due ON billing_inbox(state,retry_at);
CREATE TABLE billing_review_log (
  provider TEXT NOT NULL, event_id TEXT NOT NULL, revision INTEGER NOT NULL,
  actor TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN ('retry','close')),
  ticket TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(provider,event_id,revision)
);
CREATE TABLE billing_refunds (
  reference TEXT PRIMARY KEY, invoice_id TEXT NOT NULL REFERENCES billing_invoices(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL CHECK(amount>0), received_at TEXT NOT NULL
);
CREATE INDEX refunds_invoice ON billing_refunds(invoice_id);
ALTER TABLE billing_invoices ADD COLUMN last_checked_at TEXT;
ALTER TABLE billing_invoices ADD COLUMN charged_amount INTEGER;
ALTER TABLE billing_invoices ADD COLUMN tax_amount INTEGER;
ALTER TABLE billing_invoices ADD COLUMN discount_amount INTEGER;
CREATE TABLE billing_checkout_intents (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  id TEXT NOT NULL UNIQUE, plan TEXT NOT NULL, provider TEXT NOT NULL, checkout_url TEXT,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE TABLE billing_effects (
  provider TEXT NOT NULL, reference TEXT NOT NULL, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  invoice_id TEXT NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY(provider, reference)
);
CREATE TABLE domain_reservations (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  zone_id TEXT NOT NULL, expires_at TEXT NOT NULL, PRIMARY KEY(workspace_id,zone_id)
);
CREATE TABLE byoc_sends (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL, actor TEXT NOT NULL, payload_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('DISPATCHING','ACCEPTED','UNKNOWN','REJECTED')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, result TEXT, last_checked_at TEXT,
  PRIMARY KEY(workspace_id, operation_id)
);
CREATE INDEX byoc_sends_pending ON byoc_sends(state,updated_at);
CREATE TABLE workspace_controls (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  pause_send INTEGER NOT NULL DEFAULT 0, pause_dns INTEGER NOT NULL DEFAULT 0,
  pause_checkout INTEGER NOT NULL DEFAULT 0, pause_ai INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE fleet_canary (
  version TEXT PRIMARY KEY, bundle_hash TEXT NOT NULL, stage INTEGER NOT NULL CHECK(stage IN (-1,0,5,25,100)),
  started_at TEXT NOT NULL, completed_at TEXT, operator TEXT NOT NULL
);
CREATE TABLE fleet_cohort (
  version TEXT NOT NULL REFERENCES fleet_canary(version), workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  previous TEXT NOT NULL, stage INTEGER NOT NULL, PRIMARY KEY(version,workspace_id)
);
CREATE TABLE plan_revisions (
  version TEXT PRIMARY KEY, plan TEXT NOT NULL, limits_json TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, reason TEXT NOT NULL
);
CREATE INDEX plan_history ON plan_revisions(plan,created_at DESC);
ALTER TABLE workspace_subscriptions ADD COLUMN plan_version TEXT REFERENCES plan_revisions(version);
ALTER TABLE workspace_subscriptions ADD COLUMN last_invoice_id TEXT;
ALTER TABLE workspace_subscriptions ADD COLUMN provider_event_at TEXT;
ALTER TABLE billing_invoices ADD COLUMN checkout_key TEXT;
CREATE UNIQUE INDEX checkout_once ON billing_invoices(workspace_id, checkout_key) WHERE checkout_key IS NOT NULL;
ALTER TABLE billing_invoices ADD COLUMN plan_version TEXT REFERENCES plan_revisions(version);
ALTER TABLE billing_checkout_intents ADD COLUMN plan_version TEXT REFERENCES plan_revisions(version);
CREATE TRIGGER pin_invoice_plan AFTER INSERT ON billing_invoices
WHEN NEW.status='PENDING' AND NEW.plan_version IS NULL
BEGIN
  UPDATE billing_invoices SET plan_version = (SELECT version FROM plan_revisions
    WHERE plan=NEW.plan ORDER BY rowid DESC LIMIT 1) WHERE id=NEW.id;
END;
CREATE INDEX billing_payment_lookup ON billing_invoices(provider,provider_payment_id);
UPDATE workspace_subscriptions SET last_invoice_id = (SELECT id FROM billing_invoices
  WHERE workspace_id=workspace_subscriptions.workspace_id AND provider=workspace_subscriptions.provider
    AND plan=workspace_subscriptions.plan AND status='PAID' ORDER BY paid_at DESC, created_at DESC LIMIT 1)
WHERE plan <> 'FREE';

-- In a D1 batch, an unmet precondition rolls back every statement, including the guard.
CREATE TABLE write_preconditions (
  ok INTEGER NOT NULL CONSTRAINT operation_precondition CHECK(ok = 1)
);
