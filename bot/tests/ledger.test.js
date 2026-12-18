import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { applyRulesToUncategorized, syncAll, migrateItemsFromKV, storeSyncUpdate } from "../src/index.js";
import { openTestDb } from "./d1-shim.js";

const BASE = "https://budget-bot.example.workers.dev";
const TOKEN = "access-sandbox-TEST-TOKEN";
const SETUP = "setup-token-test";
const PROD = "prod-secret-test";
const KID = "11111111-2222-4333-8444-555555555555";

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
    TELEGRAM_BOT_TOKEN: "bot-token-test",
    TELEGRAM_CHAT_ID: "424242",
    SETUP_TOKEN: SETUP,
    AI: { async run() { return { response: "{}" }; } },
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

function txn(id, extra = {}) {
  return {
    transaction_id: id,
    account_id: "acc-test",
    amount: 12.34,
    iso_currency_code: "USD",
    date: "2026-11-02",
    authorized_date: "2026-11-01",
    name: "CORNER CAFE",
    merchant_name: "Corner Cafe",
    pending: false,
    pending_transaction_id: null,
    personal_finance_category: { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_COFFEE" },
    ...extra,
  };
}

function account(extra = {}) {
  return {
    account_id: "acc-test",
    name: "Venture",
    official_name: "Venture X",
    type: "credit",
    subtype: "credit card",
    mask: "4242",
    balances: { current: 99999, available: 88888 },
    ...extra,
  };
}

function page({ added = [], modified = [], removed = [], cursor = "cursor-1", accounts = [account()] } = {}) {
  return { added, modified, removed, next_cursor: cursor, has_more: false, accounts };
}

async function rows(env, sql, ...args) {
  const result = await env.DB.prepare(sql).bind(...args).all();
  return result.results;
}

function assertNoSecrets(text, label) {
  const body = String(text);
  for (const secret of [TOKEN, PROD, "bot-token-test", "sandbox-secret-test", "99999", "88888"]) {
    assert.equal(body.includes(secret), false, label + " leaked " + secret.slice(0, 12));
  }
}

function b64url(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sha256Hex(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function makePlaidSigner() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  jwk.alg = "ES256";
  jwk.kid = KID;
  async function sign(payload) {
    const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: "ES256", kid: KID, typ: "JWT" })));
    const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(`${header}.${body}`)));
    return `${header}.${body}.${b64url(sig)}`;
  }
  return { jwk, sign };
}

