import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { storeSyncUpdate } from "../src/index.js";
import { matchTrips } from "../src/trip_match.js";
import { openTestDb } from "./d1-shim.js";

// Trip links follow a charge from pending to posted, and the nightly matcher links typed trip
// card charges and ATM cash rows to the bank. Invented rows only.
const TOKEN = "access-sandbox-TEST-TOKEN";
const NOW = "2026-12-12T00:00:00Z";

function makeEnv() {
  const store = new Map();
  return {
    PLAID_CLIENT_ID: "client-test", PLAID_SECRET: "sandbox-secret-test", PLAID_SECRET_PROD: "prod-secret-test",
    TELEGRAM_BOT_TOKEN: "bot-token-test", TELEGRAM_CHAT_ID: "424242", SETUP_TOKEN: "setup-token-test",
    AI: { async run() { return { response: "{}" }; } },
    KV: { async get(k) { return store.has(k) ? store.get(k) : null; }, async put(k, v) { store.set(k, v); }, async delete(k) { store.delete(k); }, async list() { return { keys: [] }; } },
    DB: openTestDb(),
  };
}
function txn(id, extra = {}) {
  return {
    transaction_id: id, account_id: "acc-chk", amount: 50, iso_currency_code: "USD", date: "2026-12-13", authorized_date: "2026-12-12",
    name: "PUNTO CL 9 NO 12", merchant_name: null, pending: false, pending_transaction_id: null,
    personal_finance_category: { primary: "GENERAL_SERVICES", detailed: "GENERAL_SERVICES_OTHER_GENERAL_SERVICES" }, ...extra,
  };
}
const ACCOUNTS = [
  { account_id: "acc-chk", name: "Demo Checking", official_name: "Demo Checking", type: "depository", subtype: "checking", mask: "0001", balances: { current: 1, available: 1 } },
  { account_id: "acc-card", name: "Demo Card", official_name: "Demo Card", type: "credit", subtype: "credit card", mask: "0002", balances: { current: 1, available: 1 } },
];
async function setup() {
  const env = makeEnv();
  await env.DB.prepare("INSERT INTO items (item_id, institution, access_token, cursor, status, created_at) VALUES ('item-test', 'Test Bank', ?, '', 'active', ?)").bind(TOKEN, NOW).run();
  return env;
}
const sync = (env, added, removed = [], cursor = "c1", from = "") => storeSyncUpdate(env, { item_id: "item-test" }, { accounts: ACCOUNTS, added, modified: [], removed, next_cursor: cursor, from_cursor: from });
const one = (env, sql, ...a) => env.DB.prepare(sql).bind(...a).first();

