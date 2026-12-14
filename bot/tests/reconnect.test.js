import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { BudgetBotRPC, syncAll } from "../src/index.js";
import { openTestDb } from "./d1-shim.js";

// Reconnect duplicates, missing accounts, the Chase stable id, the new-link guard,
// the sync lock, hide/delete, and the one-off cleanup. Invented data only.
const TOKEN = "access-production-RECONNECT-TOKEN";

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
  return {
    PLAID_CLIENT_ID: "client-test",
    PLAID_SECRET: "sandbox",
    PLAID_SECRET_PROD: "prod-secret",
    KV: mockKV(),
    DB: openTestDb(),
  };
}

const rpc = (env) => new BudgetBotRPC({ waitUntil() {} }, env);

async function seedItem(env, { itemId, institution, institutionId, status = "active" }) {
  await env.DB.prepare(
    `INSERT INTO items (item_id, institution, institution_id, access_token, cursor, status, created_at)
     VALUES (?, ?, ?, ?, '', ?, '2026-11-01T00:00:00.000Z')`
  ).bind(itemId, institution, institutionId, TOKEN, status).run();
}

async function seedAccount(env, row) {
  const seen = row.last_seen_at || "2026-11-01T00:00:00.000Z";
  await env.DB.prepare(
    `INSERT INTO accounts (
       account_id, item_id, name, official_name, type, subtype, mask, institution,
       persistent_account_id, status, first_seen_at, last_seen_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    row.account_id,
    row.item_id,
    row.name,
    row.official_name || row.name,
    row.type,
    row.subtype || null,
    row.mask,
    row.institution || null,
    row.persistent_account_id || null,
    row.status || "active",
    row.first_seen_at || seen,
    seen
  ).run();
}

async function seedTxn(env, row) {
  await env.DB.prepare(
    `INSERT INTO transactions (
       transaction_id, account_id, date, amount, name, merchant_name, pending,
       category, category_source, flagged, note, created_at, updated_at, removed
     ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 0)`
  ).bind(
    row.transaction_id,
    row.account_id,
    row.date,
    row.amount,
    row.name,
    row.merchant_name || row.name,
    row.category || null,
    row.category_source || null,
    row.flagged ? 1 : 0,
    row.note || null
  ).run();
}

function plaidRouter(handlers) {
  return async (url) => {
    const path = String(url);
    for (const [suffix, respond] of handlers) {
      if (path.endsWith(suffix)) return respond(path);
    }
    return Response.json({ error_code: "UNEXPECTED", error_message: path });
  };
}

describe("reconnect account identity", { concurrency: false }, () => {
  test("a re-added card with a new account id keeps categories, notes, and older rows", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-cap", institution: "Capital One", institutionId: "ins_cap" });
    await seedAccount(env, {
      account_id: "acc-old-vx",
      item_id: "item-cap",
      name: "Venture X",
      type: "credit",
      subtype: "credit card",
      mask: "4242",
      institution: "Capital One",
    });
    await seedTxn(env, {
      transaction_id: "old-recent",
      account_id: "acc-old-vx",
      date: "2026-11-20",
      amount: 42.5,
      name: "BLUE BOTTLE",
      category: "Coffee",
      category_source: "user",
      note: "morning",
    });
    await seedTxn(env, {
      transaction_id: "old-history",
      account_id: "acc-old-vx",
      date: "2026-08-10",
      amount: 80,
      name: "PARIS METRO",
      category: "Travel",
      category_source: "user",
      note: "metro",
    });
    await env.DB.prepare(
      `INSERT INTO rules (field, match_type, pattern, category, priority, created_from_transaction_id, created_at)
       VALUES ('name', 'contains', 'blue', 'Coffee', 1, 'old-recent', '2026-11-01T00:00:00Z')`
    ).run();
    await env.DB.prepare(
      "INSERT INTO account_balances (account_id, current_balance, available_balance, currency, fetched_at) VALUES ('acc-old-vx', 10, 10, 'USD', '2026-11-01T00:00:00Z')"
    ).run();

    const fresh = {
      account_id: "acc-new-vx",
      name: "Venture X",
      official_name: "Venture X",
      type: "credit",
      subtype: "credit card",
      mask: "4242",
      balances: { current: 20, iso_currency_code: "USD" },
    };
    globalThis.fetch = plaidRouter([
      ["/item/get", () => Response.json({ item: { institution_id: "ins_cap" } })],
      ["/institutions/get_by_id", () => Response.json({ institution: { name: "Capital One" } })],
      ["/accounts/get", () => Response.json({ accounts: [fresh] })],
      ["/transactions/sync", () => Response.json({
        accounts: [fresh],
        added: [{
          transaction_id: "new-recent",
          account_id: "acc-new-vx",
          amount: 42.5,
          date: "2026-11-21",
          name: "BLUE BOTTLE",
          pending: false,
        }],
        modified: [],
        removed: [],
        next_cursor: "cursor-new",
        has_more: false,
      })],
    ]);

    const done = await rpc(env).finishReconnect("item-cap");
    assert.equal(done.item_id, "item-cap");
    assert.equal(done.added.length, 1);
    assert.equal(done.added[0].account_id, "acc-new-vx");
    assert.equal(done.merged.length, 1);
    assert.equal(done.merged[0].account_id, "acc-old-vx");
    assert.equal(done.merged[0].merged_into, "acc-new-vx");
    assert.equal(done.missing.length, 0);
    assert.equal(done.transactions_added, 1);
    assert.equal(JSON.stringify(done).includes(TOKEN), false);

    const old = await env.DB.prepare("SELECT status, merged_into FROM accounts WHERE account_id = 'acc-old-vx'").first();
    assert.equal(old.status, "merged");
    assert.equal(old.merged_into, "acc-new-vx");
    const live = await env.DB.prepare(
      "SELECT transaction_id, category, category_source, note, flagged FROM transactions WHERE removed = 0 ORDER BY transaction_id"
    ).all();
    assert.deepEqual(live.results.map((row) => row.transaction_id), ["new-recent", "old-history"]);
    const recent = live.results.find((row) => row.transaction_id === "new-recent");
    assert.equal(recent.category, "Coffee");
    assert.equal(recent.category_source, "user");
    assert.equal(recent.note, "morning");
    assert.equal(recent.flagged, 0);
    const history = live.results.find((row) => row.transaction_id === "old-history");
    assert.equal(history.category, "Travel");
    assert.equal(history.note, "metro");
    const historyAccount = await env.DB.prepare("SELECT account_id FROM transactions WHERE transaction_id = 'old-history'").first();
    assert.equal(historyAccount.account_id, "acc-new-vx");
    const replaced = await env.DB.prepare("SELECT removed, replaced_by, category, note FROM transactions WHERE transaction_id = 'old-recent'").first();
    assert.equal(replaced.removed, 1);
    assert.equal(replaced.replaced_by, "new-recent");
    assert.equal(replaced.category, "Coffee");
    assert.equal(replaced.note, "morning");
    const rule = await env.DB.prepare("SELECT created_from_transaction_id FROM rules").first();
    assert.equal(rule.created_from_transaction_id, "new-recent");
    const staleBalance = await env.DB.prepare("SELECT COUNT(*) AS n FROM account_balances WHERE account_id = 'acc-old-vx'").first();
    assert.equal(staleBalance.n, 0);
    const dupes = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM transactions WHERE removed = 0 AND amount = 42.5 AND name = 'BLUE BOTTLE'"
    ).first();
    assert.equal(dupes.n, 1);
  });

  test("a reconnect backfill of 150 charges stays under D1's 100-value limit and carries the owner's choices", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-big", institution: "Capital One", institutionId: "ins_cap" });
    await seedAccount(env, { account_id: "acc-old-big", item_id: "item-big", name: "Savor", type: "credit", subtype: "credit card", mask: "4321", institution: "Capital One" });
    const day = (i) => "2026-09-" + String(1 + (i % 28)).padStart(2, "0");
    for (let i = 0; i < 150; i++) {
      await seedTxn(env, { transaction_id: "old-" + i, account_id: "acc-old-big", date: day(i), amount: 10 + i, name: "SHOP " + i, category: "Groceries", category_source: "user" });
    }
    // The owner archived one charge and moved another to October (website columns).
    await env.DB.prepare("UPDATE transactions SET archived = 1, archived_at = '2026-11-02T00:00:00Z', archive_reason = 'duplicate' WHERE transaction_id = 'old-3'").run();
    await env.DB.exec("ALTER TABLE transactions ADD COLUMN budget_month TEXT");
    await env.DB.prepare("UPDATE transactions SET budget_month = '2026-10' WHERE transaction_id = 'old-4'").run();

    const fresh = { account_id: "acc-new-big", name: "Savor", official_name: "Savor", type: "credit", subtype: "credit card", mask: "4321", balances: { current: 5, iso_currency_code: "USD" } };
    const added = [];
    for (let i = 0; i < 150; i++) added.push({ transaction_id: "new-" + i, account_id: "acc-new-big", amount: 10 + i, date: day(i), name: "SHOP " + i, pending: false });
    globalThis.fetch = plaidRouter([
      ["/item/get", () => Response.json({ item: { institution_id: "ins_cap" } })],
      ["/institutions/get_by_id", () => Response.json({ institution: { name: "Capital One" } })],
      ["/accounts/get", () => Response.json({ accounts: [fresh] })],
      ["/transactions/sync", () => Response.json({ accounts: [fresh], added, modified: [], removed: [], next_cursor: "cursor-big", has_more: false })],
    ]);

    const done = await rpc(env).finishReconnect("item-big");
    assert.equal(done.merged.length, 1);
    const item = await env.DB.prepare("SELECT cursor, last_error FROM items WHERE item_id = 'item-big'").first();
    assert.equal(item.cursor, "cursor-big", "the cursor must move (it stayed put when the query broke)");
    assert.equal(item.last_error, null);
    const live = await env.DB.prepare("SELECT COUNT(*) AS n FROM transactions WHERE removed = 0").first();
    assert.equal(live.n, 150, "each charge once: new rows live, old rows replaced");
    const archived = await env.DB.prepare("SELECT archived, archived_at, archive_reason FROM transactions WHERE transaction_id = 'new-3'").first();
    assert.deepEqual({ ...archived }, { archived: 1, archived_at: "2026-11-02T00:00:00Z", archive_reason: "duplicate" });
    const moved = await env.DB.prepare("SELECT budget_month, category, category_source FROM transactions WHERE transaction_id = 'new-4'").first();
    assert.deepEqual({ ...moved }, { budget_month: "2026-10", category: "Groceries", category_source: "user" });
  });

  test("an account Plaid stops returning is marked missing and shown to the site", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-h", institution: "Health Bank", institutionId: "ins_h" });
    await seedAccount(env, { account_id: "acc-keep", item_id: "item-h", name: "Checking", type: "depository", subtype: "checking", mask: "1111" });
    await seedAccount(env, { account_id: "acc-gone", item_id: "item-h", name: "Savings", type: "depository", subtype: "savings", mask: "2222" });
    const keep = { account_id: "acc-keep", name: "Checking", type: "depository", subtype: "checking", mask: "1111", balances: { current: 5, iso_currency_code: "USD" } };
    globalThis.fetch = plaidRouter([
      ["/item/get", () => Response.json({ item: { institution_id: "ins_h" } })],
      ["/accounts/get", () => Response.json({ accounts: [keep] })],
      ["/transactions/sync", () => Response.json({ accounts: [keep], added: [], modified: [], removed: [], next_cursor: "c", has_more: false })],
    ]);
    await syncAll(env, "test");
    const gone = await env.DB.prepare("SELECT status FROM accounts WHERE account_id = 'acc-gone'").first();
    assert.equal(gone.status, "missing");
    const keepRow = await env.DB.prepare("SELECT status FROM accounts WHERE account_id = 'acc-keep'").first();
    assert.equal(keepRow.status, "active");
    const listed = await rpc(env).listItems();
    const accounts = listed[0].accounts;
    assert.equal(accounts.find((account) => account.account_id === "acc-gone").status, "missing");
    const required = await rpc(env).requiredReconnectAccounts("item-h");
    assert.equal(required.accounts.length, 1);
    assert.equal(required.accounts[0].account_id, "acc-keep");
    assert.equal(required.already_missing[0].account_id, "acc-gone");
    assert.match(required.warning, /selected/);
  });

  test("Chase links on persistent_account_id, and a different institution does not", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-chase", institution: "Chase", institutionId: "ins_chase" });
    await seedAccount(env, {
      account_id: "acc-chase-old",
      item_id: "item-chase",
      name: "TOTAL CHECKING",
      type: "depository",
      subtype: "checking",
      mask: "3333",
      persistent_account_id: "chase-persist-1",
    });
    await seedTxn(env, {
      transaction_id: "old-rent",
      account_id: "acc-chase-old",
      date: "2026-11-01",
      amount: 15,
      name: "RENT",
      category: "Rent",
      category_source: "user",
      note: "nov",
    });
    const fresh = {
      account_id: "acc-chase-new",
      name: "CHASE TOTAL",
      type: "depository",
      subtype: "checking",
      mask: "9999",
      persistent_account_id: "chase-persist-1",
      balances: { current: 1, iso_currency_code: "USD" },
    };
    globalThis.fetch = plaidRouter([
      ["/item/get", () => Response.json({ item: { institution_id: "ins_chase" } })],
      ["/institutions/get_by_id", () => Response.json({ institution: { name: "Chase" } })],
      ["/accounts/get", () => Response.json({ accounts: [fresh] })],
      ["/transactions/sync", () => Response.json({
        accounts: [fresh],
        added: [{ transaction_id: "new-rent", account_id: "acc-chase-new", amount: 15, date: "2026-11-02", name: "RENT", pending: false }],
        modified: [],
        removed: [],
        next_cursor: "c-chase",
        has_more: false,
      })],
    ]);
    await syncAll(env, "test");
    const old = await env.DB.prepare("SELECT status, merged_into FROM accounts WHERE account_id = 'acc-chase-old'").first();
    assert.equal(old.status, "merged");
    assert.equal(old.merged_into, "acc-chase-new");
    const rent = await env.DB.prepare("SELECT category, category_source, note, account_id FROM transactions WHERE transaction_id = 'new-rent'").first();
    assert.equal(rent.category, "Rent");
    assert.equal(rent.category_source, "user");
    assert.equal(rent.note, "nov");
    assert.equal(rent.account_id, "acc-chase-new");

    await seedItem(env, { itemId: "item-other", institution: "Other Bank", institutionId: "ins_other" });
    const foreign = {
      account_id: "acc-foreign",
      name: "OTHER CHECKING",
      type: "depository",
      subtype: "checking",
      mask: "3333",
      persistent_account_id: "chase-persist-1",
      balances: { current: 1, iso_currency_code: "USD" },
    };
    globalThis.fetch = plaidRouter([
      ["/item/get", () => Response.json({ item: { institution_id: "ins_other" } })],
      ["/institutions/get_by_id", () => Response.json({ institution: { name: "Other Bank" } })],
      ["/accounts/get", () => Response.json({ accounts: [foreign] })],
      ["/transactions/sync", () => Response.json({ accounts: [foreign], added: [], modified: [], removed: [], next_cursor: "c-other", has_more: false })],
    ]);
    // Sync only the other login by removing the chase login from the active set.
    await env.DB.prepare("UPDATE items SET status = 'removed' WHERE item_id = 'item-chase'").run();
    await syncAll(env, "test");
    const foreignRow = await env.DB.prepare("SELECT status, merged_into FROM accounts WHERE account_id = 'acc-foreign'").first();
    assert.equal(foreignRow.status, "active");
    assert.equal(foreignRow.merged_into, null);
    const stillMerged = await env.DB.prepare("SELECT merged_into FROM accounts WHERE account_id = 'acc-chase-old'").first();
    assert.equal(stillMerged.merged_into, "acc-chase-new");
  });

  test("linking a card that is already connected is refused before the token is exchanged", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-chase", institution: "Chase", institutionId: "ins_chase" });
    await seedAccount(env, {
      account_id: "acc-his",
      item_id: "item-chase",
      name: "TOTAL CHECKING",
      type: "depository",
      subtype: "checking",
      mask: "4444",
    });
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return Response.json({ error_code: "SHOULD_NOT_BE_CALLED" });
    };
    await assert.rejects(
      rpc(env).exchangePublicToken("public-sandbox-duplicate", {
        id: "ins_chase",
        name: "Chase",
        accounts: [{ mask: "4444", name: "Total Checking" }],
      }),
      /Use Reconnect/
    );
    assert.equal(calls, 0);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first();
    assert.equal(count.n, 1);

    globalThis.fetch = plaidRouter([
      ["/item/public_token/exchange", () => Response.json({ access_token: TOKEN, item_id: "item-wife" })],
      ["/item/webhook/update", () => Response.json({ item: { webhook: "ok" } })],
      ["/item/get", () => Response.json({ item: { institution_id: "ins_chase" } })],
      ["/institutions/get_by_id", () => Response.json({ institution: { name: "Chase" } })],
      ["/accounts/get", () => Response.json({ accounts: [{ account_id: "acc-hers", name: "TOTAL CHECKING", type: "depository", subtype: "checking", mask: "5555", balances: { current: 1, iso_currency_code: "USD" } }] })],
      ["/transactions/sync", () => Response.json({ accounts: [], added: [], modified: [], removed: [], next_cursor: "c-wife", has_more: false })],
    ]);
    const linked = await rpc(env).exchangePublicToken("public-sandbox-wife", {
      id: "ins_chase",
      name: "Chase",
      accounts: [{ mask: "5555", name: "TOTAL CHECKING" }],
    });
    assert.equal(linked.item_id, "item-wife");
    const stored = await env.DB.prepare("SELECT institution_id, status FROM items WHERE item_id = 'item-wife'").first();
    assert.equal(stored.institution_id, "ins_chase");
    assert.equal(stored.status, "active");
  });

  test("a spouse's login with a joint card is accepted and never takes over the owner's card", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-his", institution: "Chase", institutionId: "ins_chase" });
    await seedAccount(env, { account_id: "acc-joint-his", item_id: "item-his", name: "SAPPHIRE", type: "credit", subtype: "credit card", mask: "7777", persistent_account_id: "joint-1" });
    await seedTxn(env, { transaction_id: "his-dinner", account_id: "acc-joint-his", date: "2026-11-10", amount: 60, name: "DINNER", category: "Dining Out", category_source: "user" });
    const jointOnHers = { account_id: "acc-joint-hers", name: "SAPPHIRE", type: "credit", subtype: "credit card", mask: "7777", persistent_account_id: "joint-1", balances: { current: 1, iso_currency_code: "USD" } };
    const hersOnly = { account_id: "acc-hers", name: "FREEDOM", type: "credit", subtype: "credit card", mask: "8888", balances: { current: 1, iso_currency_code: "USD" } };
    globalThis.fetch = plaidRouter([
      ["/item/public_token/exchange", () => Response.json({ access_token: TOKEN, item_id: "item-hers" })],
      ["/item/webhook/update", () => Response.json({ item: { webhook: "ok" } })],
      ["/item/get", () => Response.json({ item: { institution_id: "ins_chase" } })],
      ["/institutions/get_by_id", () => Response.json({ institution: { name: "Chase" } })],
      ["/accounts/get", () => Response.json({ accounts: [jointOnHers, hersOnly] })],
      ["/transactions/sync", () => Response.json({ accounts: [jointOnHers, hersOnly], added: [], modified: [], removed: [], next_cursor: "c-hers", has_more: false })],
    ]);
    const linked = await rpc(env).exchangePublicToken("public-sandbox-hers", {
      id: "ins_chase",
      name: "Chase",
      accounts: [{ mask: "7777", name: "SAPPHIRE" }, { mask: "8888", name: "FREEDOM" }],
    });
    assert.equal(linked.item_id, "item-hers");
    const his = await env.DB.prepare("SELECT status, merged_into FROM accounts WHERE account_id = 'acc-joint-his'").first();
    assert.equal(his.status, "active", "the owner's joint card stays his");
    assert.equal(his.merged_into, null);
    const dinner = await env.DB.prepare("SELECT account_id, removed FROM transactions WHERE transaction_id = 'his-dinner'").first();
    assert.deepEqual({ ...dinner }, { account_id: "acc-joint-his", removed: 0 });
  });

  test("three overlapping syncs: only one calls the bank", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-lock", institution: "Lock Bank", institutionId: "ins_lock" });
    let inSync = 0;
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    globalThis.fetch = plaidRouter([
      ["/transactions/sync", async () => {
        inSync += 1;
        if (inSync === 1) await gate;
        return Response.json({ accounts: [], added: [], modified: [], removed: [], next_cursor: "c", has_more: false });
      }],
      ["/accounts/get", () => Response.json({ accounts: [] })],
      ["/item/get", () => Response.json({ item: { institution_id: "ins_lock" } })],
    ]);
    const pending = Promise.all([syncAll(env, "a"), syncAll(env, "b"), syncAll(env, "c")]);
    const start = Date.now();
    let ready = false;
    while (Date.now() - start < 2000) {
      const runs = await env.DB.prepare("SELECT status FROM sync_runs").all();
      const skipped = runs.results.filter((row) => row.status === "skipped").length;
      if (inSync >= 1 && skipped >= 2) {
        ready = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    release();
    const results = await pending;
    assert.equal(ready, true);
    const flat = results.flatMap((result) => result.results);
    assert.equal(flat.filter((row) => row.skipped).length, 2);
    assert.equal(flat.filter((row) => !row.skipped && !row.error).length, 1);
    assert.equal(inSync, 1);
    const lock = await env.DB.prepare("SELECT sync_lock_until FROM items WHERE item_id = 'item-lock'").first();
    assert.equal(lock.sync_lock_until, null);
    assert.equal(env.KV.store.has("sync_lock:item-lock"), false);
  });

  test("hide keeps syncing and leaves the spending list, delete tombstones the card", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-hide", institution: "Hide Bank", institutionId: "ins_hide" });
    await seedAccount(env, {
      account_id: "acc-hide",
      item_id: "item-hide",
      name: "Venture X",
      type: "credit",
      subtype: "credit card",
      mask: "4242",
      persistent_account_id: "persist-hide",
    });
    await seedAccount(env, {
      account_id: "acc-sibling",
      item_id: "item-hide",
      name: "Checking",
      type: "depository",
      subtype: "checking",
      mask: "8888",
    });
    await seedTxn(env, { transaction_id: "txn-hide", account_id: "acc-hide", date: "2026-11-02", amount: 3, name: "SNACK", category: "Food", category_source: "user" });
    await seedTxn(env, { transaction_id: "txn-sibling", account_id: "acc-sibling", date: "2026-11-02", amount: 4, name: "GAS", category: "Gas", category_source: "user" });
    await env.DB.prepare(
      "INSERT INTO account_balances (account_id, current_balance, available_balance, currency, fetched_at) VALUES ('acc-hide', 8, 8, 'USD', '2026-11-02T00:00:00Z')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO account_balance_history (account_id, date, current_balance, available_balance, currency, fetched_at) VALUES ('acc-hide', '2026-11-02', 8, 8, 'USD', '2026-11-02T00:00:00Z')"
    ).run();

    const hidden = await rpc(env).hideAccount("acc-hide");
    assert.equal(hidden.status, "hidden");
    let listed = await rpc(env).listItems();
    assert.equal(listed[0].accounts.some((account) => account.account_id === "acc-hide"), false);
    assert.equal(listed[0].hidden_accounts[0].account_id, "acc-hide");

    const hiddenAccount = { account_id: "acc-hide", name: "Venture X", type: "credit", subtype: "credit card", mask: "4242", persistent_account_id: "persist-hide", balances: { current: 9, iso_currency_code: "USD" } };
    const sibling = { account_id: "acc-sibling", name: "Checking", type: "depository", subtype: "checking", mask: "8888", balances: { current: 2, iso_currency_code: "USD" } };
    globalThis.fetch = plaidRouter([
      ["/item/get", () => Response.json({ item: { institution_id: "ins_hide" } })],
      ["/accounts/get", () => Response.json({ accounts: [hiddenAccount, sibling] })],
      ["/transactions/sync", () => Response.json({
        accounts: [hiddenAccount, sibling],
        added: [{ transaction_id: "txn-while-hidden", account_id: "acc-hide", amount: 6, date: "2026-11-03", name: "TIP", pending: false }],
        modified: [],
        removed: [],
        next_cursor: "c-hide",
        has_more: false,
      })],
    ]);
    await syncAll(env, "test");
    const stillHidden = await env.DB.prepare("SELECT status FROM accounts WHERE account_id = 'acc-hide'").first();
    assert.equal(stillHidden.status, "hidden");
    const arrived = await env.DB.prepare("SELECT transaction_id FROM transactions WHERE transaction_id = 'txn-while-hidden'").first();
    assert.equal(arrived.transaction_id, "txn-while-hidden");
    const shown = await rpc(env).unhideAccount("acc-hide");
    assert.equal(shown.status, "active");

    await assert.rejects(rpc(env).deleteAccount("acc-hide", {}), /confirm: true/);
    await assert.rejects(rpc(env).deleteAccount("acc-hide"), /confirm: true/);
    const deleted = await rpc(env).deleteAccount("acc-hide", { confirm: true });
    assert.equal(deleted.status, "deleted");
    assert.match(deleted.note, /Reconnect/);
    assert.equal(deleted.deleted_transactions >= 2, true);
    // Left out of the budget but kept in the database (never delete old rows).
    const goneTxn = await env.DB.prepare("SELECT COUNT(*) AS n FROM transactions WHERE account_id = 'acc-hide' AND removed = 0").first();
    assert.equal(goneTxn.n, 0);
    const keptTxn = await env.DB.prepare("SELECT COUNT(*) AS n FROM transactions WHERE account_id = 'acc-hide' AND removed = 1").first();
    assert.equal(keptTxn.n >= 2, true);
    const goneBalance = await env.DB.prepare("SELECT COUNT(*) AS n FROM account_balances WHERE account_id = 'acc-hide'").first();
    assert.equal(goneBalance.n, 0);
    const goneHistory = await env.DB.prepare("SELECT COUNT(*) AS n FROM account_balance_history WHERE account_id = 'acc-hide'").first();
    assert.equal(goneHistory.n, 0);
    const siblingTxn = await env.DB.prepare("SELECT category FROM transactions WHERE transaction_id = 'txn-sibling'").first();
    assert.equal(siblingTxn.category, "Gas");
    const item = await env.DB.prepare("SELECT status FROM items WHERE item_id = 'item-hide'").first();
    assert.equal(item.status, "active");
    const again = await rpc(env).deleteAccount("acc-hide", { confirm: true });
    assert.equal(again.already, true);

    await seedAccount(env, {
      account_id: "acc-plain",
      item_id: "item-hide",
      name: "Old Card",
      type: "credit",
      subtype: "credit card",
      mask: "4242",
    });
    await rpc(env).deleteAccount("acc-plain", { confirm: true });

    const revived = { account_id: "acc-hide-2", name: "Venture X Rewards", type: "credit", subtype: "credit card", mask: "0000", persistent_account_id: "persist-hide", balances: { current: 1, iso_currency_code: "USD" } };
    const sameName = { account_id: "acc-plain-2", name: "Old Card", type: "credit", subtype: "credit card", mask: "4242", balances: { current: 1, iso_currency_code: "USD" } };
    globalThis.fetch = plaidRouter([
      ["/item/get", () => Response.json({ item: { institution_id: "ins_hide" } })],
      ["/accounts/get", () => Response.json({ accounts: [revived, sameName, sibling] })],
      ["/transactions/sync", () => Response.json({
        accounts: [revived, sameName, sibling],
        added: [
          { transaction_id: "txn-revived", account_id: "acc-hide-2", amount: 99, date: "2026-11-04", name: "SHOULD NOT LAND", pending: false },
          { transaction_id: "txn-plain-2", account_id: "acc-plain-2", amount: 98, date: "2026-11-04", name: "ALSO SKIP", pending: false },
        ],
        modified: [],
        removed: [],
        next_cursor: "c-hide-2",
        has_more: false,
      })],
    ]);
    await syncAll(env, "test");
    const revivedRow = await env.DB.prepare("SELECT account_id FROM accounts WHERE account_id = 'acc-hide-2'").first();
    assert.equal(revivedRow, null);
    const plainRow = await env.DB.prepare("SELECT account_id FROM accounts WHERE account_id = 'acc-plain-2'").first();
    assert.equal(plainRow, null);
    const skippedTxn = await env.DB.prepare("SELECT COUNT(*) AS n FROM transactions WHERE transaction_id IN ('txn-revived', 'txn-plain-2')").first();
    assert.equal(skippedTxn.n, 0);
    const siblingStill = await env.DB.prepare("SELECT status FROM accounts WHERE account_id = 'acc-sibling'").first();
    assert.equal(siblingStill.status, "active");
  });

  test("cleanup dry run reports the duplicated card pairs and does not write", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-cap", institution: "Capital One", institutionId: "ins_cap" });
    await seedAccount(env, { account_id: "old-4242", item_id: "item-cap", name: "Venture X", type: "credit", subtype: "credit card", mask: "4242", status: "missing" });
    await seedAccount(env, { account_id: "new-4242", item_id: "item-cap", name: "Venture X", type: "credit", subtype: "credit card", mask: "4242", status: "active" });
    await seedAccount(env, { account_id: "old-4343", item_id: "item-cap", name: "VentureOne", type: "credit", subtype: "credit card", mask: "4343", status: "active", last_seen_at: "2026-11-10T00:00:00.000Z" });
    await seedAccount(env, { account_id: "new-4343", item_id: "item-cap", name: "VentureOne", type: "credit", subtype: "credit card", mask: "4343", status: "active", last_seen_at: "2026-11-23T00:00:00.000Z" });
    await seedTxn(env, { transaction_id: "t-old-1", account_id: "old-4242", date: "2026-11-01", amount: 20, name: "CAFE", category: "Coffee", category_source: "user", note: "latte", flagged: 1 });
    await seedTxn(env, { transaction_id: "t-old-2", account_id: "old-4242", date: "2026-11-03", amount: 5, name: "STORE", category: "Groceries", category_source: "user" });
    await seedTxn(env, { transaction_id: "t-old-3", account_id: "old-4242", date: "2026-08-20", amount: 9, name: "PARIS", category: "Travel", category_source: "user", note: "week" });
    await seedTxn(env, { transaction_id: "t-new-1", account_id: "new-4242", date: "2026-11-02", amount: 20, name: "CAFE", flagged: 1 });
    await seedTxn(env, { transaction_id: "t-new-2", account_id: "new-4242", date: "2026-11-03", amount: 5, name: "STORE", category: "Groceries", category_source: "rule", flagged: 1 });
    await seedTxn(env, { transaction_id: "t-new-keep", account_id: "new-4242", date: "2026-11-04", amount: 7, name: "OTHER", category: "Gifts", category_source: "user", note: "mine" });
    await seedTxn(env, { transaction_id: "u-old-1", account_id: "old-4343", date: "2026-11-05", amount: 12, name: "GAS" });
    await seedTxn(env, { transaction_id: "u-old-2", account_id: "old-4343", date: "2026-08-18", amount: 40, name: "MUSEUM", category: "Fun", category_source: "user" });
    await seedTxn(env, { transaction_id: "u-new-1", account_id: "new-4343", date: "2026-11-05", amount: 12, name: "GAS", flagged: 1 });
    await env.DB.prepare(
      `INSERT INTO rules (field, match_type, pattern, category, created_from_transaction_id, created_at)
       VALUES ('name', 'exact', 'cafe', 'Coffee', 't-old-1', '2026-11-01T00:00:00Z')`
    ).run();
    await env.DB.prepare(
      "INSERT INTO account_balances (account_id, current_balance, available_balance, currency, fetched_at) VALUES ('old-4242', 3, 3, 'USD', '2026-11-01T00:00:00Z')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO account_balance_history (account_id, date, current_balance, available_balance, currency, fetched_at) VALUES ('old-4242', '2026-11-01', 3, 3, 'USD', '2026-11-01T00:00:00Z')"
    ).run();

    const before = await env.DB.prepare("SELECT transaction_id, account_id, category, category_source, removed, note, flagged FROM transactions ORDER BY transaction_id").all();
    const preview = await rpc(env).cleanupDuplicateAccounts({ dryRun: true });
    assert.equal(preview.dry_run, true);
    assert.match(preview.note, /Preview only/);
    const card4242 = preview.pairs.find((pair) => pair.mask === "4242");
    const card4343 = preview.pairs.find((pair) => pair.mask === "4343");
    assert.equal(card4242.old_account_id, "old-4242");
    assert.equal(card4242.new_account_id, "new-4242");
    assert.equal(card4242.paired_by, "status");
    assert.equal(card4242.matched, 2);
    assert.equal(card4242.repointed, 1);
    assert.equal(card4242.user_categories_copied, 2);
    assert.equal(card4242.rows_after, 4);
    assert.equal(card4242.user_categories_after, 4);
    assert.equal(card4343.old_account_id, "old-4343");
    assert.equal(card4343.new_account_id, "new-4343");
    assert.equal(card4343.paired_by, "last_seen");
    assert.equal(card4343.rows_after, 2);
    assert.equal(card4343.user_categories_after, 1);
    assert.equal(preview.rules_repointed, 1);
    assert.equal(preview.balances_deleted, 1);
    const afterPreview = await env.DB.prepare("SELECT transaction_id, account_id, category, category_source, removed, note, flagged FROM transactions ORDER BY transaction_id").all();
    assert.deepEqual(afterPreview.results, before.results);
    const untouched = await env.DB.prepare("SELECT status FROM accounts WHERE account_id = 'old-4242'").first();
    assert.equal(untouched.status, "missing");

    const applied = await rpc(env).cleanupDuplicateAccounts({ dryRun: false });
    assert.equal(applied.dry_run, false);
    const carried = await env.DB.prepare("SELECT category, category_source, note, flagged FROM transactions WHERE transaction_id = 't-new-1'").first();
    assert.equal(carried.category, "Coffee");
    assert.equal(carried.category_source, "user");
    assert.equal(carried.note, "latte");
    assert.equal(carried.flagged, 0);
    const matchedCategory = await env.DB.prepare("SELECT category_source, flagged FROM transactions WHERE transaction_id = 't-new-2'").first();
    assert.equal(matchedCategory.category_source, "user");
    assert.equal(matchedCategory.flagged, 0);
    const kept = await env.DB.prepare("SELECT category, note FROM transactions WHERE transaction_id = 't-new-keep'").first();
    assert.equal(kept.category, "Gifts");
    assert.equal(kept.note, "mine");
    const moved = await env.DB.prepare("SELECT account_id, category, note, removed FROM transactions WHERE transaction_id = 't-old-3'").first();
    assert.equal(moved.account_id, "new-4242");
    assert.equal(moved.category, "Travel");
    assert.equal(moved.note, "week");
    assert.equal(moved.removed, 0);
    const retired = await env.DB.prepare("SELECT removed, replaced_by, category FROM transactions WHERE transaction_id = 't-old-1'").first();
    assert.equal(retired.removed, 1);
    assert.equal(retired.replaced_by, "t-new-1");
    assert.equal(retired.category, "Coffee");
    const museum = await env.DB.prepare("SELECT account_id, category_source FROM transactions WHERE transaction_id = 'u-old-2'").first();
    assert.equal(museum.account_id, "new-4343");
    assert.equal(museum.category_source, "user");
    const oldCard = await env.DB.prepare("SELECT status, merged_into FROM accounts WHERE account_id = 'old-4242'").first();
    assert.equal(oldCard.status, "merged");
    assert.equal(oldCard.merged_into, "new-4242");
    const balance = await env.DB.prepare("SELECT COUNT(*) AS n FROM account_balances WHERE account_id = 'old-4242'").first();
    assert.equal(balance.n, 0);
    const history = await env.DB.prepare("SELECT COUNT(*) AS n FROM account_balance_history WHERE account_id = 'old-4242'").first();
    assert.equal(history.n, 0);
    const rule = await env.DB.prepare("SELECT created_from_transaction_id FROM rules").first();
    assert.equal(rule.created_from_transaction_id, "t-new-1");
    const visible4242 = await env.DB.prepare("SELECT COUNT(*) AS n FROM transactions WHERE account_id = 'new-4242' AND removed = 0").first();
    assert.equal(visible4242.n, 4);
    const second = await rpc(env).cleanupDuplicateAccounts({ dryRun: false });
    assert.equal(second.pairs.length, 0);
  });

  test("equal start dates do not make the busier card the old one", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-cap", institution: "Capital One", institutionId: "ins_cap" });
    // Both cards' history starts on 2026-09-01. The live card has more rows.
    // The old tie-break (more rows = older) would merge the live card into the stale one.
    await seedAccount(env, {
      account_id: "stale-4343",
      item_id: "item-cap",
      name: "VentureOne",
      type: "credit",
      subtype: "credit card",
      mask: "4343",
      status: "active",
      last_seen_at: "2026-11-19T00:00:00.000Z",
    });
    await seedAccount(env, {
      account_id: "live-4343",
      item_id: "item-cap",
      name: "VentureOne",
      type: "credit",
      subtype: "credit card",
      mask: "4343",
      status: "active",
      last_seen_at: "2026-11-23T00:00:00.000Z",
    });
    await seedTxn(env, { transaction_id: "stale-only", account_id: "stale-4343", date: "2026-09-01", amount: 8, name: "OLD CAFE" });
    await seedTxn(env, { transaction_id: "live-1", account_id: "live-4343", date: "2026-09-01", amount: 8, name: "OLD CAFE" });
    await seedTxn(env, { transaction_id: "live-2", account_id: "live-4343", date: "2026-09-02", amount: 4, name: "LUNCH" });
    await seedTxn(env, { transaction_id: "live-3", account_id: "live-4343", date: "2026-10-01", amount: 6, name: "STORE" });

    const preview = await rpc(env).cleanupDuplicateAccounts({ dryRun: true });
    const card = preview.pairs.find((pair) => pair.mask === "4343");
    assert.ok(card);
    assert.equal(card.old_account_id, "stale-4343");
    assert.equal(card.new_account_id, "live-4343");
    assert.equal(card.paired_by, "last_seen");
    assert.equal(preview.skipped.length, 0);

    // Status wins even when the missing card was seen later and has more rows.
    await env.DB.prepare("UPDATE accounts SET status = 'missing', last_seen_at = '2026-11-23T00:00:00.000Z' WHERE account_id = 'stale-4343'").run();
    await env.DB.prepare("UPDATE accounts SET last_seen_at = '2026-11-01T00:00:00.000Z' WHERE account_id = 'live-4343'").run();
    await seedTxn(env, { transaction_id: "stale-extra", account_id: "stale-4343", date: "2026-10-02", amount: 3, name: "EXTRA" });
    const byStatus = await rpc(env).cleanupDuplicateAccounts({ dryRun: true });
    const statusCard = byStatus.pairs.find((pair) => pair.mask === "4343");
    assert.equal(statusCard.old_account_id, "stale-4343");
    assert.equal(statusCard.new_account_id, "live-4343");
    assert.equal(statusCard.paired_by, "status");
  });

  test("cleanup refuses instead of guessing when the two cards look the same age", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-cap", institution: "Capital One", institutionId: "ins_cap" });
    await seedAccount(env, {
      account_id: "a-4343",
      item_id: "item-cap",
      name: "VentureOne",
      type: "credit",
      subtype: "credit card",
      mask: "4343",
      status: "active",
      last_seen_at: "2026-11-20T00:00:00.000Z",
    });
    await seedAccount(env, {
      account_id: "b-4343",
      item_id: "item-cap",
      name: "VentureOne",
      type: "credit",
      subtype: "credit card",
      mask: "4343",
      status: "active",
      last_seen_at: "2026-11-20T00:00:00.000Z",
    });
    await seedTxn(env, { transaction_id: "a-1", account_id: "a-4343", date: "2026-09-01", amount: 8, name: "CAFE" });
    await seedTxn(env, { transaction_id: "b-1", account_id: "b-4343", date: "2026-09-01", amount: 8, name: "CAFE" });
    await seedTxn(env, { transaction_id: "b-2", account_id: "b-4343", date: "2026-09-01", amount: 4, name: "LUNCH" });
    await seedTxn(env, { transaction_id: "b-3", account_id: "b-4343", date: "2026-09-01", amount: 5, name: "STORE" });

    const preview = await rpc(env).cleanupDuplicateAccounts({ dryRun: false });
    assert.equal(preview.pairs.length, 0);
    assert.equal(preview.skipped.length, 1);
    assert.match(preview.skipped[0].reason, /Could not tell which card is the old one/);
    const rows = await env.DB.prepare("SELECT account_id, status, merged_into FROM accounts WHERE item_id <> 'manual' ORDER BY account_id").all();
    assert.deepEqual(rows.results, [
      { account_id: "a-4343", status: "active", merged_into: null },
      { account_id: "b-4343", status: "active", merged_into: null },
    ]);
    // The Trip Mode accounts from migrations 0015 and 0018 are never touched by cleanup.
    const wallets = await env.DB.prepare("SELECT account_id, status, merged_into FROM accounts WHERE item_id = 'manual' ORDER BY account_id").all();
    assert.deepEqual(wallets.results, [
      { account_id: "manual:free-cash", status: "closed", merged_into: null },
      { account_id: "manual:trip-card", status: "closed", merged_into: null },
      { account_id: "manual:trip-cash", status: "closed", merged_into: null },
    ]);
  });

  test("an older balance or an older charge is the predecessor when last seen matches", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-cap", institution: "Capital One", institutionId: "ins_cap" });
    const seen = "2026-11-20T00:00:00.000Z";
    await seedAccount(env, { account_id: "old-4242", item_id: "item-cap", name: "Venture X", type: "credit", subtype: "credit card", mask: "4242", last_seen_at: seen });
    await seedAccount(env, { account_id: "new-4242", item_id: "item-cap", name: "Venture X", type: "credit", subtype: "credit card", mask: "4242", last_seen_at: seen });
    await seedTxn(env, { transaction_id: "vx-old", account_id: "old-4242", date: "2026-09-01", amount: 10, name: "CAFE" });
    await seedTxn(env, { transaction_id: "vx-new-1", account_id: "new-4242", date: "2026-09-01", amount: 10, name: "CAFE" });
    await seedTxn(env, { transaction_id: "vx-new-2", account_id: "new-4242", date: "2026-09-01", amount: 11, name: "LUNCH" });
    await seedTxn(env, { transaction_id: "vx-new-3", account_id: "new-4242", date: "2026-09-01", amount: 12, name: "STORE" });
    await env.DB.prepare(
      "INSERT INTO account_balances (account_id, current_balance, currency, fetched_at) VALUES ('old-4242', 1, 'USD', '2026-11-19T00:00:00.000Z')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO account_balances (account_id, current_balance, currency, fetched_at) VALUES ('new-4242', 2, 'USD', '2026-11-23T00:00:00.000Z')"
    ).run();
    await seedAccount(env, { account_id: "old-4343", item_id: "item-cap", name: "VentureOne", type: "credit", subtype: "credit card", mask: "4343", last_seen_at: seen });
    await seedAccount(env, { account_id: "new-4343", item_id: "item-cap", name: "VentureOne", type: "credit", subtype: "credit card", mask: "4343", last_seen_at: seen });
    await seedTxn(env, { transaction_id: "vo-old", account_id: "old-4343", date: "2026-09-01", amount: 3, name: "GAS" });
    await seedTxn(env, { transaction_id: "vo-new-1", account_id: "new-4343", date: "2026-09-01", amount: 3, name: "GAS" });
    await seedTxn(env, { transaction_id: "vo-new-2", account_id: "new-4343", date: "2026-10-01", amount: 4, name: "TOLL" });
    await seedTxn(env, { transaction_id: "vo-new-3", account_id: "new-4343", date: "2026-10-02", amount: 5, name: "PARK" });

    const preview = await rpc(env).cleanupDuplicateAccounts({ dryRun: true });
    const card4242 = preview.pairs.find((pair) => pair.mask === "4242");
    const card4343 = preview.pairs.find((pair) => pair.mask === "4343");
    assert.equal(card4242.old_account_id, "old-4242");
    assert.equal(card4242.new_account_id, "new-4242");
    assert.equal(card4242.paired_by, "balance");
    assert.equal(card4343.old_account_id, "old-4343");
    assert.equal(card4343.new_account_id, "new-4343");
    assert.equal(card4343.paired_by, "transaction");
  });

  test("reconnect does not merge the busier card when both start on the same day", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-cap", institution: "Capital One", institutionId: "ins_cap" });
    // Insert the busier, newer card first. A loop-order or row-count tie would treat it as the old card.
    await seedAccount(env, {
      account_id: "live-4343",
      item_id: "item-cap",
      name: "VentureOne",
      type: "credit",
      subtype: "credit card",
      mask: "4343",
      status: "active",
      last_seen_at: "2026-11-23T00:00:00.000Z",
    });
    await seedAccount(env, {
      account_id: "stale-4343",
      item_id: "item-cap",
      name: "VentureOne",
      type: "credit",
      subtype: "credit card",
      mask: "4343",
      status: "active",
      last_seen_at: "2026-11-19T00:00:00.000Z",
    });
    await seedTxn(env, { transaction_id: "live-1", account_id: "live-4343", date: "2026-09-01", amount: 8, name: "CAFE", category: "Coffee", category_source: "user" });
    await seedTxn(env, { transaction_id: "live-2", account_id: "live-4343", date: "2026-10-01", amount: 9, name: "LUNCH" });
    await seedTxn(env, { transaction_id: "live-3", account_id: "live-4343", date: "2026-10-02", amount: 3, name: "STORE" });
    await seedTxn(env, { transaction_id: "stale-1", account_id: "stale-4343", date: "2026-09-01", amount: 8, name: "CAFE" });
    const fresh = {
      account_id: "fresh-4343",
      name: "VentureOne",
      type: "credit",
      subtype: "credit card",
      mask: "4343",
      balances: { current: 12, iso_currency_code: "USD" },
    };
    globalThis.fetch = plaidRouter([
      ["/item/get", () => Response.json({ item: { institution_id: "ins_cap" } })],
      ["/institutions/get_by_id", () => Response.json({ institution: { name: "Capital One" } })],
      ["/accounts/get", () => Response.json({ accounts: [fresh] })],
      ["/transactions/sync", () => Response.json({
        accounts: [fresh],
        added: [{ transaction_id: "fresh-1", account_id: "fresh-4343", amount: 8, date: "2026-09-01", name: "CAFE", pending: false }],
        modified: [],
        removed: [],
        next_cursor: "c-fresh",
        has_more: false,
      })],
    ]);
    const synced = await syncAll(env, "test");
    assert.equal(synced.results[0].ambiguous.length, 0);
    const stale = await env.DB.prepare("SELECT status, merged_into FROM accounts WHERE account_id = 'stale-4343'").first();
    assert.equal(stale.status, "merged");
    assert.equal(stale.merged_into, "fresh-4343");
    const live = await env.DB.prepare("SELECT status, merged_into FROM accounts WHERE account_id = 'live-4343'").first();
    assert.equal(live.status, "missing");
    assert.equal(live.merged_into, null);
    const created = await env.DB.prepare("SELECT status, merged_into FROM accounts WHERE account_id = 'fresh-4343'").first();
    assert.equal(created.status, "active");
    assert.equal(created.merged_into, null);
  });

  test("a card Plaid still returns is not merged into the copy it left out", async () => {
    const env = makeEnv();
    await seedItem(env, { itemId: "item-cap", institution: "Capital One", institutionId: "ins_cap" });
    await seedAccount(env, {
      account_id: "live-4343",
      item_id: "item-cap",
      name: "VentureOne",
      type: "credit",
      subtype: "credit card",
      mask: "4343",
      status: "active",
      last_seen_at: "2026-11-23T00:00:00.000Z",
    });
    await seedAccount(env, {
      account_id: "stale-4343",
      item_id: "item-cap",
      name: "VentureOne",
      type: "credit",
      subtype: "credit card",
      mask: "4343",
      status: "active",
      last_seen_at: "2026-11-19T00:00:00.000Z",
    });
    await seedTxn(env, { transaction_id: "live-1", account_id: "live-4343", date: "2026-09-01", amount: 8, name: "CAFE" });
    await seedTxn(env, { transaction_id: "live-2", account_id: "live-4343", date: "2026-10-01", amount: 9, name: "LUNCH" });
    await seedTxn(env, { transaction_id: "live-3", account_id: "live-4343", date: "2026-10-02", amount: 3, name: "STORE" });
    await seedTxn(env, { transaction_id: "stale-1", account_id: "stale-4343", date: "2026-09-01", amount: 8, name: "CAFE" });
    const live = {
      account_id: "live-4343",
      name: "VentureOne",
      type: "credit",
      subtype: "credit card",
      mask: "4343",
      balances: { current: 12, iso_currency_code: "USD" },
    };
    globalThis.fetch = plaidRouter([
      ["/item/get", () => Response.json({ item: { institution_id: "ins_cap" } })],
      ["/accounts/get", () => Response.json({ accounts: [live] })],
      ["/transactions/sync", () => Response.json({
        accounts: [live],
        added: [],
        modified: [],
        removed: [],
        next_cursor: "c-live",
        has_more: false,
      })],
    ]);
    await syncAll(env, "test");
    const kept = await env.DB.prepare("SELECT status, merged_into FROM accounts WHERE account_id = 'live-4343'").first();
    assert.equal(kept.status, "active");
    assert.equal(kept.merged_into, null);
    const stale = await env.DB.prepare("SELECT status, merged_into FROM accounts WHERE account_id = 'stale-4343'").first();
    assert.equal(stale.status, "missing");
    assert.equal(stale.merged_into, null);
    const stillThere = await env.DB.prepare("SELECT COUNT(*) AS n FROM transactions WHERE account_id = 'live-4343' AND removed = 0").first();
    assert.equal(stillThere.n, 3);
  });
});
