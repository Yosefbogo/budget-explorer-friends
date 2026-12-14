-- Cached Plaid balances. Apply to remote D1 before deploying balance sync.
-- These are snapshots from /accounts/get, not guaranteed real-time balances.
CREATE TABLE IF NOT EXISTS account_balances (
  account_id TEXT PRIMARY KEY,
  current_balance REAL,
  available_balance REAL,
  currency TEXT,
  fetched_at TEXT NOT NULL
);
