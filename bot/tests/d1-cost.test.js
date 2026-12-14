import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { BudgetBotRPC, applyRulesToUncategorized, ensureSchema0004 } from "../src/index.js";
import { openTestDb } from "./d1-shim.js";

// Cheaper D1 reads and writes. Invented rows only.
// These tests model the database as budget-bot's own migrations left it (through 0006).
function makeEnv() {
  return { DB: openTestDb({ through: "0006_data_version.sql" }) };
}
const rpc = (env) => new BudgetBotRPC({}, env);

async function versionOf(env) {
  const row = await env.DB.prepare("SELECT version FROM data_version WHERE id = 1").first();
  return row.version;
}

async function expectBump(env, sql, ...args) {
  const before = await versionOf(env);
  await env.DB.prepare(sql).bind(...args).run();
  assert.equal(await versionOf(env), before + 1, sql);
}

function countPrepares(db) {
  let n = 0;
  const orig = db.prepare.bind(db);
  db.prepare = (sql) => {
    n += 1;
    return orig(sql);
  };
  return {
    get n() { return n; },
    reset() { n = 0; },
  };
}

// Counts INSERT/UPDATE/DELETE statements sent to D1. A statement that changes
// zero rows still counts, because it was still a write attempt.
function countWriteStatements(db) {
  let n = 0;
  const orig = db.prepare.bind(db);
  const note = (sql) => {
    if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql || "")) n += 1;
  };
  db.prepare = (sql) => {
    const stmt = orig(sql);
    const origBind = stmt.bind.bind(stmt);
    const origRun = stmt.run.bind(stmt);
    stmt.bind = (...args) => {
      const bound = origBind(...args);
      const run = bound.run.bind(bound);
      bound.run = async (...runArgs) => {
        note(bound.sql || sql);
        return run(...runArgs);
      };
      return bound;
    };
    stmt.run = async (...args) => {
      note(sql);
      return origRun(...args);
    };
    return stmt;
  };
  const origBatch = db.batch.bind(db);
  db.batch = async (statements) => {
    for (const statement of statements) note(statement.sql);
    return origBatch(statements);
  };
  return {
    get n() { return n; },
    reset() { n = 0; },
  };
}

describe("data_version triggers", { concurrency: false }, () => {
  test("the counter starts at 1 and each insert, update, and delete bumps it by 1", async () => {
    const env = makeEnv();
    assert.equal(await versionOf(env), 1);

    const steps = [
      ["INSERT INTO transactions (transaction_id, created_at, updated_at) VALUES ('t-ver', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"],
      ["UPDATE transactions SET note = 'n' WHERE transaction_id = 't-ver'"],
      ["DELETE FROM transactions WHERE transaction_id = 't-ver'"],
      ["INSERT INTO items (item_id, access_token, created_at) VALUES ('i-ver', 'tok-test', '2026-01-01T00:00:00Z')"],
      ["UPDATE items SET institution = 'Test Bank' WHERE item_id = 'i-ver'"],
      ["INSERT INTO accounts (account_id, item_id, name) VALUES ('a-ver', 'i-ver', 'Checking')"],
      ["UPDATE accounts SET name = 'Savings' WHERE account_id = 'a-ver'"],
      ["DELETE FROM accounts WHERE account_id = 'a-ver'"],
      ["DELETE FROM items WHERE item_id = 'i-ver'"],
      ["INSERT INTO rules (pattern, category, created_at) VALUES ('cafe', 'Coffee', '2026-01-01T00:00:00Z')"],
      ["UPDATE rules SET pattern = 'cafe2' WHERE pattern = 'cafe'"],
      ["DELETE FROM rules WHERE pattern = 'cafe2'"],
      ["INSERT INTO categories (name, created_at) VALUES ('Coffee', '2026-01-01T00:00:00Z')"],
      ["UPDATE categories SET group_name = 'Food' WHERE name = 'Coffee'"],
      ["DELETE FROM categories WHERE name = 'Coffee'"],
      ["INSERT INTO account_balances (account_id, fetched_at) VALUES ('a-bal', '2026-01-01T00:00:00Z')"],
      ["UPDATE account_balances SET current_balance = 1 WHERE account_id = 'a-bal'"],
      ["DELETE FROM account_balances WHERE account_id = 'a-bal'"],
      ["INSERT INTO budgets (month, category, assigned) VALUES ('2026-11', 'Coffee', 10)"],
      ["UPDATE budgets SET assigned = 11 WHERE month = '2026-11' AND category = 'Coffee'"],
      ["DELETE FROM budgets WHERE month = '2026-11' AND category = 'Coffee'"],
      ["INSERT INTO account_balance_history (account_id, date, fetched_at) VALUES ('a-bal', '2026-11-01', '2026-01-01T00:00:00Z')"],
      ["UPDATE account_balance_history SET current_balance = 2 WHERE account_id = 'a-bal' AND date = '2026-11-01'"],
      ["DELETE FROM account_balance_history WHERE account_id = 'a-bal' AND date = '2026-11-01'"],
    ];
    for (const [sql] of steps) await expectBump(env, sql);

    // A write that matches no row does not move the counter.
    const still = await versionOf(env);
    await env.DB.prepare("DELETE FROM categories WHERE name = 'missing'").run();
    assert.equal(await versionOf(env), still);

    // One statement that inserts two rows bumps once per row.
    const beforePair = await versionOf(env);
    await env.DB.exec(
      "INSERT INTO categories (name, created_at) VALUES ('Alpha', '2026-01-01T00:00:00Z'), ('Beta', '2026-01-01T00:00:00Z')"
    );
    assert.equal(await versionOf(env), beforePair + 2);
  });
});

