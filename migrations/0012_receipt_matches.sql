-- Apply by hand to budget-db after 0011_receipt_messages.sql:
--   take a D1 Time Travel bookmark first, then apply and record it in d1_migrations.
-- Receipt-to-transaction matches, plus direction and counterparty on stored receipts.
-- Matching never writes a transaction category.

ALTER TABLE receipt_messages ADD COLUMN direction TEXT;
ALTER TABLE receipt_messages ADD COLUMN counterparty TEXT;

CREATE TABLE IF NOT EXISTS receipt_matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_id INTEGER NOT NULL,
  transaction_id TEXT NOT NULL,
  score REAL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(receipt_id, transaction_id)
);
