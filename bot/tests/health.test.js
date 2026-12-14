import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { BudgetBotRPC, applyRulesToUncategorized, handleItemWebhook, storeSyncUpdate, syncAll } from "../src/index.js";
import { openTestDb } from "./d1-shim.js";

// Bank-login health, Plaid update mode (Reconnect), applying rules to older charges,
// and balance history. Invented data only.
const TOKEN = "access-production-HEALTH-TOKEN";

function mockKV() {
  const store = new Map();
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
  };
}
function makeEnv() {
  return { PLAID_CLIENT_ID: "client-test", PLAID_SECRET: "sandbox", PLAID_SECRET_PROD: "prod-secret", KV: mockKV(), DB: openTestDb() };
}
const rpc = (env) => new BudgetBotRPC({ waitUntil() {} }, env);
async function seed(env, status = "active") {
  await env.DB.prepare(
    "INSERT INTO items (item_id, institution, access_token, cursor, status, created_at) VALUES ('item-h', 'Health Bank', ?, '', ?, '2026-11-01T00:00:00.000Z')"
  ).bind(TOKEN, status).run();
}
function plaidOk(calls, extra = {}) {
  return async (url, init) => {
    const path = String(url);
    const body = init && init.body ? JSON.parse(init.body) : {};
    calls.push({ path, body });
    if (path.endsWith("/link/token/create")) return Response.json({ link_token: "link-update-token" });
    if (path.endsWith("/item/get")) return Response.json({ item: { institution_id: "ins_h" } });
    if (path.endsWith("/institutions/get_by_id")) return Response.json({ institution: { name: "Health Bank" } });
    if (path.endsWith("/accounts/get")) {
      return Response.json({ accounts: [
        { account_id: "acc-h", name: "Checking", type: "depository", mask: "7Q21", balances: { current: 500, available: 450, iso_currency_code: "USD" } },
        { account_id: "acc-new", name: "Savings", type: "depository", mask: "2222", balances: { current: 1000 } },
      ] });
    }
    if (path.endsWith("/transactions/sync")) {
      if (extra.syncError) return Response.json({ error_code: extra.syncError, error_message: "please sign in " + TOKEN });
      return Response.json({ accounts: [], added: [], modified: [], removed: [], next_cursor: "c-1", has_more: false });
    }
    return Response.json({ error_code: "UNEXPECTED" }, { status: 500 });
  };
}

