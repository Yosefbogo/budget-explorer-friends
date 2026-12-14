-- Apply by hand to budget-db after 0009_transaction_day_order.sql:
--   take a D1 Time Travel bookmark first, then apply and record it in d1_migrations.
-- One "Income" category. Where the money came from moves to income_source on the
-- transaction (and on the rule that files it). Amounts and kinds do not change, so
-- every total stays the same. Archived rows are tagged too and stay archived.

ALTER TABLE transactions ADD COLUMN income_source TEXT;
ALTER TABLE rules ADD COLUMN income_source TEXT;

INSERT OR IGNORE INTO categories (name, created_at, group_name, sort_order)
VALUES ('Income', datetime('now'), 'Income', 0);
UPDATE categories SET group_name = 'Income' WHERE name = 'Income';

-- Transactions: "Income – Gifts" becomes Income + "Gifts", and so on.
UPDATE transactions
SET income_source = CASE
  WHEN lower(trim(category)) = 'income' THEN income_source
  WHEN lower(trim(category)) LIKE 'income%' THEN
    CASE lower(trim(ltrim(substr(trim(category), 7), ' –—-:')))
      WHEN 'paycheck' THEN 'Paycheck'
      ELSE NULLIF(trim(ltrim(substr(trim(category), 7), ' –—-:')), '')
    END
  ELSE trim(category)
END,
category = 'Income'
WHERE lower(trim(category)) = 'paycheck'
   OR lower(trim(category)) LIKE 'income%'
   OR category IN (SELECT name FROM categories WHERE name <> 'Income' AND lower(trim(group_name)) IN ('income', 'inflow'));

-- Bank interest filed as plain Income is Interest.
UPDATE transactions
SET income_source = 'Interest'
WHERE category = 'Income' AND income_source IS NULL
  AND lower(trim(COALESCE(merchant_name, name, ''))) = 'monthly interest paid';

-- Rules: same move, so new charges land in Income with their source.
UPDATE rules
SET income_source = CASE
  WHEN lower(trim(pattern)) = 'monthly interest paid' THEN 'Interest'
  WHEN lower(trim(category)) = 'income' THEN income_source
  WHEN lower(trim(category)) LIKE 'income%' THEN
    CASE lower(trim(ltrim(substr(trim(category), 7), ' –—-:')))
      WHEN 'paycheck' THEN 'Paycheck'
      ELSE NULLIF(trim(ltrim(substr(trim(category), 7), ' –—-:')), '')
    END
  ELSE trim(category)
END,
category = 'Income'
WHERE lower(trim(category)) = 'paycheck'
   OR lower(trim(category)) LIKE 'income%'
   OR category IN (SELECT name FROM categories WHERE name <> 'Income' AND lower(trim(group_name)) IN ('income', 'inflow'));

DELETE FROM categories
WHERE name <> 'Income' AND (
  lower(trim(name)) = 'paycheck' OR lower(trim(name)) LIKE 'income%'
  OR lower(trim(group_name)) IN ('income', 'inflow')
);
