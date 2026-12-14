import { describe, test } from "node:test";
import assert from "node:assert/strict";
import worker, { AI_SUGGESTIONS_ENABLED, BudgetBotRPC, HISTORY_DAYS, storeSyncUpdate, suggestCategory } from "../src/index.js";
import { openTestDb } from "./d1-shim.js";

const BASE = "https://budget-bot.example.workers.dev";
const TOKEN = "access-sandbox-TEST-TOKEN";
const PROD = "prod-secret-test";

function mockKV(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function makeEnv(over = {}) {
  return {
    PLAID_CLIENT_ID: "client-test",
    PLAID_SECRET: "sandbox-secret-test",
    PLAID_SECRET_PROD: PROD,
    AI: {
      async run() {
        throw new Error("the model must stay off");
      },
    },
    KV: mockKV(),
    DB: openTestDb(),
    ...over,
  };
}

function mockCtx() {
  const jobs = [];
  return {
    waitUntil(p) {
      jobs.push(Promise.resolve(p));
    },
    flush() {
      return Promise.all(jobs);
    },
  };
}

function rpc(env) {
  return new BudgetBotRPC(mockCtx(), env);
}

function txn(id, extra = {}) {
  return {
    transaction_id: id,
    account_id: extra.account_id || "acc-cafe",
    amount: 12.5,
    iso_currency_code: "USD",
    date: "2026-11-02",
    name: extra.name || "CORNER CAFE",
    merchant_name: extra.merchant_name == null ? "Corner Cafe" : extra.merchant_name,
    pending: false,
    personal_finance_category: { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_COFFEE" },
    ...extra,
  };
}

function account(extra = {}) {
  return {
    account_id: "acc-cafe",
    name: "Venture",
    official_name: "Venture X",
    type: "credit",
    subtype: "credit card",
    mask: "4242",
    balances: { current: 99999, available: 1 },
    ...extra,
  };
}

async function seedItem(env, itemId = "item-test") {
  await env.DB.prepare(
    "INSERT INTO items (item_id, institution, access_token, cursor, status, created_at) VALUES (?, 'Test Bank', ?, '', 'active', '2026-11-01T00:00:00.000Z')"
  ).bind(itemId, TOKEN).run();
}

async function apply(env, update, itemId = "item-test") {
  return storeSyncUpdate(env, { item_id: itemId, institution: "Test Bank" }, {
    accounts: update.accounts || [account()],
    added: update.added || [],
    modified: update.modified || [],
    removed: update.removed || [],
    next_cursor: update.next_cursor || "cursor-1",
    from_cursor: update.from_cursor || "",
  });
}

// Balances are shown on purpose (the owner asked for a Net Worth page, 2026-11-19),
// so "99999" is no longer treated as a secret. Tokens and keys still are.
function assertNoSecrets(value) {
  const text = JSON.stringify(value);
  for (const secret of [TOKEN, PROD, "sandbox-secret-test", "access_token"]) {
    assert.equal(text.includes(secret), false, secret);
  }
}

describe("rules and rpc", { concurrency: false }, () => {
  test("rules label pending and posted transactions and leave the owner's category alone", async () => {
    const env = makeEnv();
    await seedItem(env);
    // The bot seeds no categories (the website owns them). Only migration 0010's "Income" exists.
    const categories = await env.DB.prepare("SELECT COUNT(*) AS n FROM categories WHERE name <> 'Income'").first();
    assert.equal(categories.n, 0);
    await env.DB.prepare(
      "INSERT INTO budgets (month, category, assigned) VALUES ('2026-11', 'Coffee', 40)"
    ).run();
    await assert.rejects(
      env.DB.prepare("INSERT INTO budgets (month, category, assigned) VALUES ('2026-11', 'Coffee', 5)").run()
    );

    await env.DB.prepare(
      `INSERT INTO rules (field, match_type, pattern, category, priority, amount_min, amount_max, account_mask, created_at)
       VALUES ('merchant_name', 'contains', 'market', 'Groceries', 1, NULL, NULL, NULL, '2026-11-01T00:00:00.000Z')`
    ).run();
    await env.DB.prepare(
      `INSERT INTO rules (match_type, pattern, category, priority, amount_min, amount_max, account_mask, created_from_transaction_id, created_at)
       VALUES ('equals', 'corner cafe', 'Coffee', 10, 10, 20, '4242', 'txn-later', '2026-11-01T00:00:00.000Z')`
    ).run();
    await env.DB.prepare(
      `INSERT INTO rules (field, match_type, pattern, category, priority, account_mask, created_at)
       VALUES ('merchant_name', 'contains', 'cafe', 'Dining Out', 0, '4242', '2026-11-01T00:00:00.000Z')`
    ).run();
    await env.DB.prepare(
      `INSERT INTO rules (field, match_type, pattern, category, priority, amount_max, created_at)
       VALUES ('name', 'contains', 'cafe', 'Tiny Coffee', 50, 5, '2026-11-01T00:00:00.000Z')`
    ).run();

    await apply(env, {
      accounts: [account(), account({ account_id: "acc-other", name: "Checking", type: "depository", mask: "9999" })],
      added: [
        txn("txn-cafe"),
        txn("txn-other-card", { account_id: "acc-other", merchant_name: "Corner Cafe" }),
        txn("txn-big", { amount: 40, merchant_name: "Corner Cafe Downtown", name: "CORNER CAFE DOWNTOWN" }),
        txn("txn-pending", { transaction_id: "txn-pending", pending: true, merchant_name: "Corner Cafe" }),
        txn("txn-plain", { merchant_name: "Unknown Shop", name: "UNKNOWN SHOP" }),
      ],
    });

    const cafe = await env.DB.prepare("SELECT category, category_source, flagged FROM transactions WHERE transaction_id = 'txn-cafe'").first();
    assert.equal(cafe.category, "Coffee");
    assert.equal(cafe.category_source, "rule");
    assert.equal(cafe.flagged, 0);

    const other = await env.DB.prepare("SELECT category, category_source, flagged FROM transactions WHERE transaction_id = 'txn-other-card'").first();
    assert.equal(other.category, null);
    assert.equal(other.category_source, null);
    assert.equal(other.flagged, 1);

    const big = await env.DB.prepare("SELECT category, category_source, flagged FROM transactions WHERE transaction_id = 'txn-big'").first();
    assert.equal(big.category, "Dining Out");
    assert.equal(big.category_source, "rule");
    assert.equal(big.flagged, 0);

    const pending = await env.DB.prepare("SELECT category, category_source, flagged FROM transactions WHERE transaction_id = 'txn-pending'").first();
    assert.equal(pending.category, "Coffee");
    assert.equal(pending.category_source, "rule");
    assert.equal(pending.flagged, 0);

    const plain = await env.DB.prepare("SELECT category, category_source, flagged, note FROM transactions WHERE transaction_id = 'txn-plain'").first();
    assert.equal(plain.category, null);
    assert.equal(plain.category_source, null);
    assert.equal(plain.flagged, 1);
    assert.equal(plain.note, null);

    await env.DB.prepare(
      "UPDATE transactions SET category = 'Gifts', category_source = 'user', note = 'birthday', flagged = 0 WHERE transaction_id = 'txn-cafe'"
    ).run();
    await apply(env, {
      added: [],
      modified: [
        txn("txn-cafe", { amount: 18, name: "CORNER CAFE 2" }),
        txn("txn-pending", { pending: true, amount: 40, merchant_name: "Corner Cafe Downtown" }),
      ],
      next_cursor: "cursor-2",
      from_cursor: "cursor-1",
    });
    const kept = await env.DB.prepare("SELECT category, category_source, note, amount FROM transactions WHERE transaction_id = 'txn-cafe'").first();
    assert.equal(kept.category, "Gifts");
    assert.equal(kept.category_source, "user");
    assert.equal(kept.note, "birthday");
    assert.equal(kept.amount, 18);
    const updatedPending = await env.DB.prepare(
      "SELECT category, category_source, pending FROM transactions WHERE transaction_id = 'txn-pending'"
    ).first();
    assert.deepEqual(updatedPending, { category: "Dining Out", category_source: "rule", pending: 1 });
    assert.equal(AI_SUGGESTIONS_ENABLED, false);
    assert.equal(await suggestCategory(env, { merchant_name: "Corner Cafe" }), null);
  });

  test("rpc methods talk to production plaid and never return a bank login", async () => {
    const env = makeEnv();
    const calls = [];
    globalThis.fetch = async (url, init) => {
      const body = init && init.body ? JSON.parse(init.body) : {};
      calls.push({ url: String(url), body });
      const path = String(url);
      if (path.endsWith("/item/webhook/update")) {
        const saved = JSON.parse(await env.KV.get("items"));
        assert.equal(saved["item-new"].access_token, TOKEN);
      }
      if (path.endsWith("/link/token/create")) return Response.json({ link_token: "link-test-token" });
      if (path.endsWith("/item/public_token/exchange")) return Response.json({ access_token: TOKEN, item_id: "item-new" });
      if (path.endsWith("/item/webhook/update")) return Response.json({ item: { webhook: body.webhook } });
      if (path.endsWith("/item/get")) return Response.json({ item: { institution_id: "ins_test" } });
      if (path.endsWith("/institutions/get_by_id")) return Response.json({ institution: { name: "Test Credit Union" } });
      if (path.endsWith("/accounts/get") || path.endsWith("/transactions/sync")) {
        return Response.json({
          accounts: [account({ account_id: "acc-new" })],
          added: [txn("txn-new", { account_id: "acc-new" })],
          modified: [],
          removed: [],
          next_cursor: "cursor-new",
          has_more: false,
        });
      }
      if (path.endsWith("/item/remove")) return Response.json({ removed: true });
      return Response.json({ error_code: "UNEXPECTED", error_message: TOKEN }, { status: 500 });
    };

    const link = await rpc(env).createLinkToken();
    assert.deepEqual(link, { link_token: "link-test-token" });
    const linkCall = calls.find((call) => call.url.endsWith("/link/token/create"));
    assert.equal(linkCall.body.webhook, BASE + "/plaid");
    assert.equal(HISTORY_DAYS, 730);
    assert.equal(linkCall.body.transactions.days_requested, 730);
    assert.equal(linkCall.body.secret, PROD);
    assert.equal(linkCall.url.includes("production.plaid.com"), true);
    assertNoSecrets(link);

    const exchanged = await rpc(env).exchangePublicToken("public-sandbox-test", { id: "ins_hint", name: "Hint Bank" });
    assert.deepEqual(exchanged, { item_id: "item-new", institution: "Test Credit Union" });
    assertNoSecrets(exchanged);
    const saved = await env.DB.prepare("SELECT institution, status, cursor FROM items WHERE item_id = 'item-new'").first();
    assert.equal(saved.institution, "Test Credit Union");
    assert.equal(saved.status, "active");
    assert.equal(saved.cursor, "cursor-new");
    const hidden = await env.DB.prepare("SELECT access_token FROM items WHERE item_id = 'item-new'").first();
    assert.equal(hidden.access_token, TOKEN);
    const acct = await env.DB.prepare("SELECT * FROM accounts WHERE account_id = 'acc-new'").first();
    assert.equal(acct.mask, "4242");
    assert.equal(JSON.stringify(acct).includes("99999"), false);

    const listed = await rpc(env).listItems();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].item_id, "item-new");
    assert.equal(listed[0].institution, "Test Credit Union");
    assert.equal(listed[0].status, "active");
    assert.equal(typeof listed[0].last_synced_at, "string");
    assert.equal(listed[0].accounts.length, 1);
    assert.equal(listed[0].accounts[0].name, "Venture");
    assert.equal(listed[0].accounts[0].mask, "4242");
    assert.equal(listed[0].accounts[0].type, "credit");
    assert.equal(listed[0].accounts[0].current_balance, 99999);
    assert.equal(listed[0].last_error, null);
    const history = await env.DB.prepare("SELECT account_id, current_balance FROM account_balance_history").all();
    assert.equal(history.results.length, 1);
    assert.equal(history.results[0].current_balance, 99999);
    assertNoSecrets(listed);

    const again = await rpc(env).syncNow();
    assert.equal(again.added, 1);
    assert.equal(again.modified, 0);
    assert.equal(again.removed, 0);
    assert.equal(again.items.length, 1);
    assert.equal(again.items[0].item_id, "item-new");
    assertNoSecrets(again);

    const removed = await rpc(env).removeItem("item-new");
    assert.deepEqual(removed, { item_id: "item-new", status: "removed" });
    assert.equal(calls.some((call) => call.url.endsWith("/item/remove")), true);
    const removeBody = calls.find((call) => call.url.endsWith("/item/remove")).body;
    assert.equal(removeBody.access_token, TOKEN);
    assert.equal(removeBody.secret, PROD);
    const after = await env.DB.prepare("SELECT status, access_token FROM items WHERE item_id = 'item-new'").first();
    assert.equal(after.status, "removed");
    assert.equal(after.access_token, TOKEN);
    const kv = JSON.parse(await env.KV.get("items"));
    assert.equal(kv["item-new"].access_token, TOKEN);
    const shown = await rpc(env).listItems();
    assert.equal(shown[0].status, "removed");
    assertNoSecrets(shown);
    calls.length = 0;
    const quiet = await rpc(env).syncNow();
    assert.deepEqual(quiet, { added: 0, modified: 0, removed: 0, items: [] });
    assert.equal(calls.some((call) => call.url.includes("/transactions/sync")), false);
  });

  test("rpc failures name the plaid error and keep a login that was already saved", async () => {
    const env = makeEnv();
    let removeCode = "ITEM_LOGIN_REQUIRED";
    globalThis.fetch = async (url) => {
      const path = String(url);
      if (path.endsWith("/item/public_token/exchange")) return Response.json({ access_token: TOKEN, item_id: "item-bad" });
      if (path.endsWith("/item/webhook/update")) return Response.json({ error_code: "WEBHOOK_UPDATE_FAILED", error_message: "no " + TOKEN });
      if (path.endsWith("/item/get")) return Response.json({ item: { institution_id: "ins_test" } });
      if (path.endsWith("/institutions/get_by_id")) return Response.json({ institution: { name: "Test Credit Union" } });
      if (path.endsWith("/accounts/get")) return Response.json({ accounts: [] });
      if (path.endsWith("/transactions/sync")) {
        return Response.json({ error_code: "ITEM_LOGIN_REQUIRED", error_message: "login access_token=" + TOKEN });
      }
      if (path.endsWith("/item/remove")) {
        return Response.json({ error_code: removeCode, error_message: "remove access_token=" + TOKEN });
      }
      return Response.json({ error_code: "UNEXPECTED" }, { status: 500 });
    };
    await assert.rejects(rpc(env).exchangePublicToken("public-sandbox-test", { name: "Hint" }), (err) => {
      assert.match(err.message, /item-bad/);
      assert.match(err.message, /WEBHOOK_UPDATE_FAILED/);
      assert.match(err.message, /ITEM_LOGIN_REQUIRED/);
      assert.equal(err.message.includes(TOKEN), false);
      return true;
    });
    const saved = await env.DB.prepare("SELECT access_token, status, last_error_code FROM items WHERE item_id = 'item-bad'").first();
    assert.equal(saved.access_token, TOKEN);
    // The first sync said the bank needs a new sign-in, so the login is marked for Reconnect.
    assert.equal(saved.status, "login_required");
    assert.equal(saved.last_error_code, "ITEM_LOGIN_REQUIRED");

    await assert.rejects(rpc(env).removeItem("item-bad"), (err) => {
      assert.match(err.message, /ITEM_LOGIN_REQUIRED/);
      assert.equal(err.message.includes(TOKEN), false);
      return true;
    });
    const still = await env.DB.prepare("SELECT status FROM items WHERE item_id = 'item-bad'").first();
    assert.equal(still.status, "login_required");

    removeCode = "ITEM_NOT_FOUND";
    const gone = await rpc(env).removeItem("item-bad");
    assert.equal(gone.status, "removed");

    globalThis.fetch = async () => {
      throw new Error("should not call Plaid");
    };
    await assert.rejects(rpc(env).exchangePublicToken("nope"), /not valid/);
    await assert.rejects(rpc(env).exchangePublicToken("public-sandbox-test", "Hint Bank"), /institution must be an object/);
    await assert.rejects(rpc(env).removeItem("missing-item"), /No bank connection/);
    const bare = makeEnv({ PLAID_SECRET_PROD: "" });
    await assert.rejects(rpc(bare).createLinkToken(), /PLAID_CLIENT_ID and PLAID_SECRET secrets/);
  });

  test("telegram and link routes return 404", async () => {
    const env = makeEnv();
    globalThis.fetch = async () => {
      throw new Error("should not call out");
    };
    for (const path of ["/webhook", "/setup", "/link", "/run", "/api/exchange"]) {
      const res = await worker.fetch(new Request(BASE + path, { method: "POST", body: "{}" }), env, mockCtx());
      assert.equal(res.status, 404, path);
      assert.equal(await res.text(), "not found");
    }
    const root = await worker.fetch(new Request(BASE + "/"), env, mockCtx());
    assert.equal(root.status, 200);
    assert.equal(await root.text(), "ok");
  });
});