describe("bank health and reconnect", { concurrency: false }, () => {
  test("a login error marks the bank, and a later good sync clears it", async () => {
    const env = makeEnv();
    await seed(env);
    globalThis.fetch = plaidOk([], { syncError: "ITEM_LOGIN_REQUIRED" });
    const bad = await syncAll(env, "test");
    assert.equal(bad.results[0].login_required, true);
    let row = await env.DB.prepare("SELECT status, last_error, last_error_code FROM items WHERE item_id = 'item-h'").first();
    assert.equal(row.status, "login_required");
    assert.equal(row.last_error_code, "ITEM_LOGIN_REQUIRED");
    assert.equal(row.last_error.includes(TOKEN), false);
    const listed = await rpc(env).listItems();
    assert.equal(listed[0].status, "login_required");
    assert.match(listed[0].last_error, /ITEM_LOGIN_REQUIRED/);

    // Still tried on the next sync; when it works, the bank is healthy again.
    globalThis.fetch = plaidOk([]);
    const good = await syncAll(env, "test");
    assert.equal(good.ok, true);
    row = await env.DB.prepare("SELECT status, last_error FROM items WHERE item_id = 'item-h'").first();
    assert.equal(row.status, "active");
    assert.equal(row.last_error, null);
  });

  test("other sync errors are recorded without changing the status", async () => {
    const env = makeEnv();
    await seed(env);
    globalThis.fetch = plaidOk([], { syncError: "INSTITUTION_DOWN" });
    await syncAll(env, "test");
    const row = await env.DB.prepare("SELECT status, last_error_code FROM items WHERE item_id = 'item-h'").first();
    assert.equal(row.status, "active");
    assert.equal(row.last_error_code, "INSTITUTION_DOWN");
  });

  test("reconnect uses Plaid update mode with the saved login and no new slot", async () => {
    const env = makeEnv();
    await seed(env, "login_required");
    const calls = [];
    globalThis.fetch = plaidOk(calls);
    const token = await rpc(env).createLinkToken("item-h");
    assert.equal(token.link_token, "link-update-token");
    assert.equal(token.mode, "update");
    assert.equal(token.item_id, "item-h");
    assert.deepEqual(token.must_keep, []);
    assert.match(token.warning, /selected/);
    const body = calls.find((c) => c.path.endsWith("/link/token/create")).body;
    assert.equal(body.access_token, TOKEN);
    assert.equal(body.products, undefined);
    assert.equal(body.update.account_selection_enabled, true);
    assert.equal(JSON.stringify(token).includes(TOKEN), false);

    const done = await rpc(env).finishReconnect("item-h");
    assert.equal(done.item_id, "item-h");
    assert.equal(JSON.stringify(done).includes(TOKEN), false);
    const row = await env.DB.prepare("SELECT status FROM items WHERE item_id = 'item-h'").first();
    assert.equal(row.status, "active");
    const newAcct = await env.DB.prepare("SELECT mask FROM accounts WHERE account_id = 'acc-new'").first();
    assert.equal(newAcct.mask, "2222");
    assert.equal(calls.some((c) => c.path.endsWith("/item/public_token/exchange")), false);

    await env.DB.prepare("UPDATE items SET status = 'removed' WHERE item_id = 'item-h'").run();
    await assert.rejects(rpc(env).createLinkToken("item-h"), /disconnected/);
    await assert.rejects(rpc(env).createLinkToken("bad id!"), /not valid/);
    await assert.rejects(rpc(env).finishReconnect("nope"), /No bank connection/);
  });

  test("balances are kept as one history row per account per day", async () => {
    const env = makeEnv();
    await seed(env);
    globalThis.fetch = plaidOk([]);
    await syncAll(env, "test");
    await syncAll(env, "test");
    const rows = await env.DB.prepare("SELECT account_id, date, current_balance FROM account_balance_history ORDER BY account_id").all();
    assert.equal(rows.results.length, 2);
    assert.equal(rows.results[0].current_balance, 500);
    assert.match(rows.results[0].date, /^\d{4}-\d{2}-\d{2}$/);
  });

  test("Plaid item webhooks update the bank's health", async () => {
    const env = makeEnv();
    await seed(env);
    await handleItemWebhook(env, { webhook_type: "ITEM", webhook_code: "PENDING_EXPIRATION", item_id: "item-h" });
    let row = await env.DB.prepare("SELECT status, last_error_code FROM items WHERE item_id = 'item-h'").first();
    assert.equal(row.status, "expiring");

    // A good sync keeps the notice: it does not renew the sign-in.
    globalThis.fetch = plaidOk([]);
    await syncAll(env, "test");
    row = await env.DB.prepare("SELECT status, last_error_code FROM items WHERE item_id = 'item-h'").first();
    assert.equal(row.status, "expiring");
    assert.equal(row.last_error_code, "PENDING_EXPIRATION");

    await handleItemWebhook(env, { webhook_type: "ITEM", webhook_code: "ERROR", item_id: "item-h", error: { error_code: "ITEM_LOGIN_REQUIRED", error_message: "bank says sign in" } });
    row = await env.DB.prepare("SELECT status, last_error FROM items WHERE item_id = 'item-h'").first();
    assert.equal(row.status, "login_required");
    assert.match(row.last_error, /Sign in to this bank again/);

    await handleItemWebhook(env, { webhook_type: "ITEM", webhook_code: "LOGIN_REPAIRED", item_id: "item-h" });
    row = await env.DB.prepare("SELECT status, last_error FROM items WHERE item_id = 'item-h'").first();
    assert.equal(row.status, "active");
    assert.equal(row.last_error, null);

    await handleItemWebhook(env, { webhook_type: "ITEM", webhook_code: "NEW_ACCOUNTS_AVAILABLE", item_id: "item-h" });
    row = await env.DB.prepare("SELECT status, last_error_code FROM items WHERE item_id = 'item-h'").first();
    assert.equal(row.status, "active");
    assert.equal(row.last_error_code, "NEW_ACCOUNTS_AVAILABLE");

    // Unknown or removed logins are ignored.
    await handleItemWebhook(env, { webhook_type: "ITEM", webhook_code: "ERROR", item_id: "someone-else" });
    await env.DB.prepare("UPDATE items SET status = 'removed' WHERE item_id = 'item-h'").run();
    await handleItemWebhook(env, { webhook_type: "ITEM", webhook_code: "LOGIN_REPAIRED", item_id: "item-h" });
    row = await env.DB.prepare("SELECT status FROM items WHERE item_id = 'item-h'").first();
    assert.equal(row.status, "removed");
  });

  test("applyRules files older uncategorized charges and leaves owner choices alone", async () => {
    const env = makeEnv();
    await seed(env);
    const mk = (id, extra = {}) => ({ transaction_id: id, account_id: "acc-h", amount: 9, date: "2026-11-03", name: "FARM STAND", merchant_name: "", pending: false, ...extra });
    await storeSyncUpdate(env, { item_id: "item-h", institution: "Health Bank" }, {
      accounts: [{ account_id: "acc-h", name: "Checking", type: "depository", mask: "7Q21" }],
      added: [mk("t1"), mk("t2"), mk("t3", { pending: true })],
      modified: [], removed: [], next_cursor: "c1", from_cursor: "",
    });
    await env.DB.prepare("UPDATE transactions SET category = 'Gifts', category_source = 'user', flagged = 0 WHERE transaction_id = 't2'").run();
    // Lower-case mask on the rule still matches Plaid's "7Q21". No field: merchant or bank text.
    await env.DB.prepare(
      "INSERT INTO rules (field, match_type, pattern, category, priority, account_mask, created_at) VALUES (NULL, 'contains', 'farm', 'Groceries', 1, '7q21', '2026-11-01T00:00:00Z')"
    ).run();
    const result = await new BudgetBotRPC({}, env).applyRules();
    assert.deepEqual(result, { checked: 2, labeled: 2 });
    const t1 = await env.DB.prepare("SELECT category, category_source, flagged FROM transactions WHERE transaction_id = 't1'").first();
    assert.deepEqual({ ...t1 }, { category: "Groceries", category_source: "rule", flagged: 0 });
    const t2 = await env.DB.prepare("SELECT category, category_source FROM transactions WHERE transaction_id = 't2'").first();
    assert.equal(t2.category, "Gifts");
    const t3 = await env.DB.prepare("SELECT category FROM transactions WHERE transaction_id = 't3'").first();
    assert.equal(t3.category, "Groceries");
    assert.deepEqual(await applyRulesToUncategorized(env), { checked: 0, labeled: 0 });
  });
});

