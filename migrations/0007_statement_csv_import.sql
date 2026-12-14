-- Apply by hand to budget-db after budget-bot's 0006_data_version.sql.
-- Existing rows and future Plaid inserts retain the default source.
ALTER TABLE transactions ADD COLUMN source TEXT NOT NULL DEFAULT 'plaid';
ALTER TABLE transactions ADD COLUMN statement_reference TEXT;

CREATE INDEX idx_transactions_account_statement_reference
  ON transactions (account_id, statement_reference)
  WHERE statement_reference IS NOT NULL;

CREATE INDEX idx_transactions_account_date_amount_name
  ON transactions (account_id, date, amount, name);
