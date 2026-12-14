-- Budget database. Applied by hand with:
--   npx wrangler d1 migrations apply budget-db --remote
-- The Worker does not apply this file on its own, and scripts/ci_deploy.sh does not either.

CREATE TABLE items (
  item_id TEXT PRIMARY KEY,
  institution TEXT,
  access_token TEXT NOT NULL,
  cursor TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE accounts (
  account_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  name TEXT,
  official_name TEXT,
  type TEXT,
  subtype TEXT,
  mask TEXT,
  institution TEXT
);

CREATE TABLE categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

-- A rule maps one field of a transaction to a category.
-- field: merchant_name, name, or plaid_category
-- match_type: contains, exact, or prefix
CREATE TABLE rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  field TEXT NOT NULL,
  match_type TEXT NOT NULL DEFAULT 'contains',
  pattern TEXT NOT NULL,
  category TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE transactions (
  transaction_id TEXT PRIMARY KEY,
  account_id TEXT,
  date TEXT,
  authorized_date TEXT,
  amount REAL,
  iso_currency TEXT,
  name TEXT,
  merchant_name TEXT,
  pending INTEGER NOT NULL DEFAULT 0,
  pending_transaction_id TEXT,
  plaid_category TEXT,
  category TEXT,
  category_source TEXT CHECK (category_source IS NULL OR category_source IN ('rule', 'ai', 'user')),
  flagged INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  removed INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_transactions_date ON transactions (date DESC, transaction_id);
CREATE INDEX idx_transactions_account ON transactions (account_id);
CREATE INDEX idx_transactions_removed ON transactions (removed);
CREATE INDEX idx_transactions_pending ON transactions (pending_transaction_id);

CREATE TABLE sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT,
  trigger TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  added INTEGER NOT NULL DEFAULT 0,
  modified INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

CREATE INDEX idx_sync_runs_started ON sync_runs (started_at DESC);
