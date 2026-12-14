-- One counter the website can read instead of scanning every transaction.
-- Applied by hand with:
--   npx wrangler d1 migrations apply budget-db --remote
-- The Worker does not apply this file on its own, and scripts/ci_deploy.sh does not either.
-- Additive only: one new table, triggers, and one index. No rows are dropped or rewritten.
--
-- The website's "has anything changed?" check (dataStamp in budget-explorer
-- cf/src/books_api.js) reads transactions, rules, budgets, categories, and accounts.
-- The net-worth page also reads account_balances, account_balance_history, and
-- whether an items row is removed. A trigger on each of those tables moves this
-- counter, so the bot, the website, and a hand-typed SQL fix all bump it.
-- sync_runs is left out: a sync log is not book data, and listItems reads the
-- newest successful run through the index below.

CREATE TABLE IF NOT EXISTS data_version (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL,
  updated_at TEXT
);

INSERT INTO data_version (id, version, updated_at)
SELECT 1, 1, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
WHERE NOT EXISTS (SELECT 1 FROM data_version WHERE id = 1);

-- Uppercase BEGIN so `wrangler d1 migrations apply --remote` keeps each trigger
-- body as one statement. One bump per inserted, updated, or deleted row.
CREATE TRIGGER IF NOT EXISTS data_version_transactions_insert
AFTER INSERT ON transactions
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_transactions_update
AFTER UPDATE ON transactions
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_transactions_delete
AFTER DELETE ON transactions
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_accounts_insert
AFTER INSERT ON accounts
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_accounts_update
AFTER UPDATE ON accounts
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_accounts_delete
AFTER DELETE ON accounts
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_items_insert
AFTER INSERT ON items
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_items_update
AFTER UPDATE ON items
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_items_delete
AFTER DELETE ON items
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_rules_insert
AFTER INSERT ON rules
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_rules_update
AFTER UPDATE ON rules
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_rules_delete
AFTER DELETE ON rules
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_categories_insert
AFTER INSERT ON categories
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_categories_update
AFTER UPDATE ON categories
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_categories_delete
AFTER DELETE ON categories
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_account_balances_insert
AFTER INSERT ON account_balances
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_account_balances_update
AFTER UPDATE ON account_balances
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_account_balances_delete
AFTER DELETE ON account_balances
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_budgets_insert
AFTER INSERT ON budgets
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_budgets_update
AFTER UPDATE ON budgets
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_budgets_delete
AFTER DELETE ON budgets
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_account_balance_history_insert
AFTER INSERT ON account_balance_history
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_account_balance_history_update
AFTER UPDATE ON account_balance_history
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS data_version_account_balance_history_delete
AFTER DELETE ON account_balance_history
BEGIN
  UPDATE data_version
  SET version = version + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  WHERE id = 1;
END;

-- listItems asks for the newest successful sync of one bank. This index lets that
-- lookup read one row instead of every sync_runs row.
CREATE INDEX IF NOT EXISTS idx_sync_runs_item_status_finished
  ON sync_runs (item_id, status, finished_at);