describe("rules pass writes", { concurrency: false }, () => {
  test("already-flagged rows are not written again and do not bump the version", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      "INSERT INTO items (item_id, access_token, created_at) VALUES ('item-r', 'tok-test', '2026-01-01T00:00:00Z')"
    ).run();
    await env.DB.prepare(
      `INSERT INTO transactions (
         transaction_id, account_id, date, amount, name, pending, flagged, created_at, updated_at, removed
       ) VALUES ('t-flagged', 'acc-r', '2026-11-02', 8, 'UNKNOWN SHOP', 0, 1, '2026-11-02T00:00:00Z', '2026-11-02T00:00:00Z', 0)`
    ).run();
    await env.DB.prepare(
      `INSERT INTO transactions (
         transaction_id, account_id, date, amount, name, pending, flagged, created_at, updated_at, removed
       ) VALUES ('t-new', 'acc-r', '2026-11-03', 4, 'OTHER SHOP', 0, 0, '2026-11-03T00:00:00Z', '2026-11-03T00:00:00Z', 0)`
    ).run();

    const writes = countWriteStatements(env.DB);
    const before = await versionOf(env);
    writes.reset();
    const first = await applyRulesToUncategorized(env);
    assert.deepEqual(first, { checked: 2, labeled: 0 });
    // The unflagged row is flagged once. The row that was already flagged is not written.
    assert.equal(writes.n, 1);
    assert.equal(await versionOf(env), before + 1);
    const flagged = await env.DB.prepare(
      "SELECT flagged, updated_at FROM transactions WHERE transaction_id = 't-flagged'"
    ).first();
    assert.equal(flagged.flagged, 1);
    assert.equal(flagged.updated_at, "2026-11-02T00:00:00Z");
    const newly = await env.DB.prepare(
      "SELECT flagged FROM transactions WHERE transaction_id = 't-new'"
    ).first();
    assert.equal(newly.flagged, 1);

    writes.reset();
    const versionAfterFlag = await versionOf(env);
    const again = await applyRulesToUncategorized(env);
    assert.deepEqual(again, { checked: 2, labeled: 0 });
    assert.equal(writes.n, 0);
    assert.equal(await versionOf(env), versionAfterFlag);
    const untouched = await env.DB.prepare(
      "SELECT updated_at FROM transactions WHERE transaction_id = 't-flagged'"
    ).first();
    assert.equal(untouched.updated_at, "2026-11-02T00:00:00Z");
  });

  test("a matching rule still labels an already-flagged charge", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      "INSERT INTO rules (match_type, pattern, category, priority, created_at) VALUES ('contains', 'market', 'Groceries', 1, '2026-01-01T00:00:00Z')"
    ).run();
    await env.DB.prepare(
      `INSERT INTO transactions (
         transaction_id, date, amount, name, merchant_name, pending, flagged, created_at, updated_at, removed
       ) VALUES ('t-market', '2026-11-04', 12, 'MARKET', 'Corner Market', 0, 1, '2026-11-04T00:00:00Z', '2026-11-04T00:00:00Z', 0)`
    ).run();
    const before = await versionOf(env);
    const result = await new BudgetBotRPC({}, env).applyRules();
    assert.deepEqual(result, { checked: 1, labeled: 1 });
    const row = await env.DB.prepare(
      "SELECT category, category_source, flagged FROM transactions WHERE transaction_id = 't-market'"
    ).first();
    assert.equal(row.category, "Groceries");
    assert.equal(row.category_source, "rule");
    assert.equal(row.flagged, 0);
    assert.equal(await versionOf(env), before + 1);
  });
});

