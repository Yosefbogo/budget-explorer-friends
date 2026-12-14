// Migration 0010 (one Income category plus income_source) on made-up rows shaped
// like budget-db. Totals must not move; rules must keep filing paychecks as Income.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

const MIGRATION = readFileSync(new URL("../migrations/0010_income_source.sql", import.meta.url), "utf8");

function seed() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, group_name TEXT, sort_order INTEGER NOT NULL DEFAULT 0);
    INSERT INTO categories (name, created_at, group_name, sort_order) VALUES
      ('Income', 'x', 'Income', 24), ('Income – Paycheck', 'x', 'Income', 25),
      ('Income – Paycheck (expected, pending)', 'x', 'Income', 26), ('Income – Gifts', 'x', 'Income', 31),
      ('Income – Side business', 'x', 'Income', 32), ('Groceries', 'x', 'Food', 6),
      ('To savings – outside budget', 'x', 'Savings', 21);
    CREATE TABLE rules (id INTEGER PRIMARY KEY AUTOINCREMENT, field TEXT, match_type TEXT NOT NULL DEFAULT 'contains', pattern TEXT NOT NULL, category TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0);
    INSERT INTO rules (id, field, match_type, pattern, category) VALUES
      (1, NULL, 'contains', 'city school', 'Income – Paycheck'),
      (94, 'name', 'exact', 'Monthly Interest Paid', 'Income'),
      (106, NULL, 'contains', 'acme corp', 'Income – Paycheck'),
      (107, NULL, 'contains', 'side', 'Income – Side business'),
      (108, NULL, 'contains', 'fresh market', 'Groceries');
    CREATE TABLE transactions (transaction_id TEXT PRIMARY KEY, date TEXT, amount REAL, name TEXT, merchant_name TEXT, category TEXT, archived INTEGER NOT NULL DEFAULT 0);
    INSERT INTO transactions VALUES
      ('pay1', '2026-11-02', -1259.70, 'REMOTE ONLINE DEPOSIT # 1', NULL, 'Income – Paycheck', 0),
      ('pay2', '2026-11-20', -597.04, 'REMOTE ONLINE DEPOSIT # 1', NULL, 'Income – Paycheck', 0),
      ('gift', '2026-09-10', -200, 'Zelle payment', NULL, 'Income – Gifts', 0),
      ('giftold', '2026-07-01', -100, 'Zelle payment', NULL, 'Income – Gifts', 1),
      ('side', '2026-10-01', -250, 'Venmo', 'Venmo', 'Income – Side business', 0),
      ('int', '2026-10-31', -0.01, 'Monthly Interest Paid', NULL, 'Income', 0),
      ('cash', '2026-10-21', -450, 'ATM CASH DEPOSIT', NULL, 'Income', 0),
      ('food', '2026-11-04', 60, 'FRESH MARKET', 'Fresh Market', 'Groceries', 0),
      ('save', '2026-11-05', -500, 'BONUS', NULL, 'To savings – outside budget', 0);
  `);
  return db;
}

const totals = (db) => db.prepare(`SELECT
  (SELECT round(sum(amount), 2) FROM transactions) AS all_rows,
  (SELECT round(sum(amount), 2) FROM transactions WHERE archived = 0) AS counted,
  (SELECT round(sum(amount), 2) FROM transactions WHERE archived = 0 AND (category = 'Income' OR category LIKE 'Income %')) AS income,
  (SELECT count(*) FROM transactions WHERE archived = 1) AS archived`).get();

test("0010 keeps every total and tags each income row with its source", () => {
  const db = seed();
  const before = totals(db);
  db.exec(MIGRATION);
  assert.deepEqual({ ...totals(db) }, { ...before });
  const rows = Object.fromEntries(db.prepare("SELECT transaction_id, category, income_source FROM transactions").all().map((r) => [r.transaction_id, [r.category, r.income_source]]));
  assert.deepEqual(rows, {
    pay1: ["Income", "Paycheck"], pay2: ["Income", "Paycheck"], gift: ["Income", "Gifts"],
    giftold: ["Income", "Gifts"], side: ["Income", "Side business"], int: ["Income", "Interest"],
    cash: ["Income", null], food: ["Groceries", null], save: ["To savings – outside budget", null],
  });
  assert.deepEqual(db.prepare("SELECT name FROM categories ORDER BY name").all().map((r) => r.name), ["Groceries", "Income", "To savings – outside budget"]);
  db.close();
});

test("0010 points the old income rules at Income with a source", () => {
  const db = seed();
  db.exec(MIGRATION);
  const rules = Object.fromEntries(db.prepare("SELECT id, category, income_source FROM rules").all().map((r) => [r.id, [r.category, r.income_source]]));
  assert.deepEqual(rules, {
    1: ["Income", "Paycheck"], 94: ["Income", "Interest"], 106: ["Income", "Paycheck"],
    107: ["Income", "Side business"], 108: ["Groceries", null],
  });
  db.close();
});
