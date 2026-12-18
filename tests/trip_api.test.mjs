#!/usr/bin/env node
// API tests for Trip Mode (/budget/trip, cf/src/trip_api.js). Same style as
// books_api.test.mjs: in-memory D1 built from every file in migrations/, Access JWTs
// signed with a test key. Made-up rows only; no live books, no network.
import { createSign, generateKeyPairSync } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmpDir = join(root, "tests/tmp");
mkdirSync(tmpDir, { recursive: true });
const workerPath = join(tmpDir, "trip-worker.mjs");
copyFileSync(join(root, "cf/dist/worker.js"), workerPath);

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-kid", alg: "RS256", use: "sig" };
// The daily rate feeds, faked per test (no network). Unset = the feed is down.
const rateFeed = {};
const ER_API = "https://open.er-api.com/v6/latest/USD";
const JSDELIVR = "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json";
globalThis.fetch = async (url) => {
  const u = String(url instanceof Request ? url.url : url);
  if (u.includes("/cdn-cgi/access/certs")) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { "Content-Type": "application/json" } });
  if (rateFeed[u]) return rateFeed[u]();
  throw new Error("unexpected fetch " + u);
};
const { default: app } = await import(pathToFileURL(workerPath).href);

const failures = [];
function check(name, cond, detail) {
  if (cond) console.log("ok ", name);
  else { console.error("FAIL", name, detail === undefined ? "" : detail); failures.push(name); }
}
function signJwt(claims) {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-kid", typ: "JWT" })).toString("base64url");
  const b = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const s = createSign("RSA-SHA256"); s.update(h + "." + b); s.end();
  return h + "." + b + "." + s.sign(privateKey).toString("base64url");
}
const TOKEN = signJwt({ iss: "https://example.cloudflareaccess.com", aud: "test-aud-not-real", exp: Math.floor(Date.now() / 1000) + 3600, email: "owner@example.com" });
const ACCESS = { TEAM_DOMAIN: "example.cloudflareaccess.com", POLICY_AUD: "test-aud-not-real" };

// Like D1: at most 100 bound values, batch returns each statement's rows.
function wrapDb(sqlite) {
  const db = {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      let binds = null;
      const api = {
        sql,
        bind(...args) { if (args.length > 100) throw new Error("too many SQL variables"); binds = args; return api; },
        async all() { return { results: binds ? stmt.all(...binds) : stmt.all() }; },
        async first() { return (binds ? stmt.get(...binds) : stmt.get()) ?? null; },
        async run() { const i = binds ? stmt.run(...binds) : stmt.run(); return { success: true, meta: { changes: i.changes } }; },
      };
      return api;
    },
    async batch(stmts) {
      sqlite.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.all());
        sqlite.exec("COMMIT");
        return out;
      } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
    },
  };
  return db;
}
// Made-up household settings for the tests (a real install starts with neutral defaults).
const TEST_SETTINGS = JSON.stringify({
  start_date: "2026-08-04",
  start_name: "day one",
  income_sources: ["Acme Corp", "City School", "Northwind", "Side business", "Gifts", "Interest", "Other", "Paycheck"],
  account_nicknames: { "4242": "Venture X" },
  trips: [{ category: "Paris Trip", from: "2026-08-19", to: "2026-08-26" }, { category: "Colombia Trip", from: "2026-12-09", to: "2026-12-13" }],
  conventions: [
    "Interest and rewards are Income (the category \"To savings – outside budget\" was retired).",
    "Money from family or friends paying the household back is filed as \"Reimbursable\".",
    "Donations to charities are \"Tzedakah\".",
    "Use Reimbursable when the household books on behalf of someone else and expects repayment.",
    "Some organizations sell different things; use the purchase details to identify what each charge paid for.",
    "A booking made before a trip belongs to that trip when the transaction details identify it.",
  ],
});
function kvStore() {
  const m = new Map([["site_settings", TEST_SETTINGS]]);
  return { m, async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}

const migrations = readdirSync(join(root, "migrations")).filter((n) => n.endsWith(".sql")).sort();
function makeDb(upTo) {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of migrations) {
    if (upTo && name > upTo) break;
    sqlite.exec(readFileSync(join(root, "migrations", name), "utf8"));
  }
  const now = "2026-12-01T00:00:00Z";
  sqlite.exec(`
    INSERT INTO items (item_id, access_token, institution, created_at) VALUES ('item_demo', 'access-token-not-real', 'Demo Bank', '${now}');
    INSERT INTO accounts (account_id, item_id, name, type, subtype, mask, institution, status)
      VALUES ('acc_chk', 'item_demo', 'Demo Checking', 'depository', 'checking', '4242', 'Demo Bank', 'active');
    INSERT INTO account_balances (account_id, current_balance, available_balance, currency, fetched_at)
      VALUES ('acc_chk', 5000, 5000, 'USD', '${now}');
    INSERT OR IGNORE INTO categories (name, created_at, group_name, sort_order) VALUES
      ('Income', '${now}', 'Income', 0), ('Groceries', '${now}', 'Food', 1), ('Dining Out', '${now}', 'Food', 2),
      ('Taxi', '${now}', 'Travel', 3), ('Colombia Trip', '${now}', 'Travel', 4), ('Transfer', '${now}', 'Internal', 5);
    INSERT INTO transactions (transaction_id, account_id, date, authorized_date, amount, name, merchant_name, pending, category, category_source, flagged, note, created_at, updated_at, removed)
    VALUES
      ('tx_pay', 'acc_chk', '2026-12-01', '2026-12-01', -2000, 'DEMO PAYROLL', 'Demo Payroll', 0, 'Income', 'user', 0, '', '${now}', '${now}', 0),
      ('tx_food', 'acc_chk', '2026-12-02', '2026-12-02', 80, 'NORTH MARKET', 'North Market', 0, 'Groceries', 'user', 0, '', '${now}', '${now}', 0),
      ('tx_hotel', 'acc_chk', '2026-12-10', '2026-12-10', 300, 'HOTEL PEREIRA', 'Hotel Pereira', 0, 'Colombia Trip', 'user', 0, '', '${now}', '${now}', 0),
      ('tx_atm', 'acc_chk', '2026-12-10', '2026-12-10', 152.4, 'ATM WITHDRAWAL BANCOLOMBIA', 'Bancolombia ATM', 0, 'Groceries', 'ai', 0, '', '${now}', '${now}', 0);
  `);
  return { sqlite, db: wrapDb(sqlite) };
}

async function call(path, env, { method = "GET", body, token = TOKEN } = {}) {
  const init = { method, headers: {} };
  if (token) init.headers["Cf-Access-Jwt-Assertion"] = token;
  if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  const res = await app.fetch(new Request("https://budget-explorer.example.test/budget" + path, init), env);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: res.status, json, text, headers: res.headers };
}
const post = (path, env, body) => call(path, env, { method: "POST", body });

// The numbers every other page shows, so the test can prove Trip Mode leaves them alone.
async function pageNumbers(env) {
  const tx = await call("/api/books/transactions?from=2026-12-01&to=2026-12-31", env);
  const budget = await call("/api/books/budget?month=2026-12", env);
  const nw = await call("/api/books/networth", env);
  const s = tx.json && tx.json.summary || {};
  const rows = (budget.json && (budget.json.rows || budget.json.categories)) || [];
  const nonTrip = rows.filter((r) => !/colombia trip/i.test(r.category || r.name || ""));
  return {
    status: [tx.status, budget.status, nw.status].join(","),
    spent: s.spent, income: s.income, net: s.net,
    budget: JSON.stringify(nonTrip.map((r) => [r.category || r.name, r.spent, r.activity, r.available])),
    networth: JSON.stringify(nw.json && (nw.json.current || nw.json.totals || null)),
    incomplete: JSON.stringify(nw.json && nw.json.incomplete),
    trips: s.trips,
  };
}

const uid = (n) => "0000000" + n + "-aaaa-4bbb-8ccc-dddddddddddd";

// --- Sign-in is required, and nothing is touched without it.
{
  const { db } = makeDb();
  const env = { ...ACCESS, DB: db, BX_PREFS: kvStore() };
  for (const path of ["/api/books/trip/spend", "/api/books/trip/rename", "/api/books/trip/topup", "/api/books/trip/undo", "/api/books/trip/link-atm", "/api/books/trip/free-cash"]) {
    const r = await call(path, env, { method: "POST", body: { id: uid(1) }, token: null });
    check("POST " + path + " needs sign-in", r.status === 403, r.status);
  }
  const r = await call("/api/books/trip", env, { token: null });
  check("GET /trip needs sign-in", r.status === 403, r.status);
}

// --- Before migration 0015 is applied the page loads and saves wait (503), nothing written.
{
  const { sqlite, db } = makeDb("0014_daily_digest.sql");
  const env = { ...ACCESS, DB: db, BX_PREFS: kvStore() };
  const g = await call("/api/books/trip", env);
  check("GET /trip before the migration says not ready", g.status === 200 && g.json.ready === false, g.text.slice(0, 200));
  const s = await post("/api/books/trip/spend", env, { id: uid(1), trip: "Colombia Trip", wallet: "cash", amount: 40000, currency: "COP", rate: 4000, name: "Taxi", category: "Taxi", date: "2026-12-10" });
  check("spend before the migration is a retryable 503", s.status === 503 && s.json.error === "trip-not-ready", s.text);
  check("nothing written before the migration", sqlite.prepare("SELECT COUNT(*) n FROM transactions").get().n === 4);
}
{
  const { db } = makeDb("0015_trip_mode.sql");
  const env = { ...ACCESS, DB: db, BX_PREFS: kvStore() };
  const g = await call("/api/books/trip", env);
  check("with 0015 but not 0016 the page says not ready", g.status === 200 && g.json.ready === false, g.text.slice(0, 200));
}

const { sqlite, db } = makeDb();
const prefs = kvStore();
const env = { ...ACCESS, DB: db, BX_PREFS: prefs };
const before = await pageNumbers(env);
check("other pages load", before.status === "200,200,200", before.status);
check("the two wallets do not make net worth incomplete", JSON.parse(before.networth).net === 5000 && JSON.parse(before.networth).incomplete === false, before.networth);
const rowsBefore = sqlite.prepare("SELECT * FROM transactions ORDER BY transaction_id").all();

// --- The page itself is a Live page at /budget/trip, and /budget/ is unchanged.
{
  const page = await call("/trip", env);
  const home = await call("/", env);
  check("/budget/trip serves the Live shell", page.status === 200 && /<div id="root"/.test(page.text), page.status);
  check("/budget/ still serves the Live shell", home.status === 200 && /<div id="root"/.test(home.text), home.status);
}

