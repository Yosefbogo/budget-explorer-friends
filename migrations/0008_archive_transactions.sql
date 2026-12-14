-- Apply by hand to budget-db after 0007_statement_csv_import.sql:
--   npx wrangler d1 migrations apply budget-db --remote
-- The Worker and scripts/ci_deploy.sh do not apply this file.
-- Additive only. Do not drop or rewrite rows. Do not run a backfill here.

ALTER TABLE transactions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transactions ADD COLUMN archived_at TEXT;
ALTER TABLE transactions ADD COLUMN archive_reason TEXT;

CREATE INDEX idx_transactions_archived ON transactions (archived);
CREATE INDEX idx_transactions_archived_date ON transactions (date DESC, transaction_id) WHERE archived = 1;
