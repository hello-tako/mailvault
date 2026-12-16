-- 0033: Persist customer BYOC runtime metadata (D1 ID, Worker, Custom Domain, Primary Alias, Encrypted Node Key)
-- Enables direct live BYOC Sovereign Mailbox access from mail.tung.codes without touching host mailbox tables.

ALTER TABLE byoc_connections ADD COLUMN d1_database_id TEXT;
ALTER TABLE byoc_connections ADD COLUMN worker_name TEXT;
ALTER TABLE byoc_connections ADD COLUMN custom_domain TEXT;
ALTER TABLE byoc_connections ADD COLUMN primary_domain TEXT;
ALTER TABLE byoc_connections ADD COLUMN primary_alias TEXT;
ALTER TABLE byoc_connections ADD COLUMN r2_ready INTEGER NOT NULL DEFAULT 0;
ALTER TABLE byoc_connections ADD COLUMN encrypted_node_key TEXT;
