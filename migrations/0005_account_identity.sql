-- Account identity across a Plaid Reconnect, plus an atomic per-bank sync lock.
-- Applied by hand with:
--   npx wrangler d1 migrations apply budget-db --remote
-- The Worker also adds these pieces itself before a sync (same idea as migration
-- 0004) because the owner cannot run Wrangler from his phone. Additive only:
-- new columns and one new table. Nothing is dropped, renamed, or rewritten.
-- A later `wrangler d1 migrations apply` is safe once this name is in d1_migrations.

-- Stable id some banks (Chase) keep when Plaid rotates account_id. Capital One leaves it empty.
ALTER TABLE accounts ADD COLUMN persistent_account_id TEXT;
-- active: shown and syncing. missing: the bank stopped returning it (warn on the site).
-- merged: combined into merged_into after a reconnect issued a new account_id.
-- hidden: still syncs, left out of spending views. deleted: the owner removed it.
ALTER TABLE accounts ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE accounts ADD COLUMN merged_into TEXT;
ALTER TABLE accounts ADD COLUMN first_seen_at TEXT;
ALTER TABLE accounts ADD COLUMN last_seen_at TEXT;

-- So a second Link of the same bank can be refused, and so accounts can be matched
-- across two logins at the same institution.
ALTER TABLE items ADD COLUMN institution_id TEXT;
-- Holds an ISO timestamp. A sync sets it only when it is empty or already past,
-- so two syncs of the same bank cannot run together. Replaces the KV sync_lock key.
ALTER TABLE items ADD COLUMN sync_lock_until TEXT;

-- When a reconnect copies a charge onto a new transaction_id, the old row points here.
ALTER TABLE transactions ADD COLUMN replaced_by TEXT;

-- A deleted account must never be imported again, even if Plaid later sends a new
-- account_id for the same card. Match on persistent_account_id when we have one,
-- otherwise on institution + type + mask + normalized name.
CREATE TABLE IF NOT EXISTS account_tombstones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT,
  institution_id TEXT,
  account_id TEXT,
  persistent_account_id TEXT,
  type TEXT,
  subtype TEXT,
  mask TEXT,
  name_norm TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_accounts_persistent ON accounts (persistent_account_id);
CREATE INDEX IF NOT EXISTS idx_accounts_item_status ON accounts (item_id, status);
CREATE INDEX IF NOT EXISTS idx_tombstones_persistent ON account_tombstones (persistent_account_id);
CREATE INDEX IF NOT EXISTS idx_tombstones_account ON account_tombstones (account_id);
CREATE INDEX IF NOT EXISTS idx_tombstones_fingerprint ON account_tombstones (institution_id, mask, name_norm);
CREATE INDEX IF NOT EXISTS idx_transactions_replaced ON transactions (replaced_by);
