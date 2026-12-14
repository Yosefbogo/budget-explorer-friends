import { test } from "node:test";
import assert from "node:assert/strict";
import { applyRulesToUncategorized } from "../src/index.js";
import { openTestDb } from "./d1-shim.js";

// budget-explorer migration 0010 adds income_source to rules and transactions. A rule
// that files into Income stamps its source; every other rule, and a database without
// the column, behaves exactly as before. Made-up rows only.
async function seed(withSource) {
  // A database before the website's 0010, with or without the two income_source columns.
  const DB = openTestDb({ through: "0006_data_version.sql" });
  if (withSource) {
    await DB.exec("ALTER TABLE transactions ADD COLUMN income_source TEXT");
    await DB.exec("ALTER TABLE rules ADD COLUMN income_source TEXT");
  }
  const cols = withSource ? ", income_source" : "";
  const vals = (source) => (withSource ? ", " + (source == null ? "NULL" : "'" + source + "'") : "");
  await DB.exec(`INSERT INTO rules (field, match_type, pattern, category, created_at, updated_at${cols}) VALUES
    ('name', 'contains', 'acme corp', 'Income', 'x', 'x'${vals("Acme Corp")}),
    ('name', 'contains', 'fresh market', 'Groceries', 'x', 'x'${vals("Acme Corp")}),
    ('name', 'contains', 'demo deposit', 'Income', 'x', 'x'${vals(null)})`);
  await DB.exec(`INSERT INTO transactions (transaction_id, account_id, date, amount, name, pending, created_at, updated_at) VALUES
    ('t-pay', 'acc', '2026-11-20', -597.04, 'ACME CORP PAYROLL', 0, 'x', 'x'),
    ('t-food', 'acc', '2026-11-21', 60, 'FRESH MARKET', 0, 'x', 'x'),
    ('t-dep', 'acc', '2026-11-22', -50, 'DEMO DEPOSIT', 0, 'x', 'x')`);
  return { DB };
}

test("an Income rule stamps its income source; other rules do not", async () => {
  const env = await seed(true);
  const result = await applyRulesToUncategorized(env);
  assert.equal(result.labeled, 3);
  const rows = (await env.DB.prepare("SELECT transaction_id, category, category_source, income_source FROM transactions ORDER BY transaction_id").all()).results;
  assert.deepEqual(rows, [
    { transaction_id: "t-dep", category: "Income", category_source: "rule", income_source: null },
    { transaction_id: "t-food", category: "Groceries", category_source: "rule", income_source: null },
    { transaction_id: "t-pay", category: "Income", category_source: "rule", income_source: "Acme Corp" },
  ]);
});

test("rules still file charges on a database without income_source", async () => {
  const env = await seed(false);
  const result = await applyRulesToUncategorized(env);
  assert.equal(result.labeled, 3);
  const rows = (await env.DB.prepare("SELECT transaction_id, category FROM transactions ORDER BY transaction_id").all()).results;
  assert.deepEqual(rows, [
    { transaction_id: "t-dep", category: "Income" },
    { transaction_id: "t-food", category: "Groceries" },
    { transaction_id: "t-pay", category: "Income" },
  ]);
});
