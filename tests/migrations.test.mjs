// The single migrations/ folder is the only schema history for budget-db (both Workers).
// These checks keep it safe to apply: production's d1_migrations table already records
// every file by name, so names must never change, and numbers must stay unique and in order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const dir = new URL("../migrations/", import.meta.url);
const files = readdirSync(dir).filter((n) => n.endsWith(".sql")).sort();

// The names production's d1_migrations table is expected to hold. The read-only
// Cloudflare check (.github/workflows/cloudflare-readonly.yml) compares this list with the
// live table. Renaming one would make wrangler try to run it again; most cannot run twice.
const APPLIED = [
  "0001_init.sql",
  "0002_budget.sql",
  "0003_account_balances.sql",
  "0004_net_worth_and_health.sql",
  "0005_account_identity.sql",
  "0006_data_version.sql",
  "0007_statement_csv_import.sql",
  "0008_archive_transactions.sql",
  "0009_transaction_day_order.sql",
  "0010_income_source.sql",
  "0011_receipt_messages.sql",
  "0012_receipt_matches.sql",
];

// Production (read-only check, 2026-11-29) has every file above recorded except 0003, which
// was applied by hand without a record. The next `wrangler d1 migrations apply` will run 0003
// again, so it must stay safe to repeat.
test("0003, never recorded in production, is safe to run again", () => {
  const sql = readFileSync(new URL("0003_account_balances.sql", dir), "utf8").replace(/--.*$/gm, "");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS account_balances/);
  assert.doesNotMatch(sql, /\b(ALTER|DROP|DELETE|UPDATE|INSERT)\b/i);
});

test("every recorded migration still exists under its exact name", () => {
  for (const name of APPLIED) assert.ok(files.includes(name), name + " is missing or renamed");
});

test("numbers are unique, four digits, and have no gaps", () => {
  const nums = files.map((n) => {
    const m = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(n);
    assert.ok(m, "bad migration file name: " + n);
    return Number(m[1]);
  });
  nums.forEach((n, i) => assert.equal(n, i + 1, "expected migration " + String(i + 1).padStart(4, "0") + ", found " + files[i]));
});

test("the whole chain applies cleanly to an empty database", () => {
  const db = new DatabaseSync(":memory:");
  for (const name of files) {
    try {
      db.exec(readFileSync(new URL(name, dir), "utf8"));
    } catch (e) {
      assert.fail(name + " failed on top of the earlier migrations: " + e.message);
    }
  }
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  for (const t of ["items", "accounts", "transactions", "categories", "rules", "budgets", "data_version", "receipt_messages", "receipt_matches"]) {
    assert.ok(tables.includes(t), t + " table missing after all migrations");
  }
});

test("names the bot records itself match real files", () => {
  const bot = readFileSync(new URL("../bot/src/index.js", import.meta.url), "utf8");
  const named = [...bot.matchAll(/"(\d{4}_[a-z0-9_]+\.sql)"/g)].map((m) => m[1]);
  assert.ok(named.length >= 2);
  for (const n of named) assert.ok(files.includes(n), "bot/src/index.js records " + n + ", which is not in migrations/");
});

test("new migrations (after 0012) are additive only", () => {
  // From 0013 on, a migration may add tables, columns, indexes and triggers, but must not
  // drop, delete or rewrite data. A data change needs a Time Travel bookmark and the owner's OK,
  // and then belongs in a file whose name ends in _data.sql so this check is a deliberate choice.
  for (const name of files.filter((n) => n > "0012" && !n.endsWith("_data.sql"))) {
    const sql = readFileSync(new URL(name, dir), "utf8").replace(/--.*$/gm, "");
    assert.doesNotMatch(sql, /\b(DROP\s+TABLE|DROP\s+COLUMN|DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b/i, name + " changes or removes data");
  }
});