describe("trip matching", () => {
  test("a posted charge keeps its trip subcategory, days and title", async () => {
    const env = await setup();
    await sync(env, [txn("pend-1", { pending: true, account_id: "acc-card", amount: 30, name: "CAFE" })]);
    await env.DB.prepare("UPDATE transactions SET category = 'Colombia Trip', category_source = 'user', trip_cat = 'Food', trip_days = 2, trip_title = 'Lunch' WHERE transaction_id = 'pend-1'").run();
    await sync(env, [txn("post-1", { account_id: "acc-card", amount: 30, name: "CAFE", pending_transaction_id: "pend-1" })], [{ transaction_id: "pend-1" }], "c2", "c1");
    const posted = await one(env, "SELECT category, category_source, trip_cat, trip_days, trip_title FROM transactions WHERE transaction_id = 'post-1'");
    assert.deepEqual({ ...posted }, { category: "Colombia Trip", category_source: "user", trip_cat: "Food", trip_days: 2, trip_title: "Lunch" });
  });

  test("an ATM cash row links to the pending withdrawal, follows it when it posts, and takes the posted dollars", async () => {
    const env = await setup();
    await env.DB.prepare("INSERT INTO trip_cash_funding (id, trip, source, date, cop, usd_cents, bank_id, test, created_at) VALUES ('f-1', 'Colombia Trip', 'atm', '2026-12-12', 180000, 5800, NULL, 0, ?)").bind(NOW).run();
    await sync(env, [txn("pend-w", { pending: true, amount: 58.1 })]);
    const run1 = await matchTrips(env);
    assert.equal(run1.atm_links, 1);
    let f = await one(env, "SELECT bank_id, usd_cents FROM trip_cash_funding WHERE id = 'f-1'");
    assert.deepEqual({ ...f }, { bank_id: "pend-w", usd_cents: 5810 });
    assert.equal((await one(env, "SELECT category FROM transactions WHERE transaction_id = 'pend-w'")).category, "Transfer");

    await sync(env, [txn("post-w", { amount: 58.43, pending_transaction_id: "pend-w" })], [{ transaction_id: "pend-w" }], "c2", "c1");
    f = await one(env, "SELECT bank_id FROM trip_cash_funding WHERE id = 'f-1'");
    assert.equal(f.bank_id, "post-w");
    assert.equal((await one(env, "SELECT category FROM transactions WHERE transaction_id = 'post-w'")).category, "Transfer");
    assert.ok(await one(env, "SELECT transaction_id FROM trip_atm_links WHERE transaction_id = 'post-w'"));
    await matchTrips(env);
    assert.equal((await one(env, "SELECT usd_cents FROM trip_cash_funding WHERE id = 'f-1'")).usd_cents, 5843);
  });

  test("cash spends are priced at the trip's cash rate again when a linked withdrawal's dollars change", async () => {
    const env = await setup();
    const ins = (id, acct, amount, cop, extra) => env.DB.prepare(`INSERT INTO transactions (transaction_id, account_id, date, amount, name, merchant_name, pending, category, category_source, flagged, note,
      created_at, updated_at, removed, source, orig_amount, orig_currency, fx_rate, trip_cat, trip_days, trip_test)
      VALUES (?, ?, '2026-12-12', ?, 'Cash thing', 'Cash thing', 0, ?, 'user', 0, '', ?, ?, 0, 'manual', ?, 'COP', 3500, 'Food', 1, 0)`)
      .bind(id, acct, amount, extra || "Colombia Trip", NOW, NOW, cop).run();
    await ins("trip:s-1", "manual:free-cash", 28.57, 100000);
    await ins("trip:s-1:in", "manual:free-cash", -28.57, -100000, "Transfer");
    await env.DB.prepare("INSERT INTO trip_cash_funding (id, trip, source, date, cop, usd_cents, bank_id, test, created_at) VALUES ('f-a', 'Colombia Trip', 'exchange', '2026-12-10', 200000, 5000, NULL, 0, ?), ('f-b', 'Colombia Trip', 'atm', '2026-12-12', 200000, 5000, NULL, 0, ?), ('f-c', 'Colombia Trip', 'other', '2026-12-12', 100000, 0, NULL, 0, ?)").bind(NOW, NOW, NOW).run();
    await sync(env, [txn("pend-w", { pending: true, amount: 50 })]);
    const run = await matchTrips(env);
    assert.equal(run.atm_links, 1);
    // 500,000 pesos for 50 + 50 dollars (100,000 of them free): 5,000 pesos per dollar, so 100,000 pesos is $20.
    let s1 = await one(env, "SELECT amount, fx_rate FROM transactions WHERE transaction_id = 'trip:s-1'");
    let s1in = await one(env, "SELECT amount, fx_rate FROM transactions WHERE transaction_id = 'trip:s-1:in'");
    assert.deepEqual({ ...s1 }, { amount: 20, fx_rate: 5000 });
    assert.deepEqual({ ...s1in }, { amount: -20, fx_rate: 5000 });
    // The withdrawal posts for more: the rate and the cash rows follow, with no manual step.
    await sync(env, [txn("post-w", { amount: 150, pending_transaction_id: "pend-w" })], [{ transaction_id: "pend-w" }], "c2", "c1");
    await matchTrips(env);
    s1 = await one(env, "SELECT amount, fx_rate FROM transactions WHERE transaction_id = 'trip:s-1'");
    s1in = await one(env, "SELECT amount, fx_rate FROM transactions WHERE transaction_id = 'trip:s-1:in'");
    assert.equal(s1.amount, 40);
    assert.equal(s1.fx_rate, 2500);
    assert.equal(s1in.amount, -40);
    const again = await matchTrips(env);
    assert.equal(again.pool.rows, 0);
  });

  test("a typed card charge is matched to the bank row once, and the match follows pending to posted", async () => {
    const env = await setup();
    await env.DB.prepare(`INSERT INTO transactions (transaction_id, account_id, date, amount, name, merchant_name, pending, category, category_source, flagged, note,
      created_at, updated_at, removed, source, orig_amount, orig_currency, fx_rate, trip_cat, trip_days, trip_card, trip_test)
      VALUES ('trip:m-1', 'manual:trip-card', '2026-12-12', 40, 'Coffee tour', 'Coffee tour', 0, 'Colombia Trip', 'user', 0, '', ?, ?, 0, 'manual', 140000, 'COP', 3500, 'Activities', 1, 'acc-card', 0)`).bind(NOW, NOW).run();
    await sync(env, [txn("pend-c", { pending: true, account_id: "acc-card", amount: 39.5, name: "COFFEE TOURS SALENTO" })]);
    const run = await matchTrips(env);
    assert.equal(run.card_links, 1);
    assert.equal((await one(env, "SELECT bank_id FROM trip_card_matches WHERE manual_id = 'trip:m-1'")).bank_id, "pend-c");
    const again = await matchTrips(env);
    assert.equal(again.card_links, 0);
    await sync(env, [txn("post-c", { account_id: "acc-card", amount: 39.5, name: "COFFEE TOURS SALENTO", pending_transaction_id: "pend-c" })], [{ transaction_id: "pend-c" }], "c2", "c1");
    assert.equal((await one(env, "SELECT bank_id FROM trip_card_matches WHERE manual_id = 'trip:m-1'")).bank_id, "post-c");
    assert.equal((await one(env, "SELECT replaced_by FROM transactions WHERE transaction_id = 'trip:m-1'")).replaced_by, "post-c");
    const posted = await one(env, "SELECT category, trip_cat, trip_title FROM transactions WHERE transaction_id = 'post-c'");
    assert.deepEqual({ ...posted }, { category: "Colombia Trip", trip_cat: "Activities", trip_title: "Coffee tour" });
  });
});