describe("migration 0004 applies itself", { concurrency: false }, () => {
  test("a database without 0004 gets the table and columns on the next sync, once", async () => {
    const { ensureSchema0004 } = await import("../src/index.js");
    const env = makeEnv();
    // Make the database look like it did before 0004.
    await env.DB.exec("DROP TABLE account_balance_history");
    await env.DB.exec("ALTER TABLE items DROP COLUMN last_error");
    await env.DB.exec("ALTER TABLE items DROP COLUMN last_error_code");
    await env.DB.exec("ALTER TABLE items DROP COLUMN last_error_at");
    await env.DB.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)");
    await env.DB.exec("INSERT INTO account_balances VALUES ('acc-old', 123, NULL, 'USD', '2026-11-10T12:00:00Z')");
    await seed(env);
    globalThis.fetch = plaidOk([], { syncError: "ITEM_LOGIN_REQUIRED" });
    await syncAll(env, "test");
    const hist = await env.DB.prepare("SELECT date, current_balance FROM account_balance_history WHERE account_id = 'acc-old'").first();
    assert.equal(hist.current_balance, 123);
    assert.equal(hist.date, "2026-11-10");
    const row = await env.DB.prepare("SELECT status, last_error_code FROM items WHERE item_id = 'item-h'").first();
    assert.equal(row.status, "login_required");
    assert.equal(row.last_error_code, "ITEM_LOGIN_REQUIRED");
    const recorded = await env.DB.prepare("SELECT COUNT(*) AS n FROM d1_migrations WHERE name = '0004_net_worth_and_health.sql'").first();
    assert.equal(recorded.n, 1);
    const identity = await env.DB.prepare("SELECT COUNT(*) AS n FROM d1_migrations WHERE name = '0005_account_identity.sql'").first();
    assert.equal(identity.n, 1);
    // Running again changes nothing and does not fail.
    const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM d1_migrations").first();
    await ensureSchema0004({ DB: env.DB });
    const again = await env.DB.prepare("SELECT COUNT(*) AS n FROM d1_migrations").first();
    assert.equal(again.n, total.n);
  });

  test("a database with 0004 already applied is left alone", async () => {
    const { ensureSchema0004 } = await import("../src/index.js");
    const env = makeEnv();
    await ensureSchema0004(env);
    const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('items')").all();
    assert.equal(cols.results.filter((c) => c.name === "last_error").length, 1);
  });
});
