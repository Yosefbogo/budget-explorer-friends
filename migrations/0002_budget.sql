-- Budgets, category groups, and richer merchant rules.
-- Applied by hand with:
--   npx wrangler d1 migrations apply budget-db --remote
-- The Worker does not apply this file on its own, and scripts/ci_deploy.sh does not either.
-- No rows are inserted. The owner's categories and budget amounts are imported later.

CREATE TABLE budgets (
  month TEXT NOT NULL CHECK (length(month) = 7 AND month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  category TEXT NOT NULL,
  assigned REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (month, category)
);

ALTER TABLE categories ADD COLUMN group_name TEXT;
ALTER TABLE categories ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_categories_sort ON categories (sort_order, name);

-- field becomes optional: null means the pattern is compared to merchant_name or name.
-- A larger priority number is tried first. The same priority keeps the smaller id.
CREATE TABLE rules_v2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  field TEXT,
  match_type TEXT NOT NULL DEFAULT 'contains',
  pattern TEXT NOT NULL,
  category TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  amount_min REAL,
  amount_max REAL,
  account_mask TEXT,
  created_from_transaction_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT
);

INSERT INTO rules_v2 (
  id, field, match_type, pattern, category, priority, created_at, updated_at
)
SELECT id, field, match_type, pattern, category, 0, created_at, updated_at FROM rules;

DROP TABLE rules;
ALTER TABLE rules_v2 RENAME TO rules;

CREATE INDEX IF NOT EXISTS idx_rules_priority ON rules (priority, id);