describe("listItems last sync", { concurrency: false }, () => {
  test("last_synced_at is the newest successful sync for that bank", async () => {
    const env = makeEnv();
    const addItem = (id, created) => env.DB.prepare(
      "INSERT INTO items (item_id, institution, access_token, status, created_at) VALUES (?, 'Bank', 'tok-test', 'active', ?)"
    ).bind(id, created).run();
    const addRun = (id, status, finished) => env.DB.prepare(
      "INSERT INTO sync_runs (item_id, trigger, started_at, finished_at, status) VALUES (?, 'test', '2026-11-01T00:00:00Z', ?, ?)"
    ).bind(id, finished, status).run();

    await addItem("item-a", "2026-11-01T00:00:00Z");
    await addItem("item-b", "2026-11-02T00:00:00Z");
    await addItem("item-c", "2026-11-03T00:00:00Z");
    await addItem("item-d", "2026-11-04T00:00:00Z");
    await addItem("item-e", "2026-11-05T00:00:00Z");

    await addRun("item-a", "ok", "2026-11-01T01:00:00Z");
    await addRun("item-a", "ok", "2026-11-02T01:00:00Z");
    await addRun("item-a", "error", "2026-11-03T01:00:00Z");
    await addRun("item-a", "ok", null);
    await addRun("item-b", "ok", "2026-11-04T01:00:00Z");
    await addRun("item-c", "error", "2026-11-05T01:00:00Z");
    await addRun("item-d", "ok", null);

    const listed = await rpc(env).listItems();
    const byId = new Map(listed.map((row) => [row.item_id, row.last_synced_at]));
    for (const id of ["item-a", "item-b", "item-c", "item-d", "item-e"]) {
      const max = await env.DB.prepare(
        "SELECT MAX(finished_at) AS last_synced_at FROM sync_runs WHERE item_id = ? AND status = 'ok'"
      ).bind(id).first();
      assert.equal(byId.get(id) ?? null, max.last_synced_at ?? null, id);
    }
    assert.equal(byId.get("item-a"), "2026-11-02T01:00:00Z");
    assert.equal(byId.get("item-b"), "2026-11-04T01:00:00Z");
    assert.equal(byId.get("item-c"), null);
    assert.equal(byId.get("item-d"), null);
    assert.equal(byId.get("item-e"), null);

    const index = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sync_runs_item_status_finished'"
    ).first();
    assert.equal(index.name, "idx_sync_runs_item_status_finished");
    const plan = await env.DB.prepare(
      `EXPLAIN QUERY PLAN
       SELECT finished_at FROM sync_runs
       WHERE item_id = 'item-a' AND status = 'ok' AND finished_at IS NOT NULL
       ORDER BY finished_at DESC
       LIMIT 1`
    ).all();
    const detail = (plan.results || []).map((row) => row.detail).join("\n");
    assert.match(detail, /idx_sync_runs_item_status_finished/);
  });
});

describe("schema check", { concurrency: false }, () => {
  test("when 0004 and 0005 are recorded, the check is one query", async () => {
    const env = makeEnv();
    await env.DB.exec(
      "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)"
    );
    await env.DB.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind("0004_net_worth_and_health.sql").run();
    await env.DB.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind("0005_account_identity.sql").run();
    const prepares = countPrepares(env.DB);
    prepares.reset();
    await ensureSchema0004(env);
    assert.equal(prepares.n, 1);
    prepares.reset();
    await ensureSchema0004(env);
    assert.equal(prepares.n, 0);

    // The old check, still used when those names are not recorded yet.
    const fresh = makeEnv();
    await fresh.DB.exec(
      "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)"
    );
    const full = countPrepares(fresh.DB);
    await ensureSchema0004(fresh);
    assert.ok(full.n > 1);
  });

  test("0004 recorded without 0005 still adds the missing 0005 column", async () => {
    const env = makeEnv();
    await env.DB.exec("DROP INDEX IF EXISTS idx_transactions_replaced");
    await env.DB.exec("ALTER TABLE transactions DROP COLUMN replaced_by");
    await env.DB.exec(
      "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)"
    );
    await env.DB.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind("0004_net_worth_and_health.sql").run();
    await ensureSchema0004(env);
    const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('transactions')").all();
    assert.equal(cols.results.some((col) => col.name === "replaced_by"), true);
    const recorded = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM d1_migrations WHERE name = '0005_account_identity.sql'"
    ).first();
    assert.equal(recorded.n, 1);
  });
});