describe("d1 ledger", { concurrency: false }, () => {
  test("config keeps the database, the cron, and one Worker for the whole app", () => {
    const wrangler = readFileSync(new URL("../../wrangler.toml", import.meta.url), "utf8");
    const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
    assert.match(wrangler, /binding = "DB"/);
    assert.match(wrangler, /database_name = "budget-db"/);
    assert.match(wrangler, /migrations_dir = "migrations"/);
    assert.match(wrangler, /30 11 \* \* \*/);
    assert.match(wrangler, /main = "worker\/entry\.js"/);
    assert.doesNotMatch(wrangler, /r2_buckets|\[\[services\]\]|send_email/);
    // One KV store, so the Deploy page shows one name box and nothing has to be renamed.
    assert.equal((wrangler.match(/\[\[kv_namespaces\]\]/g) || []).length, 1);
    assert.doesNotMatch(src, /PLAID_DATA|R2Bucket|r2_buckets/);
    assert.match(src, /export class BudgetBotRPC extends WorkerEntrypoint/);
    assert.doesNotMatch(src, /api\.telegram\.org/);
    assert.doesNotMatch(src, /sheets\.googleapis\.com/);
  });


  test("upserts are idempotent and do not store balances", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      "INSERT INTO items (item_id, institution, access_token, cursor, status, created_at) VALUES (?, ?, ?, '', 'active', ?)"
    ).bind("item-test", "Test Bank", TOKEN, "2026-11-01T00:00:00.000Z").run();
    const update = {
      accounts: [account()],
      added: [txn("txn-1"), txn("txn-1")],
      modified: [],
      removed: [],
      next_cursor: "cursor-1",
      from_cursor: "",
    };
    const first = await storeSyncUpdate(env, { item_id: "item-test", institution: "Test Bank" }, update);
    const second = await storeSyncUpdate(env, { item_id: "item-test", institution: "Test Bank" }, { ...update, from_cursor: "cursor-1" });
    assert.equal(first.cursor_saved, true);
    assert.equal(second.cursor_saved, true);
    const stored = await rows(env, "SELECT * FROM transactions");
    assert.equal(stored.length, 1);
    assert.equal(stored[0].amount, 12.34);
    assert.equal(stored[0].removed, 0);
    assert.equal(stored[0].plaid_category, "FOOD_AND_DRINK:FOOD_AND_DRINK_COFFEE");
    assert.equal(JSON.stringify(stored).includes("99999"), false);
    // Migration 0015 adds two manual Trip Mode wallets; this checks the Plaid account.
    const acct = await env.DB.prepare("SELECT * FROM accounts WHERE item_id = 'item-test'").first();
    assert.equal(acct.mask, "4242");
    assert.equal(JSON.stringify(acct).includes("99999"), false);
    assert.equal(JSON.stringify(acct).includes(TOKEN), false);
  });

  test("modified rows update Plaid fields and keep a category the owner set", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      "INSERT INTO items (item_id, institution, access_token, cursor, status, created_at) VALUES ('item-test', 'Test Bank', ?, '', 'active', '2026-11-01T00:00:00.000Z')"
    ).bind(TOKEN).run();
    await env.DB.prepare(
      "INSERT INTO rules (field, match_type, pattern, category, created_at, updated_at) VALUES ('merchant_name', 'contains', 'corner', 'Dining Out', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')"
    ).run();
    await storeSyncUpdate(env, { item_id: "item-test" }, {
      accounts: [account()],
      added: [txn("txn-1")],
      modified: [],
      removed: [],
      next_cursor: "cursor-1",
      from_cursor: "",
    });
    let row = await env.DB.prepare("SELECT category, category_source, created_at FROM transactions WHERE transaction_id = 'txn-1'").first();
    assert.equal(row.category, "Dining Out");
    assert.equal(row.category_source, "rule");
    const created = row.created_at;
    await env.DB.prepare("UPDATE transactions SET category = 'Gifts', category_source = 'user', note = 'birthday' WHERE transaction_id = 'txn-1'").run();
    await storeSyncUpdate(env, { item_id: "item-test" }, {
      accounts: [account()],
      added: [],
      modified: [txn("txn-1", { amount: 40, name: "CORNER CAFE 2" })],
      removed: [],
      next_cursor: "cursor-2",
      from_cursor: "cursor-1",
    });
    row = await env.DB.prepare("SELECT * FROM transactions WHERE transaction_id = 'txn-1'").first();
    assert.equal(row.amount, 40);
    assert.equal(row.name, "CORNER CAFE 2");
    assert.equal(row.category, "Gifts");
    assert.equal(row.category_source, "user");
    assert.equal(row.note, "birthday");
    assert.equal(row.created_at, created);
    assert.equal(row.removed, 0);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM transactions").first();
    assert.equal(count.n, 1);
  });

  test("re-sync preserves archive metadata and new transactions start unarchived", async () => {
    const env = makeEnv({ DB: openTestDb({ through: "0007_statement_csv_import.sql" }) });
    // Model the shared database after Budget Explorer applies migration 0008.
    await env.DB.exec(`
      ALTER TABLE transactions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE transactions ADD COLUMN archived_at TEXT;
      ALTER TABLE transactions ADD COLUMN archive_reason TEXT;
      CREATE INDEX idx_transactions_archived ON transactions (archived);
    `);
    await env.DB.prepare(
      "INSERT INTO items (item_id, institution, access_token, cursor, status, created_at) VALUES ('item-test', 'Test Bank', ?, '', 'active', '2026-11-01T00:00:00.000Z')"
    ).bind(TOKEN).run();
    const item = { item_id: "item-test" };
    const accounts = [account({ name: "Demo Card", official_name: "Demo Card", mask: null })];
    await storeSyncUpdate(env, item, {
      ...page({ accounts, added: [txn("txn-archived")] }),
      from_cursor: "",
    });
    const archivedAt = "2026-11-03T13:30:00.000Z";
    const archiveReason = "demo archive reason";
    await env.DB.prepare(
      "UPDATE transactions SET archived = 1, archived_at = ?, archive_reason = ?, category = 'Gifts', category_source = 'user' WHERE transaction_id = 'txn-archived'"
    ).bind(archivedAt, archiveReason).run();

    await storeSyncUpdate(env, item, {
      ...page({
        accounts,
        added: [txn("txn-new")],
        modified: [txn("txn-archived", { amount: 40, name: "CORNER CAFE 2" })],
        cursor: "cursor-2",
      }),
      from_cursor: "cursor-1",
    });

    const archived = await env.DB.prepare(
      "SELECT amount, name, archived, archived_at, archive_reason, category, category_source FROM transactions WHERE transaction_id = 'txn-archived'"
    ).first();
    assert.deepEqual(archived, {
      amount: 40,
      name: "CORNER CAFE 2",
      archived: 1,
      archived_at: archivedAt,
      archive_reason: archiveReason,
      category: "Gifts",
      category_source: "user",
    });
    const added = await env.DB.prepare(
      "SELECT archived, archived_at, archive_reason FROM transactions WHERE transaction_id = 'txn-new'"
    ).first();
    assert.deepEqual(added, { archived: 0, archived_at: null, archive_reason: null });
    await env.DB.prepare("UPDATE transactions SET category = NULL, category_source = NULL, flagged = 0 WHERE transaction_id = 'txn-archived'").run();
    await applyRulesToUncategorized(env);
    assert.deepEqual(await env.DB.prepare("SELECT category, flagged FROM transactions WHERE transaction_id = 'txn-archived'").first(), { category: null, flagged: 0 });

  });

  test("removed rows stay in the database and pending charges are replaced by the posted one", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      "INSERT INTO items (item_id, institution, access_token, cursor, status, created_at) VALUES ('item-test', 'Test Bank', ?, '', 'active', '2026-11-01T00:00:00.000Z')"
    ).bind(TOKEN).run();
    await storeSyncUpdate(env, { item_id: "item-test" }, {
      accounts: [account()],
      added: [txn("pend-1", { pending: true, amount: 8 })],
      modified: [],
      removed: [],
      next_cursor: "cursor-1",
      from_cursor: "",
    });
    await env.DB.prepare("UPDATE transactions SET category = 'Dining Out', category_source = 'user', flagged = 1 WHERE transaction_id = 'pend-1'").run();
    await storeSyncUpdate(env, { item_id: "item-test" }, {
      accounts: [],
      added: [txn("post-1", { pending: false, amount: 8.5, pending_transaction_id: "pend-1" })],
      modified: [],
      removed: [{ transaction_id: "pend-1" }, { transaction_id: "gone-never-stored" }],
      next_cursor: "cursor-2",
      from_cursor: "cursor-1",
    });
    const pending = await env.DB.prepare("SELECT removed, category FROM transactions WHERE transaction_id = 'pend-1'").first();
    const posted = await env.DB.prepare("SELECT * FROM transactions WHERE transaction_id = 'post-1'").first();
    assert.equal(pending.removed, 1);
    assert.equal(pending.category, "Dining Out");
    assert.equal(posted.removed, 0);
    assert.equal(posted.pending, 0);
    assert.equal(posted.amount, 8.5);
    assert.equal(posted.category, "Dining Out");
    assert.equal(posted.category_source, "user");
    assert.equal(posted.flagged, 1);
    const all = await rows(env, "SELECT transaction_id FROM transactions ORDER BY transaction_id");
    assert.deepEqual(all.map((row) => row.transaction_id), ["pend-1", "post-1"]);

    await storeSyncUpdate(env, { item_id: "item-test" }, {
      accounts: [],
      added: [],
      modified: [],
      removed: [{ transaction_id: "post-1" }],
      next_cursor: "cursor-3",
      from_cursor: "cursor-2",
    });
    const removedPosted = await env.DB.prepare("SELECT removed, category_source FROM transactions WHERE transaction_id = 'post-1'").first();
    assert.equal(removedPosted.removed, 1);
    assert.equal(removedPosted.category_source, "user");
  });

  test("a posted charge keeps the owner's archive, income source, count-in month and accepted receipt", async () => {
    const env = makeEnv();
    await env.DB.exec("ALTER TABLE transactions ADD COLUMN budget_month TEXT");
    await env.DB.prepare(
      "INSERT INTO items (item_id, institution, access_token, cursor, status, created_at) VALUES ('item-test', 'Test Bank', ?, '', 'active', '2026-11-01T00:00:00.000Z')"
    ).bind(TOKEN).run();
    await storeSyncUpdate(env, { item_id: "item-test" }, {
      accounts: [account()],
      added: [txn("pend-a", { pending: true, amount: 8 }), txn("pend-b", { pending: true, amount: -900 })],
      modified: [], removed: [], next_cursor: "cursor-1", from_cursor: "",
    });
    await env.DB.prepare("UPDATE transactions SET archived = 1, archived_at = '2026-11-03T00:00:00Z', archive_reason = 'refunded' WHERE transaction_id = 'pend-a'").run();
    await env.DB.prepare("UPDATE transactions SET category = 'Income', category_source = 'user', income_source = 'Paycheck', budget_month = '2026-10' WHERE transaction_id = 'pend-b'").run();
    await env.DB.prepare("INSERT INTO receipt_messages (id, received_at, created_at, msg_hash, parse_status) VALUES (1, '2026-11-02', '2026-11-02', 'hash-test-1', 'ok')").run();
    await env.DB.prepare("INSERT INTO receipt_matches (receipt_id, transaction_id, score, status, created_at) VALUES (1, 'pend-a', 1, 'accepted', '2026-11-02')").run();
    await storeSyncUpdate(env, { item_id: "item-test" }, {
      accounts: [],
      added: [
        txn("post-a", { pending: false, amount: 8, pending_transaction_id: "pend-a" }),
        txn("post-b", { pending: false, amount: -900, pending_transaction_id: "pend-b" }),
      ],
      modified: [], removed: [], next_cursor: "cursor-2", from_cursor: "cursor-1",
    });
    const a = await env.DB.prepare("SELECT archived, archived_at, archive_reason FROM transactions WHERE transaction_id = 'post-a'").first();
    assert.deepEqual({ ...a }, { archived: 1, archived_at: "2026-11-03T00:00:00Z", archive_reason: "refunded" });
    const b = await env.DB.prepare("SELECT category, income_source, budget_month FROM transactions WHERE transaction_id = 'post-b'").first();
    assert.deepEqual({ ...b }, { category: "Income", income_source: "Paycheck", budget_month: "2026-10" });
    const match = await env.DB.prepare("SELECT transaction_id FROM receipt_matches WHERE receipt_id = 1").first();
    assert.equal(match.transaction_id, "post-a");
  });

  test("a stale sync cannot move the cursor backwards", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      "INSERT INTO items (item_id, institution, access_token, cursor, status, created_at) VALUES ('item-test', 'Test Bank', ?, '', 'active', '2026-11-01T00:00:00.000Z')"
    ).bind(TOKEN).run();
    const item = { item_id: "item-test", institution: "Test Bank" };
    const won = await storeSyncUpdate(env, item, {
      accounts: [],
      added: [txn("txn-1")],
      modified: [],
      removed: [],
      next_cursor: "cursor-new",
      from_cursor: "",
    });
    const lost = await storeSyncUpdate(env, item, {
      accounts: [],
      added: [txn("txn-2")],
      modified: [],
      removed: [],
      next_cursor: "cursor-old",
      from_cursor: "",
    });
    assert.equal(won.cursor_saved, true);
    assert.equal(lost.cursor_saved, false);
    const cursor = await env.DB.prepare("SELECT cursor FROM items WHERE item_id = 'item-test'").first();
    assert.equal(cursor.cursor, "cursor-new");
  });

  test("KV bank logins are copied into D1 once, and the KV copy stays", async () => {
    const env = makeEnv();
    await env.KV.put("items", JSON.stringify({
      "item-capital": { access_token: TOKEN, cursor: "sheet-cursor", name: "Capital One" },
    }));
    await env.KV.put("item", JSON.stringify({ access_token: "sandbox-should-not-migrate", cursor: "", name: "Fake bank" }));
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), body: init && init.body });
      if (String(url).includes("/transactions/sync")) return Response.json(page({ added: [txn("txn-1")], cursor: "d1-cursor" }));
      if (String(url).includes("api.telegram.org")) return Response.json({ ok: true, result: true });
      return Response.json({ error_code: "UNEXPECTED" }, { status: 500 });
    };
    const first = await syncAll(env, "cron");
    assert.equal(first.ok, true);
    assert.equal(first.results.length, 1);
    assert.equal(first.results[0].added, 1);
    assert.equal(JSON.stringify(first).includes(TOKEN), false);
    const item = await env.DB.prepare("SELECT item_id, institution, cursor FROM items").first();
    assert.equal(item.item_id, "item-capital");
    assert.equal(item.institution, "Capital One");
    assert.equal(item.cursor, "d1-cursor");
    const secret = await env.DB.prepare("SELECT access_token FROM items").first();
    assert.equal(secret.access_token, TOKEN);
    const kv = JSON.parse(await env.KV.get("items"));
    assert.equal(kv["item-capital"].access_token, TOKEN);
    assert.equal(kv["item-capital"].cursor, "sheet-cursor");
    assert.equal(await env.KV.get("item") !== null, true);
    const syncBody = JSON.parse(calls.find((call) => call.url.includes("/transactions/sync")).body);
    assert.equal(syncBody.access_token, TOKEN);
    assert.equal(Object.hasOwn(syncBody, "cursor"), false);
    const runs = await rows(env, "SELECT status, error, added FROM sync_runs");
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, "ok");
    assert.equal(runs[0].error, null);
    assert.equal(JSON.stringify(runs).includes(TOKEN), false);

    await env.DB.prepare("UPDATE items SET cursor = 'later-cursor' WHERE item_id = 'item-capital'").run();
    const again = await migrateItemsFromKV(env);
    assert.equal(again.migrated, 0);
    const after = await env.DB.prepare("SELECT COUNT(*) AS n, MAX(cursor) AS cursor FROM items").first();
    assert.equal(after.n, 1);
    assert.equal(after.cursor, "later-cursor");
  });

  test("a Plaid error is stored without the access token, and a mutation retries", async () => {
    const env = makeEnv();
    await env.DB.prepare(
      "INSERT INTO items (item_id, institution, access_token, cursor, status, created_at) VALUES ('item-test', 'Test Bank', ?, '', 'active', '2026-11-01T00:00:00.000Z')"
    ).bind(TOKEN).run();
    let n = 0;
    globalThis.fetch = async (url) => {
      if (!String(url).includes("/transactions/sync")) return Response.json({ ok: true });
      n++;
      if (n === 1) {
        return Response.json({
          error_code: "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION",
          error_message: "restart access_token=" + TOKEN,
        });
      }
      return Response.json(page({ added: [txn("txn-1")], cursor: "cursor-ok" }));
    };
    const result = await syncAll(env, "webhook");
    assert.equal(result.ok, true);
    assert.equal(n, 2);
    const row = await env.DB.prepare("SELECT transaction_id FROM transactions").first();
    assert.equal(row.transaction_id, "txn-1");
    const cursor = await env.DB.prepare("SELECT cursor FROM items").first();
    assert.equal(cursor.cursor, "cursor-ok");

    globalThis.fetch = async () => Response.json({
      error_code: "ITEM_LOGIN_REQUIRED",
      error_message: "login required access_token=" + TOKEN,
    });
    const failed = await syncAll(env, "cron");
    assert.equal(failed.ok, false);
    assert.equal(JSON.stringify(failed).includes(TOKEN), false);
    const err = await env.DB.prepare("SELECT error FROM sync_runs WHERE status = 'error' ORDER BY id DESC").first();
    assert.match(err.error, /ITEM_LOGIN_REQUIRED/);
    assert.equal(err.error.includes(TOKEN), false);
  });

  test("former owner pages stay closed even with the setup token", async () => {
    const env = makeEnv();
    globalThis.fetch = async () => {
      throw new Error("should not call Plaid");
    };
    for (const [method, path] of [["GET", "/link"], ["POST", "/api/link-token"], ["POST", "/api/exchange"], ["GET", "/api/transactions"], ["POST", "/webhook"], ["POST", "/setup"]]) {
      const res = await worker.fetch(
        new Request(BASE + path, { method, headers: { "X-Setup-Token": SETUP }, body: method === "POST" ? "{}" : undefined }),
        env,
        mockCtx()
      );
      assert.equal(res.status, 404, path);
      assert.equal(await res.text(), "not found");
    }
  });

  test("a verified Plaid webhook and the daily cron sync into D1 and do not write the sheet", async () => {
    const env = makeEnv();
    await env.KV.put("items", JSON.stringify({ "item-test": { access_token: TOKEN, cursor: "sheet-cursor", name: "Test Bank" } }));
    const { jwk, sign } = await makePlaidSigner();
    const raw = JSON.stringify({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: "item-test" });
    const hash = await sha256Hex(new TextEncoder().encode(raw));
    const jwt = await sign({ iat: Math.floor(Date.now() / 1000), request_body_sha256: hash });
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), body: init && init.body });
      const path = String(url);
      if (path.includes("/webhook_verification_key/get")) return Response.json({ key: { ...jwk, expired_at: null } });
      if (path.includes("/transactions/sync")) return Response.json(page({ added: [txn("txn-webhook")], cursor: "from-webhook" }));
      if (path.includes("api.telegram.org")) return Response.json({ ok: true, result: true });
      if (path.includes("sheets.googleapis.com") || path.includes("oauth2.googleapis.com")) {
        return Response.json({ error: "sheet was written" }, { status: 500 });
      }
      return Response.json({ error_code: "UNEXPECTED" }, { status: 500 });
    };
    const ctx = mockCtx();
    const res = await worker.fetch(
      new Request(BASE + "/plaid", { method: "POST", headers: { "Plaid-Verification": jwt }, body: raw }),
      env,
      ctx
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
    await ctx.flush();
    assert.equal(await env.KV.get("plaid_sync_pending"), "1");
    const row = await env.DB.prepare("SELECT transaction_id FROM transactions WHERE transaction_id = 'txn-webhook'").first();
    assert.equal(row.transaction_id, "txn-webhook");
    assert.equal(calls.some((call) => call.url.includes("sheets.googleapis.com")), false);
    assert.equal(JSON.parse(await env.KV.get("items"))["item-test"].cursor, "sheet-cursor");

    calls.length = 0;
    const cron = mockCtx();
    await worker.scheduled({ cron: "30 11 * * *" }, env, cron);
    await cron.flush();
    assert.equal(calls.some((call) => call.url.includes("/transactions/sync")), true);
    const logged = await env.DB.prepare("SELECT trigger, status FROM sync_runs ORDER BY id DESC").first();
    assert.equal(logged.trigger, "cron");
    assert.equal(logged.status, "ok");
  });
});
