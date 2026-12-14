-- Apply by hand to budget-db after 0010_income_source.sql:
--   take a D1 Time Travel bookmark first, then apply and record it in d1_migrations.
-- Inbound receipt emails store extracted fields only. The raw message is not kept.

CREATE TABLE IF NOT EXISTS receipt_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  from_addr TEXT,
  subject TEXT,
  amount REAL,
  txn_date TEXT,
  merchant TEXT,
  memo TEXT,
  currency TEXT,
  msg_hash TEXT NOT NULL UNIQUE,
  parse_status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