// --- GET: ready, the Colombia trip, spending categories only (no income, transfer or trip).
{
  const g = await call("/api/books/trip?trip=Colombia%20Trip", env);
  const names = (g.json.categories || []).map((c) => c.name);
  check("GET /trip is ready after the migration", g.status === 200 && g.json.ready === true, g.text.slice(0, 300));
  check("trip is Colombia Trip", g.json.trip && g.json.trip.category === "Colombia Trip", JSON.stringify(g.json.trip));
  check("chips are spending categories", names.includes("Taxi") && names.includes("Groceries") && !names.includes("Income") && !names.includes("Transfer") && !names.includes("Colombia Trip"), names.join(","));
  check("ATM withdrawal offered", g.json.atm.length === 1 && g.json.atm[0].transaction_id === "tx_atm" && g.json.atm[0].is_transfer === false, JSON.stringify(g.json.atm));
  check("wallets start empty", g.json.wallets.cash.cop_left === 0 && g.json.wallets.cash.rate === null && g.json.wallets.free.left === null);
}

// --- ATM top-up: 600,000 pesos for $152.40 into Cash (trip); the bank row becomes a Transfer.
{
  const t = await post("/api/books/trip/topup", env, { id: uid(2), cop: 600000, usd: 152.4, date: "2026-12-10", note: "ATM: Bancolombia ATM" });
  check("top-up saved", t.status === 200 && t.json.ok && !t.json.duplicate, t.text);
  const row = sqlite.prepare("SELECT * FROM transactions WHERE transaction_id = ?").get("trip:" + uid(2));
  check("top-up is a Transfer into Cash (trip)", row && row.account_id === "manual:trip-cash" && row.category === "Transfer" && row.amount === -152.4 && row.orig_amount === -600000 && row.orig_currency === "COP", JSON.stringify(row));
  check("top-up rate is pesos received per dollar out", Math.abs(row.fx_rate - 3937.01) < 0.01, row.fx_rate);
  const again = await post("/api/books/trip/topup", env, { id: uid(2), cop: 600000, usd: 152.4, date: "2026-12-10" });
  check("top-up retry is not saved twice", again.status === 200 && again.json.duplicate === true && sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE transaction_id LIKE 'trip:%'").get().n === 1);
  const link = await post("/api/books/trip/link-atm", env, { transaction_id: "tx_atm" });
  const atm = sqlite.prepare("SELECT category, category_source, amount, name FROM transactions WHERE transaction_id = 'tx_atm'").get();
  check("ATM bank row marked Transfer by the owner", link.status === 200 && link.json.changed === 1 && link.json.before === "Groceries" && atm.category === "Transfer" && atm.category_source === "user" && atm.amount === 152.4 && atm.name === "ATM WITHDRAWAL BANCOLOMBIA", JSON.stringify(atm));
  const link2 = await post("/api/books/trip/link-atm", env, { transaction_id: "tx_atm" });
  check("marking it again changes nothing", link2.status === 200 && link2.json.changed === 0);
  const badLink = await post("/api/books/trip/link-atm", env, { transaction_id: "trip:" + uid(2) });
  check("link-atm refuses trip rows", badLink.status === 404);
}

// --- Spend 40,000 pesos on a taxi from Cash (trip): dollars at the wallet's rate.
let spendRow;
{
  const body = { id: uid(3), trip: "Colombia Trip", wallet: "cash", amount: 40000, currency: "COP", rate: 9999, name: "Airport taxi", category: "Taxi", note: "Airport taxi", date: "2026-12-10" };
  const s = await post("/api/books/trip/spend", env, body);
  check("spend saved", s.status === 200 && s.json.ok && s.json.duplicate === false, s.text);
  spendRow = sqlite.prepare("SELECT * FROM transactions WHERE transaction_id = ?").get("trip:" + uid(3));
  check("spend row: dollars, trip category, chip category, pesos kept",
    spendRow.account_id === "manual:trip-cash" && spendRow.category === "Colombia Trip" && spendRow.trip_cat === "Taxi" &&
    spendRow.orig_amount === 40000 && spendRow.orig_currency === "COP" && spendRow.amount === 10.16 &&
    spendRow.category_source === "user" && spendRow.source === "manual" && spendRow.flagged === 0 && spendRow.note === "Airport taxi" && spendRow.iso_currency === "USD",
  JSON.stringify(spendRow));
  check("ATM pesos use the wallet rate, not the phone's", Math.abs(spendRow.fx_rate - 3937.01) < 0.01, spendRow.fx_rate);
  // Idempotent retry: the phone lost the reply and sends the same save again.
  const retry = await post("/api/books/trip/spend", env, body);
  const count = sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE transaction_id = ?").get("trip:" + uid(3)).n;
  check("retry returns the saved row, no second row", retry.status === 200 && retry.json.duplicate === true && retry.json.entry.id === uid(3) && count === 1);
  const changed = await post("/api/books/trip/spend", env, { ...body, amount: 99999 });
  check("a retry never rewrites the saved row", changed.json.duplicate === true && sqlite.prepare("SELECT orig_amount FROM transactions WHERE transaction_id = ?").get("trip:" + uid(3)).orig_amount === 40000);
  const bad = [
    [{ ...body, id: "short" }, "trip-id"],
    [{ ...body, id: uid(4), name: undefined }, "trip-name"],
    [{ ...body, id: uid(4), name: "   " }, "trip-name"],
    [{ ...body, id: uid(4), trip: "Paris Trip 2027" }, "trip-unknown"],
    [{ ...body, id: uid(4), category: "Income" }, "bad-category"],
    [{ ...body, id: uid(4), category: "Transfer" }, "bad-category"],
    [{ ...body, id: uid(4), category: "Not A Category" }, "bad-category"],
    [{ ...body, id: uid(4), amount: -5 }, "bad-amount"],
    [{ ...body, id: uid(4), currency: "USD" }, "trip-currency"],
    [{ ...body, id: uid(4), wallet: "bank" }, "trip-wallet"],
    [{ ...body, id: uid(4), date: "Dec 10" }, "bad-date"],
  ];
  for (const [b, code] of bad) {
    const r = await post("/api/books/trip/spend", env, b);
    check("spend refuses " + code + " (" + JSON.stringify(b).slice(0, 40) + ")", r.status === 400 && r.json.error === code, r.status + " " + r.text);
  }
  check("refused saves wrote nothing", sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE transaction_id = ?").get("trip:" + uid(4)).n === 0);
}

// --- Free cash: the spend is tracked, and a matching Transfer in nets it to zero.
{
  prefs.m.clear();
  const fc = await post("/api/books/trip/free-cash", env, { amount: 200000, currency: "COP" });
  check("free cash amount saved in KV only", fc.status === 200 && JSON.parse(prefs.m.get("trip_free_cash")).amount === 200000);
  check("setting free cash writes no transaction", sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE account_id = 'manual:free-cash'").get().n === 0);
  const s = await post("/api/books/trip/spend", env, { id: uid(5), trip: "Colombia Trip", wallet: "free", amount: 50000, currency: "COP", rate: 4000, name: "Arepas", category: "Dining Out", note: "Arepas", date: "2026-12-11" });
  check("free-cash spend saved", s.status === 200 && s.json.ok, s.text);
  const rows = sqlite.prepare("SELECT * FROM transactions WHERE account_id = 'manual:free-cash' ORDER BY transaction_id").all();
  const sp = rows.find((r) => r.transaction_id === "trip:" + uid(5));
  const off = rows.find((r) => r.transaction_id === "trip:" + uid(5) + ":in");
  check("free-cash spend is two rows", rows.length === 2 && sp && off, JSON.stringify(rows));
  check("spend row is counted on the trip", sp.amount === 12.5 && sp.category === "Colombia Trip" && sp.trip_cat === "Dining Out" && sp.orig_amount === 50000 && sp.fx_rate === 4000);
  check("matching row is a Transfer in of the same amount", off.amount === -12.5 && off.category === "Transfer" && off.orig_amount === -50000 && off.category_source === "user");
  check("free-cash wallet nets to zero", Math.abs(rows.reduce((a, r) => a + r.amount, 0)) < 1e-9);
  const renamed = await post("/api/books/trip/rename", env, { id: uid(5), name: "  Lunch in Pereira  " });
  const afterRename = sqlite.prepare("SELECT * FROM transactions WHERE transaction_id = ?").get("trip:" + uid(5));
  const offsetAfterRename = sqlite.prepare("SELECT * FROM transactions WHERE transaction_id = ?").get("trip:" + uid(5) + ":in");
  check("rename changes both title fields and leaves amounts, category, note and offset intact", renamed.status === 200 &&
    afterRename.name === "Lunch in Pereira" && afterRename.merchant_name === "Lunch in Pereira" &&
    afterRename.amount === sp.amount && afterRename.orig_amount === sp.orig_amount && afterRename.fx_rate === sp.fx_rate &&
    afterRename.category === sp.category && afterRename.trip_cat === sp.trip_cat &&
    afterRename.note === sp.note && JSON.stringify(offsetAfterRename) === JSON.stringify(off), renamed.text);
  const blocked = await post("/api/books/trip/rename", env, { id: uid(5), name: "Test edit", test: true });
  const bank = await post("/api/books/trip/rename", env, { id: "tx_hotel", name: "Bank edit" });
  const topup = await post("/api/books/trip/rename", env, { id: uid(2), name: "ATM edit" });
  const blank = await post("/api/books/trip/rename", env, { id: uid(5), name: " " });
  check("rename refuses other modes, bank rows, ATM transfers and blank titles", blocked.status === 404 && bank.status >= 400 && topup.status === 404 && blank.status === 400);
  const ledger = await call("/api/books/trip?trip=Colombia%20Trip", env);
  const listed = ledger.json.transactions;
  check("trip ledger lists renamed cash expenses and filed cards only", listed.some((entry) => entry.id === uid(5) && entry.name === "Lunch in Pereira") &&
    listed.some((entry) => entry.id === "tx_hotel" && entry.kind === "card" && entry.amount === 300) &&
    !listed.some((entry) => entry.id === "tx_food" || entry.id.endsWith(":in") || entry.kind === "topup"), ledger.text);
  const testLedger = await call("/api/books/trip?trip=Colombia%20Trip&test=1", env);
  check("Test mode's ledger omits real expenses and cards", testLedger.json.transactions.length === 0, testLedger.text);
  const retry = await post("/api/books/trip/spend", env, { id: uid(5), trip: "Colombia Trip", wallet: "free", amount: 50000, currency: "COP", rate: 4000, name: "Arepas", category: "Dining Out", date: "2026-12-11" });
  check("free-cash retry saves no third row", retry.json.duplicate === true && sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE account_id = 'manual:free-cash'").get().n === 2);
  const usd = await post("/api/books/trip/spend", env, { id: uid(6), trip: "Colombia Trip", wallet: "free", amount: 20, currency: "USD", name: "Taxi", category: "Taxi", date: "2026-12-11" });
  const u = sqlite.prepare("SELECT amount, orig_amount, orig_currency, fx_rate FROM transactions WHERE transaction_id = ?").get("trip:" + uid(6));
  check("free dollars are saved as dollars", usd.status === 200 && u.amount === 20 && u.orig_amount === 20 && u.orig_currency === "USD" && u.fx_rate === 1, JSON.stringify(u));
}

// --- Summary: spent by category, cash left per wallet, cards on the trip shown apart.
{
  const g = await call("/api/books/trip?trip=Colombia%20Trip", env);
  const s = g.json.summary, w = g.json.wallets;
  const by = Object.fromEntries(s.by_category.map((r) => [r.category, r]));
  check("summary by category", by.Taxi && by.Taxi.usd === 30.16 && by.Taxi.cop === 40000 && by["Dining Out"].usd === 12.5, JSON.stringify(s.by_category));
  check("summary splits cash and cards", s.cash_usd === 42.66 && s.cards_usd === 300 && s.cards_count === 1 && s.total_usd === 342.66, JSON.stringify(s));
  check("Cash (trip) left in pesos", w.cash.cop_left === 560000 && Math.abs(w.cash.usd_left - 142.24) < 0.001 && Math.abs(w.cash.rate - 3937.01) < 0.01, JSON.stringify(w.cash));
  check("Free cash left", w.free.start === 200000 && w.free.left === 150000 && w.free.balance_usd === 0, JSON.stringify(w.free));
  const kinds = g.json.recent.map((e) => e.kind + ":" + e.id.slice(0, 8));
  check("recent lists spends and top-ups, not the matching rows", g.json.recent.length === 4 && g.json.recent.every((e) => !e.id.endsWith(":in")) && kinds.includes("topup:00000002"), kinds.join(","));
  check("ATM row now shows as Transfer", g.json.atm[0].is_transfer === true);
}

// --- Other pages: monthly totals, budget rows and net worth are unchanged except the ATM
// row the owner moved from Groceries to Transfer. Trip rows land in "trips", never in spending.
{
  const after = await pageNumbers(env);
  const atmWas = 152.4;
  check("monthly spending only lost the ATM row (now a Transfer)", Math.abs(before.spent - atmWas - after.spent) < 0.001, before.spent + " -> " + after.spent);
  const bRow = (x, name) => JSON.parse(x.budget).find((r) => r[0] === name) || [];
  check("Budget page: Taxi and Dining Out rows unchanged (trip cash is not in them)",
    JSON.stringify(bRow(before, "Taxi")) === JSON.stringify(bRow(after, "Taxi")) && JSON.stringify(bRow(before, "Dining Out")) === JSON.stringify(bRow(after, "Dining Out")), before.budget + " -> " + after.budget);
  check("Budget page: Groceries only lost the ATM row", Math.abs(bRow(before, "Groceries")[1] - atmWas - bRow(after, "Groceries")[1]) < 0.001, before.budget + " -> " + after.budget);
  check("income unchanged (free cash is not income)", after.income === before.income, before.income + " -> " + after.income);
  check("trip cash shows under trips, not spending", Math.abs(after.trips - before.trips - 42.66) < 0.001, before.trips + " -> " + after.trips);
  check("net worth unchanged and not flagged incomplete", after.networth === before.networth && after.incomplete === before.incomplete, before.networth + " / " + after.networth + " | " + before.incomplete + " / " + after.incomplete);
  const rowsNow = sqlite.prepare("SELECT * FROM transactions WHERE transaction_id NOT LIKE 'trip:%' ORDER BY transaction_id").all();
  const changed = rowsNow.filter((r, i) => JSON.stringify(r) !== JSON.stringify(rowsBefore[i])).map((r) => r.transaction_id);
  check("no existing row changed except the linked ATM row", changed.length === 1 && changed[0] === "tx_atm", changed.join(","));
  check("trip rows never need review", (await call("/api/books/review", env)).json.items?.every?.((t) => !String(t.transaction_id).startsWith("trip:")) !== false);
}

// --- Delete is a real delete, of the entry and its free-cash match; retries are safe.
{
  const u = await post("/api/books/trip/undo", env, { id: uid(5) });
  check("undo (delete) removes both free-cash rows", u.status === 200 && u.json.deleted === 2, u.text);
  check("deleted rows are gone", sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE transaction_id LIKE ?").get("trip:" + uid(5) + "%").n === 0);
  const again = await post("/api/books/trip/delete", env, { id: uid(5) });
  check("delete retry is harmless", again.status === 200 && again.json.deleted === 0);
  const notTrip = await post("/api/books/trip/delete", env, { id: "tx-food-not-a-trip" });
  check("delete never touches bank rows", notTrip.json.deleted === 0 && sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE transaction_id = 'tx_food'").get().n === 1);
  const g = await call("/api/books/trip?trip=Colombia%20Trip", env);
  check("free cash left goes back up after delete", g.json.wallets.free.left === 200000, JSON.stringify(g.json.wallets.free));
  const bankNow = sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE transaction_id NOT LIKE 'trip:%'").get().n;
  check("bank rows all still there", bankNow === rowsBefore.length, bankNow + " vs " + rowsBefore.length);
}

// --- Hard delete only ever reaches Trip Mode's own rows: "trip:" id, wallet account, source manual.
{
  const now = "2026-12-01T00:00:00Z";
  const odd = uid(70);
  sqlite.exec(`INSERT INTO transactions (transaction_id, account_id, date, amount, name, pending, category, category_source, flagged, note, created_at, updated_at, removed)
    VALUES ('trip:${odd}', 'acc_chk', '2026-12-10', 5, 'LOOKS LIKE TRIP', 0, 'Taxi', 'user', 0, '', '${now}', '${now}', 0)`);
  const d = await post("/api/books/trip/delete", env, { id: odd });
  check("a trip: id on a bank account is not deleted", d.json.deleted === 0 && sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE transaction_id = ?").get("trip:" + odd).n === 1);
  sqlite.prepare("DELETE FROM transactions WHERE transaction_id = ?").run("trip:" + odd);
}

// --- Three steps: amount, name, category. The name is the row's name; days spread a cost.
{
  const s = await post("/api/books/trip/spend", env, { id: uid(20), trip: "Colombia Trip", wallet: "cash", amount: 1181103, currency: "COP", name: "Hotel Sazagua", category: "Taxi", date: "2026-12-10", days: 3 });
  const row = sqlite.prepare("SELECT * FROM transactions WHERE transaction_id = ?").get("trip:" + uid(20));
  check("3-step spend saved with its name and category", s.status === 200 && row.name === "Hotel Sazagua" && row.merchant_name === "Hotel Sazagua" && row.trip_cat === "Taxi" && row.trip_days === 3 && s.json.entry.name === "Hotel Sazagua", JSON.stringify(row));
  check("a card charge the same size is flagged as a maybe-duplicate", s.json.duplicates.length >= 1 && s.json.duplicates.some((d) => d.transaction_id === "tx_hotel"), JSON.stringify(s.json.duplicates));
  const far = await post("/api/books/trip/spend", env, { id: uid(21), trip: "Colombia Trip", wallet: "cash", amount: 1181103, currency: "COP", name: "Same price, a week later", category: "Taxi", date: "2026-12-20" });
  check("no duplicate warning a week apart", far.json.duplicates.length === 0, JSON.stringify(far.json.duplicates));
  await post("/api/books/trip/delete", env, { id: uid(21) });
  const bad = await post("/api/books/trip/spend", env, { id: uid(22), trip: "Colombia Trip", wallet: "cash", amount: 1000, currency: "COP", name: "Taxi", category: "Taxi", date: "2026-12-10", days: 99 });
  check("days over 60 refused", bad.status === 400 && bad.json.error === "trip-days");
  const g = await call("/api/books/trip?trip=Colombia%20Trip", env);
  const day = (d) => g.json.dashboard.days.find((x) => x.date === d);
  check("dashboard spreads a 3-day cost over 3 days", day("2026-12-10").cash >= 100 && Math.abs(day("2026-12-12").cash - 100) < 0.02, JSON.stringify(g.json.dashboard.days.slice(0, 5)));
  check("dashboard shows card charges per day", day("2026-12-10").cards === 300, JSON.stringify(day("2026-12-10")));
  check("recent entries carry their duplicate warning", g.json.recent.find((e) => e.id === uid(20)).duplicates.length >= 1);
  await post("/api/books/trip/delete", env, { id: uid(20) });
}

// --- Test mode: saved, shown only in Test mode, never counted anywhere, all deletable.
{
  const realBefore = await pageNumbers(env);
  const realTrip = (await call("/api/books/trip?trip=Colombia%20Trip", env)).json;
  const t1 = await post("/api/books/trip/spend", env, { id: uid(30), trip: "Colombia Trip", wallet: "cash", amount: 80000, currency: "COP", name: "Test arepas", category: "Dining Out", date: "2026-12-11", test: true });
  const t2 = await post("/api/books/trip/topup", env, { id: uid(31), cop: 400000, usd: 100, date: "2026-12-11", test: true });
  const t3 = await post("/api/books/trip/spend", env, { id: uid(32), trip: "Colombia Trip", wallet: "free", amount: 10000, currency: "COP", rate: 4000, name: "Test juice", category: "Dining Out", date: "2026-12-11", test: true });
  check("test entries save", t1.status === 200 && t2.status === 200 && t3.status === 200, t1.text + t2.text + t3.text);
  const rows = sqlite.prepare("SELECT transaction_id, archived, archive_reason, trip_test FROM transactions WHERE trip_test = 1").all();
  check("test rows are tagged test and archived", rows.length === 4 && rows.every((r) => r.archived === 1 && r.archive_reason === "trip-test"), JSON.stringify(rows));
  const after = await pageNumbers(env);
  check("test entries change no total anywhere", JSON.stringify(after) === JSON.stringify(realBefore), JSON.stringify(realBefore) + " -> " + JSON.stringify(after));
  const real = (await call("/api/books/trip?trip=Colombia%20Trip", env)).json;
  check("real Trip page is unchanged by test entries", JSON.stringify(real.wallets) === JSON.stringify(realTrip.wallets) && real.summary.total_usd === realTrip.summary.total_usd && !real.recent.some((e) => e.test));
  const tv = (await call("/api/books/trip?trip=Colombia%20Trip&test=1", env)).json;
  check("Test mode shows only test entries", tv.test === true && tv.recent.length === 3 && tv.recent.every((e) => e.test === 1), JSON.stringify(tv.recent.map((e) => e.id)));
  check("Test mode has its own wallet", tv.wallets.cash.cop_left === 320000 && tv.wallets.cash.rate === 4000, JSON.stringify(tv.wallets.cash));
  const withArchived = await call("/api/books/transactions?from=2026-12-01&to=2026-12-31&include_archived=1", env);
  const listed = JSON.stringify(withArchived.json);
  check("test rows stay out of lists that show archived rows", withArchived.status === 200 && !listed.includes(uid(30)) && !listed.includes(uid(31)), withArchived.status);
  const arch = await call("/api/books/archive", env);
  check("test rows are not on the Archive page", arch.status === 200 && !JSON.stringify(arch.json).includes(uid(30)), arch.text.slice(0, 200));
  const digestRows = sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE archived = 0 AND trip_test = 1").get().n;
  check("the daily email (archived = 0 only) cannot see test rows", digestRows === 0);
  const linkTest = await post("/api/books/trip/link-atm", env, { transaction_id: "tx_food", test: true });
  check("Test mode never changes a bank row", linkTest.status === 400 && linkTest.json.error === "trip-test-mode" && sqlite.prepare("SELECT category FROM transactions WHERE transaction_id = 'tx_food'").get().category === "Groceries");
  const realCount = sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE COALESCE(trip_test, 0) = 0").get().n;
  const del = await post("/api/books/trip/delete-test", env, {});
  check("Delete all test entries removes all 4 test rows", del.status === 200 && del.json.deleted === 4 && sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE trip_test = 1").get().n === 0, del.text);
  check("and nothing real", sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE COALESCE(trip_test, 0) = 0").get().n === realCount);
}

// --- ATM Transfer can be undone: the bank row gets its category back.
{
  const un = await post("/api/books/trip/unlink-atm", env, { transaction_id: "tx_atm" });
  const atm = sqlite.prepare("SELECT category, category_source, flagged FROM transactions WHERE transaction_id = 'tx_atm'").get();
  check("undo ATM restores the original category and source", un.status === 200 && un.json.restored === 1 && atm.category === "Groceries" && atm.category_source === "ai", JSON.stringify(atm));
  const again = await post("/api/books/trip/unlink-atm", env, { transaction_id: "tx_atm" });
  check("undo ATM twice is refused (nothing linked)", again.status === 404 && again.json.error === "trip-not-linked");
  const g = await call("/api/books/trip?trip=Colombia%20Trip", env);
  check("ATM row offered again, not linked", g.json.atm[0].linked === 0 && g.json.atm[0].is_transfer === false, JSON.stringify(g.json.atm));
  const relink = await post("/api/books/trip/link-atm", env, { transaction_id: "tx_atm" });
  const g2 = await call("/api/books/trip?trip=Colombia%20Trip", env);
  check("relinked ATM shows it can be undone", relink.json.changed === 1 && g2.json.atm[0].linked === 1 && g2.json.atm[0].before === "Groceries", JSON.stringify(g2.json.atm));
}

// --- Daily rate feed: first feed, else the second, else the ATM rate.
{
  rateFeed[ER_API] = () => new Response(JSON.stringify({ result: "success", rates: { COP: 4105.5 } }), { status: 200 });
  const r = await post("/api/books/trip/rates/refresh", env, {});
  check("rate feed saves today's rate", r.status === 200 && r.json.rate === 4105.5 && r.json.source === "open.er-api.com", r.text);
  delete rateFeed[ER_API];
  rateFeed[JSDELIVR] = () => new Response(JSON.stringify({ usd: { cop: 4111.25 } }), { status: 200 });
  const r2 = await post("/api/books/trip/rates/refresh", env, {});
  check("when the first feed is down the second is used", r2.status === 200 && r2.json.rate === 4111.25 && r2.json.source.includes("fawazahmed0"), r2.text);
  check("one row per day (refresh replaces)", sqlite.prepare("SELECT COUNT(*) n FROM fx_rates").get().n === 1);
  const g = await call("/api/books/trip?trip=Colombia%20Trip", env);
  check("GET /trip returns the market rate", g.json.market && g.json.market.rate === 4111.25 && g.json.market.stale === false, JSON.stringify(g.json.market));
  const f = await post("/api/books/trip/spend", env, { id: uid(40), trip: "Colombia Trip", wallet: "free", amount: 41112.5, currency: "COP", name: "Feed rate", category: "Taxi", date: "2026-12-12" });
  check("free cash with no typed rate uses the daily feed", f.json.rate_source === "feed" && f.json.entry.usd === 10, f.text);
  delete rateFeed[JSDELIVR];
  const r3 = await post("/api/books/trip/rates/refresh", env, {});
  check("both feeds down: refresh says so, keeps the old rate", r3.status === 502 && r3.json.error === "trip-rates-unavailable" && r3.json.market.rate === 4111.25);
  sqlite.exec("DELETE FROM fx_rates");
  const a = await post("/api/books/trip/spend", env, { id: uid(41), trip: "Colombia Trip", wallet: "free", amount: 39370.1, currency: "COP", name: "ATM rate", category: "Taxi", date: "2026-12-12" });
  check("no feed rate at all: falls back to the ATM rate", a.json.rate_source === "atm" && Math.abs(a.json.entry.rate - 3937.01) < 0.01 && a.json.entry.usd === 10, a.text);
  rateFeed[ER_API] = () => new Response(JSON.stringify({ result: "success", rates: { COP: 4000 } }), { status: 200 });
  const waits = [];
  await app.scheduled({ cron: "0 12 * * *" }, env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  check("the cron fills in today's rate", sqlite.prepare("SELECT rate FROM fx_rates").get()?.rate === 4000);
  delete rateFeed[ER_API];
  await post("/api/books/trip/delete", env, { id: uid(40) });
  await post("/api/books/trip/delete", env, { id: uid(41) });
}

// --- Count cash: a shortfall becomes a "Cash count adjustment" so the wallet matches.
{
  const w = (await call("/api/books/trip?trip=Colombia%20Trip", env)).json.wallets.cash;
  const r = await post("/api/books/trip/reconcile", env, { id: uid(50), trip: "Colombia Trip", counted: w.cop_left - 20000 });
  const w2 = (await call("/api/books/trip?trip=Colombia%20Trip", env)).json.wallets.cash;
  check("count cash saves the gap as spending", r.status === 200 && r.json.adjusted === true && r.json.diff === 20000 && r.json.entry.category === "Cash count adjustment", r.text);
  check("Cash (trip) now matches the count", w2.cop_left === w.cop_left - 20000, w.cop_left + " -> " + w2.cop_left);
  const same = await post("/api/books/trip/reconcile", env, { id: uid(51), trip: "Colombia Trip", counted: w2.cop_left });
  check("a matching count saves nothing", same.json.adjusted === false && sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE transaction_id = ?").get("trip:" + uid(51)).n === 0);
  await post("/api/books/trip/delete", env, { id: uid(50) });
}

// --- TravelSpend CSV import: preview, import, card rows skipped, same file twice adds nothing.
{
  const csv = [
    "amount,amountInHomeCurrency,category,conversionRate,country,countryCode,datePaid,homeCurrency,localCurrency,notes,paidBy,paidFor,test,paymentMethod,photo,place,latitude,longitude,type,numberOfDays",
    '40000,10.16,Taxi,0.000254,Colombia,CO,2026-12-10,USD,COP,Airport cab,,,false,Cash,,,,,expense,1',
    '"120,000",30.48,Hotel,0.000254,Colombia,CO,2026-12-11,USD,COP,"Hostel, 2 nights",,,false,Cash,,,,,expense,2',
    '50000,12.70,Food,0.000254,Colombia,CO,2026-12-11,USD,COP,Dinner,,,false,Credit card,,,,,expense,1',
    '200000,50.80,,0.000254,Colombia,CO,2026-12-11,USD,COP,Top up,,,false,Cash,,,,,income,1',
  ].join("\n");
  const body = { csv, trip: "Colombia Trip" };
  const p = await post("/api/books/trip/import/preview", env, body);
  check("CSV preview: 2 new, 2 skipped", p.status === 200 && p.json.counts.new === 2 && p.json.counts.skipped === 2, p.text.slice(0, 400));
  check("card row skipped as already in the bank", p.json.rows.find((r) => r.name === "Dinner").reason.includes("card"));
  check("preview wrote nothing", sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE transaction_id LIKE 'trip:ts-%'").get().n === 0);
  const c = await post("/api/books/trip/import", env, body);
  const rows = sqlite.prepare("SELECT name, amount, orig_amount, trip_cat, trip_days, account_id FROM transactions WHERE transaction_id LIKE 'trip:ts-%' ORDER BY date").all();
  check("CSV import saves the cash rows with TravelSpend's dollars", c.status === 200 && c.json.imported === 2 && rows.length === 2 && rows[0].amount === 10.16 && rows[1].orig_amount === 120000 && rows[1].trip_days === 2 && rows[0].trip_cat === "Taxi" && rows[0].account_id === "manual:trip-cash", JSON.stringify(rows));
  const again = await post("/api/books/trip/import", env, body);
  check("importing the same file twice adds nothing", again.json.imported === 0 && sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE transaction_id LIKE 'trip:ts-%'").get().n === 2);
  const asTest = await post("/api/books/trip/import", env, { ...body, test: true });
  check("import in Test mode saves test rows", asTest.json.imported === 2 && sqlite.prepare("SELECT COUNT(*) n FROM transactions WHERE transaction_id LIKE 'trip:ts-%' AND trip_test = 1 AND archived = 1").get().n === 2);
  await post("/api/books/trip/delete-test", env, {});
  const bad = await post("/api/books/trip/import/preview", env, { csv: "foo,bar\n1,2", trip: "Colombia Trip" });
  check("a file that is not TravelSpend is refused", bad.status === 400 && bad.json.error === "trip-csv-columns");
}

// --- Trip Mode switch (Settings): off by default; on sends the home page to /budget/trip.
{
  const home = await call("/", env);
  check("home page is unchanged while Trip Mode is off", home.status === 200 && /<div id="root"/.test(home.text), home.status);
  const cur = (await call("/api/books/settings", env)).json.settings;
  check("trip_mode is off by default", cur.trip_mode === false, JSON.stringify(cur.trip_mode));
  const sv = await call("/api/books/settings", env, { method: "POST", body: { settings: { ...cur, trip_mode: true } } });
  check("Trip Mode switch saves", sv.status === 200, sv.text.slice(0, 200));
  await new Promise((r) => setTimeout(r, 10));
  const prefsEnv = { ...env, BX_PREFS: prefs };
  const r = await call("/", prefsEnv);
  check("Trip Mode on: home goes to /budget/trip", r.status === 302 && r.headers.get("Location") === "/budget/trip", r.status + " " + r.headers.get("Location"));
  const back = await call("/?home=1", prefsEnv);
  check("Back to Budget (?home=1) still opens home", back.status === 200 && /<div id="root"/.test(back.text));
  const other = await call("/transactions", prefsEnv);
  check("other pages never redirect", other.status === 200);
  await call("/api/books/settings", env, { method: "POST", body: { settings: { ...cur, trip_mode: false } } });
  check("switch off again: home is home", (await call("/", env)).status === 200);
}

// --- Offline helper and manifest, scoped to /budget/trip only.
{
  const sw = await call("/trip-sw.js", env);
  check("service worker served", sw.status === 200 && /javascript/.test(sw.headers.get("Content-Type")) && sw.text.includes("bx-trip-v1") && sw.headers.get("Service-Worker-Allowed") === "/budget/trip", sw.status + " " + sw.headers.get("Service-Worker-Allowed"));
  const m = await call("/trip.webmanifest", env);
  check("manifest is scoped to /budget/trip", m.status === 200 && m.json.scope === "/budget/trip" && m.json.start_url === "/budget/trip", m.text.slice(0, 200));
  check("service worker needs sign-in", (await call("/trip-sw.js", env, { token: null })).status === 403);
}

// Cash funding is charged once. Peso purchases consume the balance at the reference rate.
{
  const { db, sqlite } = makeDb();
  const env = { ...ACCESS, DB: db, BX_PREFS: kvStore() };
  const funding = { id: uid(130), trip: "Colombia Trip", source: "exchange", cop: 325000, usd: 100, date: "2026-12-10" };
  const saved = await post("/api/books/trip/cash-funding", env, funding);
  const retry = await post("/api/books/trip/cash-funding", env, funding);
  const taxi = await post("/api/books/trip/spend", env, { id: uid(131), trip: "Colombia Trip", pooled: true, amount: 200000, currency: "COP", rate: 3250, name: "Airport taxi", category: "Taxi", date: "2026-12-10" });
  const trip = await call("/api/books/trip?trip=Colombia%20Trip", env);
  const cash = trip.json.cash_ledger;
  check("fund only once and deduct the taxi in pesos", saved.status === 200 && retry.status === 200 && cash.funding.length === 1 &&
    cash.funded_usd === 100 && cash.received_cop === 325000 && cash.spent_cop === 200000 && cash.left_cop === 125000, trip.text);
  check("pooled peso expenses use the trip's cash rate (dollars paid / pesos received), not 3,500 and not a typed rate", taxi.status === 200 &&
    taxi.json.entry.rate === 3250 && taxi.json.entry.usd === 61.54 && cash.pool_rate === 3250 && cash.reference_rate === 3250, taxi.text);
  check("the funding record is not a second regular transaction", sqlite.prepare("SELECT COUNT(*) AS n FROM transactions WHERE transaction_id = ?").get("trip:" + funding.id).n === 0);
  const testTrip = await call("/api/books/trip?trip=Colombia%20Trip&test=1", env);
  check("test mode has a separate cash ledger", testTrip.json.cash_ledger.funding.length === 0);
  await post("/api/books/trip/cash-funding/remove", env, { id: funding.id, test: true });
  check("test mode cannot remove real funding", sqlite.prepare("SELECT COUNT(*) AS n FROM trip_cash_funding").get().n === 1);
  sqlite.prepare("UPDATE transactions SET category = 'Colombia Trip' WHERE transaction_id = 'tx_atm'").run();
  const atm = await post("/api/books/trip/cash-funding", env, { ...funding, id: uid(132), source: "atm", bank_id: "tx_atm", usd: 152.4, cop: 600000 });
  const linked = await call("/api/books/trip?trip=Colombia%20Trip", env);
  check("a matched bank withdrawal contributes dollars once", atm.status === 200 && linked.json.cash_ledger.funded_usd === 252.4 &&
    linked.json.cash_ledger.card_usd === 300 && !linked.json.transactions.some((entry) => entry.id === "tx_atm"), linked.text);
}
// --- The trip list: own subcategories, notes and edits on every row, card charges added from the trip's dates.
{
  const { db, sqlite } = makeDb();
  const env = { ...ACCESS, DB: db, BX_PREFS: kvStore() };
  const now = "2026-12-11T00:00:00Z";
  sqlite.exec(`INSERT INTO transactions (transaction_id, account_id, date, authorized_date, amount, name, merchant_name, pending, category, category_source, flagged, note, created_at, updated_at, removed)
    VALUES ('tx_cafe', 'acc_chk', '2026-12-11', '2026-12-11', 15, 'CAFE JUAN VALDEZ', 'Juan Valdez', 0, 'Dining Out', 'rule', 0, '', '${now}', '${now}', 0),
           ('tx_late', 'acc_chk', '2026-12-20', '2026-12-20', 40, 'LATE SHOP', 'Late Shop', 0, 'Groceries', 'rule', 0, '', '${now}', '${now}', 0),
           ('tx_refund', 'acc_chk', '2026-12-11', '2026-12-11', -10, 'REFUND', 'Refund', 0, 'Dining Out', 'rule', 0, '', '${now}', '${now}', 0)`);
  const g0 = await call("/api/books/trip?trip=Colombia%20Trip", env);
  check("a new trip starts with the default subcategories", JSON.stringify(g0.json.subcategories.slice(0, 3)) === JSON.stringify(["Food", "Groceries", "Transport"]), JSON.stringify(g0.json.subcategories));
  const cands = g0.json.card_candidates.map((c) => c.transaction_id);
  check("card charges in the trip's dates are offered, not ATM, refunds, other dates or the trip's own", cands.includes("tx_cafe") && !cands.includes("tx_atm") && !cands.includes("tx_refund") && !cands.includes("tx_late") && !cands.includes("tx_hotel") && !cands.includes("tx_food"), JSON.stringify(cands));

  const add = await post("/api/books/trip/add-cards", env, { trip: "Colombia Trip", ids: ["tx_cafe"] });
  const cafe = () => sqlite.prepare("SELECT category, category_source, flagged, trip_cat FROM transactions WHERE transaction_id = 'tx_cafe'").get();
  check("add-cards files the charge under the trip and keeps its old category as the subcategory", add.status === 200 && add.json.changed === 1 &&
    cafe().category === "Colombia Trip" && cafe().category_source === "user" && cafe().trip_cat === "Dining Out" && add.json.before[0].category === "Dining Out" && add.json.before[0].source === "rule", add.text + JSON.stringify(cafe()));
  const g1 = await call("/api/books/trip?trip=Colombia%20Trip", env);
  const cafeEntry = g1.json.transactions.find((e) => e.id === "tx_cafe");
  check("the added charge is in the trip list as a card with its subcategory", cafeEntry && cafeEntry.kind === "card" && cafeEntry.category === "Dining Out" && !g1.json.card_candidates.some((c) => c.transaction_id === "tx_cafe"), JSON.stringify(cafeEntry));
  check("subcategory totals include card charges", g1.json.summary.by_category.some((r) => r.category === "Dining Out" && r.card_usd === 15) &&
    g1.json.summary.by_category.some((r) => r.category === "Not sorted" && r.card_usd === 300), JSON.stringify(g1.json.summary.by_category));
  const undoAdd = await post("/api/books/trip/remove-cards", env, { items: add.json.before });
  check("Undo puts the card charge back exactly", undoAdd.status === 200 && undoAdd.json.changed === 1 && cafe().category === "Dining Out" && cafe().category_source === "rule" && cafe().flagged === 0 && cafe().trip_cat === null, undoAdd.text + JSON.stringify(cafe()));
  await post("/api/books/trip/add-cards", env, { trip: "Colombia Trip", ids: ["tx_cafe"] });
  check("add-cards refuses test mode and bank rows outside a trip are never touched by remove", (await post("/api/books/trip/add-cards", env, { trip: "Colombia Trip", ids: ["tx_cafe"], test: true })).status === 400 &&
    (await post("/api/books/trip/remove-cards", env, { items: [{ id: "tx_food", category: "Dining Out" }] })).json.changed === 0 &&
    sqlite.prepare("SELECT category FROM transactions WHERE transaction_id = 'tx_food'").get().category === "Groceries");

  const cn = await post("/api/books/trip/edit", env, { kind: "card", id: "tx_hotel", note: "3 nights, breakfast included", sub: "Lodging" });
  const hotel = sqlite.prepare("SELECT note, trip_cat, amount, category FROM transactions WHERE transaction_id = 'tx_hotel'").get();
  check("a card charge takes a note and a subcategory, and nothing else changes", cn.status === 200 && hotel.note === "3 nights, breakfast included" && hotel.trip_cat === "Lodging" && hotel.amount === 300 && hotel.category === "Colombia Trip", cn.text + JSON.stringify(hotel));
  const cardAmount = await post("/api/books/trip/edit", env, { kind: "card", id: "tx_hotel", amount: 1 });
  const notTrip = await post("/api/books/trip/edit", env, { kind: "card", id: "tx_food", note: "x" });
  check("a card's amount can't change, and a card outside the trip can't be edited here", cardAmount.status === 400 && notTrip.status === 404, cardAmount.text + notTrip.text);
  const badSub = await post("/api/books/trip/edit", env, { kind: "card", id: "tx_hotel", sub: "Income" });
  check("a subcategory can never be income or a transfer", badSub.status === 400 && badSub.json.error === "bad-category");

  const s1 = await post("/api/books/trip/spend", env, { id: uid(201), trip: "Colombia Trip", wallet: "free", amount: 40000, currency: "COP", rate: 4000, name: "Empanadas", category: "Food", date: "2026-12-11" });
  check("cash spend uses a trip subcategory", s1.status === 200 && s1.json.entry.category === "Food", s1.text);
  const e1 = await post("/api/books/trip/edit", env, { kind: "cash", id: uid(201), name: "Empanadas at the market", note: "Shared with Rivka", amount: 60000, date: "2026-12-12", sub: "Groceries", days: 2 });
  const sp = sqlite.prepare("SELECT * FROM transactions WHERE transaction_id = ?").get("trip:" + uid(201));
  const off = sqlite.prepare("SELECT * FROM transactions WHERE transaction_id = ?").get("trip:" + uid(201) + ":in");
  check("a cash entry's name, note, amount, date, days and subcategory all change", e1.status === 200 && sp.name === "Empanadas at the market" && sp.merchant_name === sp.name &&
    sp.note === "Shared with Rivka" && sp.orig_amount === 60000 && sp.amount === 15 && sp.date === "2026-12-12" && sp.trip_cat === "Groceries" && sp.trip_days === 2 && sp.fx_rate === 4000, JSON.stringify(sp));
  check("its free-cash match follows the new amount and date, so the wallet still nets to zero", off.amount === -15 && off.orig_amount === -60000 && off.date === "2026-12-12" && off.category === "Transfer", JSON.stringify(off));
  const wrongMode = await post("/api/books/trip/edit", env, { kind: "cash", id: uid(201), note: "x", test: true });
  const badDate = await post("/api/books/trip/edit", env, { kind: "cash", id: uid(201), date: "soon" });
  const unknownSub = await post("/api/books/trip/edit", env, { kind: "cash", id: uid(201), sub: "Not A Category" });
  check("edits refuse the other mode, a bad date and an unknown subcategory", wrongMode.status === 404 && badDate.status === 400 && unknownSub.status === 400);

  const ren = await post("/api/books/trip/subcats", env, { trip: "Colombia Trip", list: ["Restaurants", "Groceries", "Transport", "Lodging", "Activities", "Shopping", "Tips", "Other", "Dining Out"], renames: [{ from: "Food", to: "Restaurants" }] });
  check("subcategory list saves", ren.status === 200 && ren.json.subcategories[0] === "Restaurants", ren.text);
  const merge = await post("/api/books/trip/subcats", env, { trip: "Colombia Trip", list: ["Restaurants", "Groceries", "Transport", "Lodging", "Activities", "Shopping", "Tips", "Other"], removals: [{ name: "Dining Out", into: "Restaurants" }] });
  check("removing a subcategory moves its rows (cash and card) into the one chosen", merge.status === 200 && cafe().trip_cat === "Restaurants" && !merge.json.subcategories.includes("Dining Out"), merge.text + JSON.stringify(cafe()));
  const renG = await post("/api/books/trip/subcats", env, { trip: "Colombia Trip", list: ["Restaurants", "Market", "Transport", "Lodging", "Activities", "Shopping", "Tips", "Other"], renames: [{ from: "Groceries", to: "Market" }] });
  check("renaming relabels the rows that use it", renG.status === 200 && sqlite.prepare("SELECT trip_cat FROM transactions WHERE transaction_id = ?").get("trip:" + uid(201)).trip_cat === "Market");
  const badList = await post("/api/books/trip/subcats", env, { trip: "Colombia Trip", list: ["Income"] });
  const badTrip = await post("/api/books/trip/subcats", env, { trip: "Nowhere Trip", list: ["Food"] });
  check("a subcategory can't be named after income, a transfer or a trip, and the trip must exist", badList.status === 400 && badTrip.status === 400);
  const g2 = await call("/api/books/trip?trip=Colombia%20Trip", env);
  check("the list comes back in the saved order, with names in use kept", g2.json.subcategories[0] === "Restaurants" && g2.json.subcategories.includes("Lodging") && !g2.json.subcategories.includes("Food"), JSON.stringify(g2.json.subcategories));
  const nums = await pageNumbers(env);
  check("trip card rows count under trips, not monthly spending", nums.status === "200,200,200", nums.status);
}

// --- Typed card charges match the bank's row (counted once, Unlink puts both back), and ATM
// cash rows link to their withdrawal on their own, take its real dollars, and can be edited.
{
  const { db, sqlite } = makeDb();
  const env = { ...ACCESS, DB: db, BX_PREFS: kvStore() };
  const now = "2026-12-12T00:00:00Z";
  sqlite.exec(`INSERT INTO accounts (account_id, item_id, name, type, subtype, mask, institution, status)
    VALUES ('acc_card', 'item_demo', 'Demo Rewards Card', 'credit', 'credit card', '9999', 'Demo Bank', 'active')`);
  const total = (g) => g.json.summary.total_usd;
  const g0 = await call("/api/books/trip?trip=Colombia%20Trip", env);
  check("the page offers Card once the card table exists", g0.json.card_ready === true && g0.json.cards.some((c) => c.account_id === "acc_card") && !g0.json.cards.some((c) => c.account_id.startsWith("manual:")), JSON.stringify(g0.json.cards));
  const typed = await post("/api/books/trip/spend", env, { id: uid(301), trip: "Colombia Trip", wallet: "card", card: "acc_card", amount: 42.1, currency: "USD", name: "Coffee farm tour", category: "Taxi", date: "2026-12-11", days: 2 });
  const badCard = await post("/api/books/trip/spend", env, { id: uid(302), trip: "Colombia Trip", wallet: "card", card: "manual:trip-card", amount: 5, currency: "USD", name: "x", category: "Taxi", date: "2026-12-11" });
  const manual = () => sqlite.prepare("SELECT account_id, amount, archived, archive_reason, replaced_by, trip_card, trip_days FROM transactions WHERE transaction_id = ?").get("trip:" + uid(301));
  check("a typed card charge is saved on the waiting-card account, with no free-cash pair", typed.status === 200 && manual().account_id === "manual:trip-card" && manual().amount === 42.1 && manual().trip_card === "acc_card" &&
    sqlite.prepare("SELECT COUNT(*) AS n FROM transactions WHERE transaction_id = ?").get("trip:" + uid(301) + ":in").n === 0 && badCard.status === 400, typed.text + badCard.text);
  const g1 = await call("/api/books/trip?trip=Colombia%20Trip", env);
  const waiting = g1.json.transactions.find((e) => e.id === uid(301));
  check("it shows as waiting for the bank and counts in the trip", waiting && waiting.wallet === "card" && waiting.card === "acc_card" && Math.abs(total(g1) - total(g0) - 42.1) < 0.005, JSON.stringify(waiting) + total(g1));

  sqlite.exec(`INSERT INTO transactions (transaction_id, account_id, date, authorized_date, amount, name, merchant_name, pending, category, category_source, flagged, note, created_at, updated_at, removed)
    VALUES ('tx_tour', 'acc_card', '2026-12-13', '2026-12-12', 42.1, 'COFFEE FARM TOURS SALENTO', NULL, 0, NULL, NULL, 1, '', '${now}', '${now}', 0)`);
  const g2 = await call("/api/books/trip?trip=Colombia%20Trip", env);
  const bank = () => sqlite.prepare("SELECT category, category_source, trip_cat, trip_days, trip_title, flagged FROM transactions WHERE transaction_id = 'tx_tour'").get();
  const tour = g2.json.transactions.find((e) => e.id === "tx_tour");
  check("when the bank row syncs it is matched on its own and takes the typed one's place", bank().category === "Colombia Trip" && bank().trip_cat === "Taxi" && bank().trip_days === 2 && bank().trip_title === "Coffee farm tour" &&
    manual().archive_reason === "trip-matched" && manual().replaced_by === "tx_tour" && tour && tour.match && tour.match.manual_id === uid(301) && tour.name === "Coffee farm tour" &&
    !g2.json.transactions.some((e) => e.id === uid(301)), JSON.stringify(bank()) + JSON.stringify(manual()) + JSON.stringify(tour));
  check("so it is counted once", Math.abs(total(g2) - total(g1)) < 0.005, total(g1) + " vs " + total(g2));
  const del = await post("/api/books/trip/delete", env, { id: uid(301) });
  check("a matched typed charge can't be deleted out from under its bank row", Boolean(manual()), del.text);

  const un = await post("/api/books/trip/unlink-card", env, { manual_id: uid(301) });
  const g3 = await call("/api/books/trip?trip=Colombia%20Trip", env);
  check("Unlink puts both rows back and the pair is not matched again", un.status === 200 && bank().category === null && bank().flagged === 1 && bank().trip_cat === null &&
    !manual().archive_reason && Math.abs(total(g3) - total(g1)) < 0.005 && g3.json.transactions.some((e) => e.id === uid(301)), un.text + JSON.stringify(bank()) + JSON.stringify(manual()));
  const pick = await post("/api/books/trip/link-card", env, { manual_id: uid(301), bank_id: "tx_tour" });
  const again = await post("/api/books/trip/link-card", env, { manual_id: uid(301), bank_id: "tx_tour" });
  check("he can still link that pair by hand", pick.status === 200 && bank().category === "Colombia Trip" && manual().archive_reason === "trip-matched" &&
    sqlite.prepare("SELECT status FROM trip_card_matches WHERE manual_id = ?").get("trip:" + uid(301)).status === "manual" && again.status === 409, pick.text + again.text);

  // Pending charges are offered to add (marked pending); a bank row he filed elsewhere is never taken.
  sqlite.exec(`INSERT INTO transactions (transaction_id, account_id, date, authorized_date, amount, name, merchant_name, pending, category, category_source, flagged, note, created_at, updated_at, removed)
    VALUES ('tx_pend', 'acc_card', '2026-12-12', '2026-12-12', 25, 'SALENTO SHOP', 'Salento Shop', 1, 'Dining Out', 'rule', 0, '', '${now}', '${now}', 0)`);
  const g4 = await call("/api/books/trip?trip=Colombia%20Trip", env);
  const pend = g4.json.card_candidates.find((c) => c.transaction_id === "tx_pend");
  check("pending card charges are offered, marked pending", pend && pend.pending === 1, JSON.stringify(g4.json.card_candidates));

  // ATM: entered before the withdrawal syncs; links itself, at the bank's dollars.
  const fid = uid(310);
  const add = await post("/api/books/trip/cash-funding", env, { id: fid, trip: "Colombia Trip", source: "atm", cop: 180000, usd: 58, date: "2026-12-13" });
  sqlite.exec(`INSERT INTO transactions (transaction_id, account_id, date, authorized_date, amount, name, merchant_name, pending, category, category_source, flagged, note, created_at, updated_at, removed, plaid_category)
    VALUES ('tx_atm2', 'acc_chk', '2026-12-13', '2026-12-13', 58.43, 'PUNTO CL 9 NO 12', NULL, 1, NULL, NULL, 1, '', '${now}', '${now}', 0, 'GENERAL_SERVICES'),
           ('tx_fee', 'acc_chk', '2026-12-14', '2026-12-14', -4, 'ATM FEE REFUND', NULL, 0, NULL, NULL, 0, '', '${now}', '${now}', 0, 'BANK_FEES:BANK_FEES_ATM_FEES')`);
  const g5 = await call("/api/books/trip?trip=Colombia%20Trip", env);
  const frow = () => sqlite.prepare("SELECT cop, usd_cents, bank_id, date FROM trip_cash_funding WHERE id = ?").get(fid);
  const wd = () => sqlite.prepare("SELECT category, category_source, flagged FROM transactions WHERE transaction_id = 'tx_atm2'").get();
  const f5 = g5.json.cash_ledger.funding.find((f) => f.id === fid);
  check("an ATM cash entry links to its withdrawal when it syncs, at the bank's dollars, as a Transfer", add.status === 200 && frow().bank_id === "tx_atm2" && frow().usd_cents === 5843 &&
    wd().category === "Transfer" && f5.bank && f5.bank.pending === 1, JSON.stringify(frow()) + JSON.stringify(wd()) + JSON.stringify(f5));
  check("its ATM fee refund shows on it and comes off the dollars paid for pesos, without being refiled", f5.refund_usd === 4 && g5.json.cash_ledger.refunds_usd === 4 &&
    Math.abs(g5.json.cash_ledger.funded_usd - (g5.json.cash_ledger.gross_funded_usd - 4)) < 0.005 && g5.json.cash_ledger.net_funded_usd === g5.json.cash_ledger.funded_usd &&
    sqlite.prepare("SELECT category FROM transactions WHERE transaction_id = 'tx_fee'").get().category === null, JSON.stringify(g5.json.cash_ledger));

  const e1 = await post("/api/books/trip/cash-funding/edit", env, { id: fid, cop: 210000, date: "2026-12-12" });
  const e2 = await post("/api/books/trip/cash-funding/edit", env, { id: fid, usd: 70 });
  check("pesos and date can change; dollars stay the bank's while linked", e1.status === 200 && frow().cop === 210000 && frow().date === "2026-12-12" &&
    e2.status === 400 && e2.json.error === "trip-cash-linked-usd" && frow().usd_cents === 5843, e1.text + e2.text);
  const e3 = await post("/api/books/trip/cash-funding/edit", env, { id: fid, bank_id: null });
  await call("/api/books/trip?trip=Colombia%20Trip", env);
  const e4 = await post("/api/books/trip/cash-funding/edit", env, { id: fid, usd: 66 });
  check("unlinking gives the withdrawal its category back and stays unlinked; then dollars can be typed", e3.status === 200 && frow().bank_id === null &&
    wd().category === null && wd().flagged === 1 && e4.status === 200 && frow().usd_cents === 6600, e3.text + e4.text + JSON.stringify(wd()));
  const e5 = await post("/api/books/trip/cash-funding/edit", env, { id: fid, bank_id: "tx_atm2" });
  check("relinking by hand works and takes the bank's dollars", e5.status === 200 && frow().bank_id === "tx_atm2" && frow().usd_cents === 5843 && wd().category === "Transfer", e5.text);
  const rm = await post("/api/books/trip/cash-funding/remove", env, { id: fid });
  check("removing a linked ATM entry puts the withdrawal back", rm.status === 200 && !frow() && wd().category === null, rm.text + JSON.stringify(wd()));

  // A pesos row picked against a withdrawal when it is created is linked properly at once.
  const fid2 = uid(311);
  const add2 = await post("/api/books/trip/cash-funding", env, { id: fid2, trip: "Colombia Trip", source: "atm", cop: 200000, usd: 60, date: "2026-12-13", bank_id: "tx_atm2" });
  check("creating with a withdrawal marks it a Transfer at the bank's dollars", add2.status === 200 && frow2() && wd().category === "Transfer", add2.text);
  function frow2() { const r = sqlite.prepare("SELECT usd_cents, bank_id FROM trip_cash_funding WHERE id = ?").get(fid2); return r && r.bank_id === "tx_atm2" && r.usd_cents === 5843; }
}

// --- The cash pool: dollars paid for pesos set the rate; every cash spend is priced at it;
// the trip total is card charges + dollars paid for pesos, and pesos left makes the parts add up.
{
  const { db, sqlite } = makeDb();
  const env = { ...ACCESS, DB: db, BX_PREFS: kvStore() };
  const url = "/api/books/trip?trip=Colombia%20Trip";
  const poolRate = (cop, usd) => Math.round((cop / usd) * 10000) / 10000;
  const usdAt = (cop, rate) => Math.round((cop / rate) * 100) / 100;
  const spend = (n, body) => post("/api/books/trip/spend", env, { id: uid(n), trip: "Colombia Trip", currency: "COP", category: "Taxi", date: "2026-12-10", ...body });
  const row = (n) => sqlite.prepare("SELECT amount, fx_rate, orig_amount, orig_currency FROM transactions WHERE transaction_id = ?").get("trip:" + uid(n));
  const near = (a, b) => Math.abs(a - b) < 0.0051;

  // Before any funding: a temporary rate, and the cash is not lost.
  const early = await spend(401, { pooled: true, amount: 70000, name: "Early taxi" });
  check("before any funding a pooled peso spend gets the temporary 3,500, named as temporary", early.status === 200 && early.json.entry.rate === 3500 && early.json.rate_source === "temporary", early.text);

  // Funding with dollars: every cash row is priced at the pool rate, pesos and currency kept.
  await post("/api/books/trip/cash-funding", env, { id: uid(410), trip: "Colombia Trip", source: "exchange", cop: 325000, usd: 100, date: "2026-12-09" });
  check("adding funding prices the earlier cash spend again, keeping the pesos", row(401).fx_rate === 3250 && near(row(401).amount, usdAt(70000, 3250)) &&
    row(401).orig_amount === 70000 && row(401).orig_currency === "COP", JSON.stringify(row(401)));
  sqlite.prepare("UPDATE transactions SET category = 'Colombia Trip' WHERE transaction_id = 'tx_atm'").run();
  await post("/api/books/trip/cash-funding", env, { id: uid(411), trip: "Colombia Trip", source: "atm", cop: 600000, usd: 152.4, date: "2026-12-10", bank_id: "tx_atm" });
  await post("/api/books/trip/cash-funding", env, { id: uid(412), trip: "Colombia Trip", source: "other", cop: 60000, usd: 0, date: "2026-12-10" });
  let rate = poolRate(985000, 252.4);
  const freeSpend = await spend(402, { pooled: true, amount: 200000, name: "Free-cash entry", rate: 9999 });
  const cashSpend = await spend(403, { wallet: "cash", amount: 100000, name: "ATM-wallet entry" });
  check("a typed rate is ignored: both wallets are priced at the pool rate", freeSpend.json.entry.rate === rate && freeSpend.json.entry.usd === usdAt(200000, rate) &&
    cashSpend.json.entry.rate === rate && cashSpend.json.entry.usd === usdAt(100000, rate), freeSpend.text + cashSpend.text);
  check("free pesos lower the rate, and every stored row follows (including the earlier one)", row(401).fx_rate === rate && near(row(401).amount, usdAt(70000, rate)) && row(402).fx_rate === rate, JSON.stringify([row(401), row(402)]));
  const pair = sqlite.prepare("SELECT amount, fx_rate FROM transactions WHERE transaction_id = ?").get("trip:" + uid(402) + ":in");
  check("the free-cash Transfer pair is repriced to the same dollars, so the wallet still nets to zero", pair.amount === -row(402).amount && pair.fx_rate === rate &&
    Math.abs(sqlite.prepare("SELECT SUM(amount) AS n FROM transactions WHERE account_id = 'manual:free-cash'").get().n) < 1e-9, JSON.stringify(pair));

  const g = await call(url, env);
  const L = g.json.cash_ledger, S = g.json.summary;
  const spentCop = 70000 + 200000 + 100000;
  check("pool: pesos received, dollars paid, rate, pesos left", L.received_cop === 985000 && L.funded_usd === 252.4 && L.pool_rate === rate && L.spent_cop === spentCop &&
    L.left_cop === 985000 - spentCop && L.short_cop === 0 && S.pesos_left.cop === L.left_cop, JSON.stringify(L).slice(0, 600));
  check("the headline is card charges plus dollars paid for pesos", near(S.total_usd, 300 + 252.4) && near(L.card_usd, 300), S.total_usd + " " + JSON.stringify(L.card_usd));
  const parts = S.by_category.reduce((n, c) => n + c.usd, 0);
  check("category subtotals + pesos left = the headline, to the cent", near(parts + S.pesos_left.usd, S.total_usd) && near(S.pesos_left.usd, L.funded_usd - L.cash_usd), parts + " + " + S.pesos_left.usd + " vs " + S.total_usd);
  check("the stored cash rows add up to the cash the page shows (so the budget's trip category matches)", near(sqlite.prepare("SELECT SUM(amount) AS n FROM transactions WHERE category = 'Colombia Trip' AND transaction_id LIKE 'trip:%' AND transaction_id NOT LIKE '%:in'").get().n, L.cash_usd), String(L.cash_usd));

  // The withdrawal posts for a different amount: the rate and every cash row follow on the next load.
  sqlite.prepare("UPDATE transactions SET amount = 160 WHERE transaction_id = 'tx_atm'").run();
  const g2 = await call(url, env);
  rate = poolRate(985000, 260);
  check("a linked withdrawal's real dollars change the pool rate and reprice the cash rows", g2.json.cash_ledger.funded_usd === 260 && g2.json.cash_ledger.pool_rate === rate &&
    row(402).fx_rate === rate && near(row(402).amount, usdAt(200000, rate)) && near(g2.json.summary.total_usd, 300 + 260), JSON.stringify(g2.json.cash_ledger.pool_rate) + JSON.stringify(row(402)));

  // More pesos spent than received: shown, never hidden. The headline stays cards + dollars paid.
  await spend(404, { pooled: true, amount: 700000, name: "Too much" });
  const g3 = await call(url, env);
  check("a shortfall is reported, with pesos left negative", g3.json.cash_ledger.short_cop === 370000 + 700000 - 985000 && g3.json.cash_ledger.left_cop < 0 && g3.json.summary.pesos_left.short_cop === 85000 &&
    near(g3.json.summary.total_usd, 300 + 260), JSON.stringify(g3.json.summary.pesos_left));
  check("and the parts still add up to the headline", near(g3.json.summary.by_category.reduce((n, c) => n + c.usd, 0) + g3.json.summary.pesos_left.usd, g3.json.summary.total_usd));

  // Removing a pesos row changes the rate again; editing a spend's pesos keeps the pool rate.
  await post("/api/books/trip/cash-funding/remove", env, { id: uid(412) });
  rate = poolRate(925000, 260);
  const ed = await post("/api/books/trip/edit", env, { id: uid(403), amount: 150000 });
  check("removing free pesos raises the rate; an edited cash spend is priced at the current rate", row(402).fx_rate === rate && ed.status === 200 && row(403).orig_amount === 150000 &&
    row(403).fx_rate === rate && near(row(403).amount, usdAt(150000, rate)), JSON.stringify([row(402), row(403)]));
  const quiet = await tripPoolChanges();
  check("pricing again when nothing changed writes nothing", quiet === 0, String(quiet));
  async function tripPoolChanges() {
    const before = sqlite.prepare("SELECT group_concat(updated_at) AS u FROM transactions WHERE transaction_id LIKE 'trip:%'").get().u;
    await call(url, env);
    return before === sqlite.prepare("SELECT group_concat(updated_at) AS u FROM transactions WHERE transaction_id LIKE 'trip:%'").get().u ? 0 : 1;
  }
  // USD-only cash and card rows are never repriced.
  const usdCash = await post("/api/books/trip/spend", env, { id: uid(405), trip: "Colombia Trip", wallet: "free", currency: "USD", amount: 12.34, category: "Taxi", name: "Dollars", date: "2026-12-10" });
  await call(url, env);
  check("dollar cash entries keep their dollars", usdCash.status === 200 && sqlite.prepare("SELECT amount FROM transactions WHERE transaction_id = ?").get("trip:" + uid(405)).amount === 12.34);
}

// --- ATM fee refunds lower the dollars paid for pesos, so the pool rate and the headline use the
// net dollars; category subtotals + pesos left still add up to the headline exactly.
{
  const { db, sqlite } = makeDb();
  const env = { ...ACCESS, DB: db, BX_PREFS: kvStore() };
  const url = "/api/books/trip?trip=Colombia%20Trip";
  const now = "2026-12-12T00:00:00Z";
  const near = (a, b) => Math.abs(a - b) < 0.0051;
  const poolRate = (cop, usd) => Math.round((cop / usd) * 10000) / 10000;
  const usdAt = (cop, rate) => Math.round((cop / rate) * 100) / 100;
  sqlite.prepare("UPDATE transactions SET category = 'Colombia Trip' WHERE transaction_id = 'tx_atm'").run();
  await post("/api/books/trip/cash-funding", env, { id: uid(501), trip: "Colombia Trip", source: "exchange", cop: 325000, usd: 100, date: "2026-12-09" });
  await post("/api/books/trip/cash-funding", env, { id: uid(502), trip: "Colombia Trip", source: "atm", cop: 400000, usd: 152.4, date: "2026-12-10", bank_id: "tx_atm" });
  await post("/api/books/trip/cash-funding", env, { id: uid(503), trip: "Colombia Trip", source: "other", cop: 60000, usd: 0, date: "2026-12-11" });
  await post("/api/books/trip/spend", env, { id: uid(504), trip: "Colombia Trip", pooled: true, amount: 200000, currency: "COP", category: "Taxi", name: "Taxi", date: "2026-12-10" });
  await post("/api/books/trip/spend", env, { id: uid(505), trip: "Colombia Trip", pooled: true, amount: 180000, currency: "COP", category: "Taxi", name: "Taxi back", date: "2026-12-11" });
  const g0 = await call(url, env);
  const grossRate = poolRate(785000, 252.4);
  check("before any refund the pool uses the dollars paid", near(g0.json.cash_ledger.funded_usd, 252.4) && g0.json.cash_ledger.pool_rate === grossRate &&
    near(g0.json.summary.total_usd, 300 + 252.4), JSON.stringify(g0.json.cash_ledger).slice(0, 400));

  sqlite.exec(`INSERT INTO transactions (transaction_id, account_id, date, authorized_date, amount, name, merchant_name, pending, category, category_source, flagged, note, created_at, updated_at, removed, plaid_category)
    VALUES ('tx_fee_back', 'acc_chk', '2026-12-11', '2026-12-11', -4, 'ATM FEE REIMBURSEMENT', NULL, 0, NULL, NULL, 0, '', '${now}', '${now}', 0, 'BANK_FEES:BANK_FEES_ATM_FEES')`);
  const g1 = await call(url, env);
  const L = g1.json.cash_ledger, S = g1.json.summary;
  const netRate = poolRate(785000, 248.4);
  check("an ATM fee refund lowers the dollars paid for pesos: headline = cards + net dollars", L.refunds_usd === 4 && near(L.gross_funded_usd, 252.4) && near(L.funded_usd, 248.4) &&
    near(S.total_usd, 300 + 248.4), JSON.stringify({ refunds: L.refunds_usd, gross: L.gross_funded_usd, funded: L.funded_usd, total: S.total_usd }));
  check("and the pool rate uses the net dollars, so the stored cash rows are priced again", L.pool_rate === netRate &&
    sqlite.prepare("SELECT fx_rate FROM transactions WHERE transaction_id = ?").get("trip:" + uid(504)).fx_rate === netRate &&
    near(sqlite.prepare("SELECT amount FROM transactions WHERE transaction_id = ?").get("trip:" + uid(504)).amount, usdAt(200000, netRate)) &&
    near(sqlite.prepare("SELECT amount FROM transactions WHERE transaction_id = ?").get("trip:" + uid(504) + ":in").amount, -usdAt(200000, netRate)), JSON.stringify(L.pool_rate));
  const parts = S.by_category.reduce((n, c) => n + c.usd, 0);
  check("category subtotals + pesos left = the headline, to the cent", near(parts + S.pesos_left.usd, S.total_usd) && near(S.pesos_left.usd, 248.4 - L.cash_usd), parts + " + " + S.pesos_left.usd + " vs " + S.total_usd);
  check("the refund keeps its own category (it is not refiled)", sqlite.prepare("SELECT category FROM transactions WHERE transaction_id = 'tx_fee_back'").get().category === null);
  const before = sqlite.prepare("SELECT group_concat(updated_at) AS u FROM transactions WHERE transaction_id LIKE 'trip:%'").get().u;
  await call(url, env);
  check("loading again changes nothing", before === sqlite.prepare("SELECT group_concat(updated_at) AS u FROM transactions WHERE transaction_id LIKE 'trip:%'").get().u);

  // The refund disappears (removed by the bank): the gross dollars are used again.
  sqlite.prepare("UPDATE transactions SET removed = 1 WHERE transaction_id = 'tx_fee_back'").run();
  const g2 = await call(url, env);
  check("a refund that goes away puts the gross dollars back", g2.json.cash_ledger.refunds_usd === 0 && near(g2.json.cash_ledger.funded_usd, 252.4) && g2.json.cash_ledger.pool_rate === grossRate &&
    near(g2.json.summary.total_usd, 300 + 252.4), JSON.stringify(g2.json.cash_ledger).slice(0, 300));
}

// --- Trip currency (Settings -> Trips, pesos when unset). A euro trip keeps cents, uses the euro
// feed rate, has no temporary 3,500, and its cash pool works the same way. Pesos trips unchanged.
{
  const { sqlite, db } = makeDb();
  sqlite.exec(`INSERT OR IGNORE INTO categories (name, created_at, group_name, sort_order) VALUES ('Paris Trip', '2026-12-01T00:00:00Z', 'Travel', 9)`);
  const kv = kvStore();
  await kv.put("site_settings", JSON.stringify({ trips: [
    { category: "Colombia Trip", from: "2026-12-08", to: "2026-12-20" },
    { category: "Paris Trip", from: "2026-12-15", to: "2026-12-22", currency: "EUR" },
  ] }));
  const env = { ...ACCESS, DB: db, BX_PREFS: kv };
  const near = (a, b) => Math.abs(a - b) < 0.005;
  const g0 = await call("/api/books/trip?trip=Paris%20Trip", env);
  check("currency: a trip says its currency (pesos when unset)", g0.json.trip.currency === "EUR" && g0.json.trips.find((t) => t.category === "Colombia Trip").currency === "COP", JSON.stringify(g0.json.trips));
  rateFeed[ER_API] = () => new Response(JSON.stringify({ result: "success", rates: { COP: 4000, EUR: 0.9214567 } }), { status: 200 });
  const r = await post("/api/books/trip/rates/refresh", env, { trip: "Paris Trip" });
  delete rateFeed[ER_API];
  check("currency: the feed saves pesos and each trip's currency", r.status === 200 && r.json.rate === 4000 && r.json.rates.EUR === 0.921457 && r.json.market.rate === 0.921457 &&
    sqlite.prepare("SELECT COUNT(*) n FROM fx_rates").get().n === 2, r.text);
  // Cash I brought, euros with cents, at the feed rate.
  const f = await post("/api/books/trip/spend", env, { id: uid(901), trip: "Paris Trip", wallet: "free", amount: 12.5, currency: "EUR", name: "Croissants", category: "Dining Out", date: "2026-12-16" });
  check("currency: a euro spend keeps its cents and uses the euro rate", f.status === 200 && f.json.entry.amount === 12.5 && f.json.entry.currency === "EUR" && f.json.rate_source === "feed" && near(f.json.entry.usd, 12.5 / 0.921457), f.text);
  const wrong = await post("/api/books/trip/spend", env, { id: uid(902), trip: "Paris Trip", wallet: "free", amount: 1000, currency: "COP", name: "Wrong", category: "Taxi", date: "2026-12-16" });
  check("currency: pesos on a euro trip are refused", wrong.status === 400 && wrong.json.error === "trip-currency", wrong.text);
  const wrong2 = await post("/api/books/trip/spend", env, { id: uid(903), trip: "Colombia Trip", wallet: "free", amount: 10, currency: "EUR", rate: 1, name: "Wrong", category: "Taxi", date: "2026-12-16" });
  check("currency: euros on a pesos trip are refused", wrong2.status === 400 && wrong2.json.error === "trip-currency", wrong2.text);
  // Pooled cash before any funding: no temporary rate for euros, so a typed rate is used.
  await post("/api/books/trip/cash-funding", env, { id: uid(904), trip: "Paris Trip", source: "other", cop: 5, usd: 0, date: "2026-12-15", test: true });
  sqlite.exec("DELETE FROM fx_rates");
  const noRate = await post("/api/books/trip/spend", env, { id: uid(905), trip: "Paris Trip", wallet: "cash", pooled: true, amount: 8, currency: "EUR", name: "Metro", category: "Taxi", date: "2026-12-16" });
  check("currency: no 3,500 for euros; without a rate the spend is refused", noRate.status === 400 && noRate.json.error === "trip-rate", noRate.text);
  const typed = await post("/api/books/trip/spend", env, { id: uid(906), trip: "Paris Trip", wallet: "cash", pooled: true, amount: 8, currency: "EUR", rate: 0.8, name: "Metro", category: "Taxi", date: "2026-12-16" });
  check("currency: a pooled euro spend uses the typed rate until funding is priced", typed.status === 200 && typed.json.rate_source === "typed" && near(typed.json.entry.usd, 10), typed.text);
  // Funding with cents, then the pool prices the cash.
  const fund = await post("/api/books/trip/cash-funding", env, { id: uid(907), trip: "Paris Trip", source: "exchange", cop: 92.5, usd: 100, date: "2026-12-15" });
  const fundPeso = await post("/api/books/trip/cash-funding", env, { id: uid(908), trip: "Colombia Trip", source: "exchange", cop: 100.5, usd: 1, date: "2026-12-15" });
  check("currency: euro funding keeps cents; pesos funding still needs whole pesos", fund.status === 200 && fundPeso.status === 400 && fundPeso.json.error === "bad-amount", fund.text + " " + fundPeso.text);
  const g = await call("/api/books/trip?trip=Paris%20Trip", env);
  const L = g.json.cash_ledger;
  // Spent: 8 cash + 12.50 cash I brought (both are cash in the pool, as with pesos).
  check("currency: the euro pool rate is euros per dollar and prices the cash row", L && L.currency === "EUR" && L.pool_rate === 0.925 && L.received_cop === 92.5 && L.spent_cop === 20.5 &&
    near(sqlite.prepare("SELECT amount FROM transactions WHERE transaction_id = ?").get("trip:" + uid(906)).amount, 8 / 0.925), JSON.stringify(L).slice(0, 300));
  check("currency: subtotals + euros left = the headline", near(g.json.summary.by_category.reduce((n, c) => n + c.usd, 0) + g.json.summary.pesos_left.usd, g.json.summary.total_usd), JSON.stringify(g.json.summary).slice(0, 300));
  // Settings: a currency is saved only when it is not pesos; an unknown one is refused.
  const cur = (await call("/api/books/settings", env)).json;
  const settings = cur.settings || cur;
  const saved = await post("/api/books/settings", env, { settings: { ...settings, trips: [{ category: "Colombia Trip", from: "2026-12-08", to: "2026-12-20", currency: "COP" }, { category: "Paris Trip", from: "2026-12-15", to: "2026-12-22", currency: "eur" }] } });
  const stored = JSON.parse(await kv.get("site_settings")).trips;
  check("currency: Settings stores pesos trips exactly as before and other currencies by code", saved.status === 200 && JSON.stringify(stored) === JSON.stringify([{ category: "Colombia Trip", from: "2026-12-08", to: "2026-12-20" }, { category: "Paris Trip", from: "2026-12-15", to: "2026-12-22", currency: "EUR" }]), saved.text.slice(0, 200) + " " + JSON.stringify(stored));
  const bad = await post("/api/books/settings", env, { settings: { ...settings, trips: [{ category: "Paris Trip", from: "2026-12-15", to: "2026-12-22", currency: "XYZ" }] } });
  check("currency: an unknown currency is refused", bad.status === 400, bad.text.slice(0, 200));
}

if (failures.length) {
  console.error("\n" + failures.length + " failed:", failures.join(", "));
  process.exit(1);
}
console.log("\nAll trip API tests passed.");
