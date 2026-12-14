-- Net worth history and bank-connection health.
-- Applied by hand with:
--   npx wrangler d1 migrations apply budget-db --remote
-- The Worker does not apply this file on its own, and scripts/ci_deploy.sh does not either.
-- The Worker keeps working before this is applied: it skips the history and the error columns.

-- One balance per account per Eastern-time day, written on every sync.
-- The newest sync of the day wins. This is what the Net Worth chart draws.
CREATE TABLE IF NOT EXISTS account_balance_history (
  account_id TEXT NOT NULL,
  date TEXT NOT NULL CHECK (length(date) = 10),
  current_balance REAL,
  available_balance REAL,
  currency TEXT,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (account_id, date)
);

-- Start the history with the balances already cached by migration 0003.
INSERT OR IGNORE INTO account_balance_history (account_id, date, current_balance, available_balance, currency, fetched_at)
SELECT account_id, substr(fetched_at, 1, 10), current_balance, available_balance, currency, fetched_at FROM account_balances;

-- The last sync problem for each bank login, shown on the website's Banks page.
-- items.status can now also be 'login_required' (sign in again) or 'expiring' (sign-in ends soon).
ALTER TABLE items ADD COLUMN last_error TEXT;
ALTER TABLE items ADD COLUMN last_error_code TEXT;
ALTER TABLE items ADD COLUMN last_error_at TEXT;
