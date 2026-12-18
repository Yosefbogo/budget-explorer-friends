// ---------------------------------------------------------------------------
// TRIP MODE (/budget/trip). Cash spending typed in on the phone while traveling.
// Spliced into worker_head.js by cf/build.py, after books_api.js, so it uses the
// helpers there (requireBooksUser, readJsonBody, dbAll, ...). Every name here starts
// with "trip" so it cannot clash with the other spliced files.
//
// How the money works (also in MONEY_RULES.md, "Trip cash"):
//   - A cash spend is one row on a wallet account: amount = dollars (Plaid sign,
//     positive = money out), category = the trip's category (Settings -> Trips), so it
//     stays out of monthly totals exactly like card charges filed to the trip.
//     name / merchant_name = the name typed in step 2; trip_cat = the category picked in
//     step 3; orig_amount / orig_currency / fx_rate keep the pesos and the rate used;
//     trip_days spreads a multi-day cost (a hotel) over the dashboard's days.
//   - ATM cash ("Cash (trip)", manual:trip-cash): a top-up is a Transfer INTO the wallet
//     (amount = -dollars out of the bank, orig_amount = -pesos received). The bank's ATM
//     row can be marked Transfer from the page; trip_atm_links keeps its category from
//     before so Undo puts it back. The wallet's rate is pesos received / dollars out.
//   - Free cash ("Free cash", manual:free-cash): money that was never in net worth. Each
//     spend writes the spend row plus a matching "Free cash used" Transfer in on the same
//     wallet, so the wallet always sums to zero.
//   - Cash pool (shared/trip_matching.js, tripMatchPool*): a trip's pesos cost what its
//     trip_cash_funding rows say (a row linked to a withdrawal costs the withdrawal's real
//     dollars). Pool rate = pesos received / dollars paid. Every cash spend (the two wallets) is
//     worth pesos / pool rate, stored on its row (amount, fx_rate) and repriced whenever funding or
//     cash rows change, so the Colombia-style trip category in the budget matches this page. The
//     trip total = card charges + dollars paid for pesos; "pesos left" is the unspent part.
//   - Test mode: entries carry trip_test = 1 and are saved archived (reason 'trip-test'),
//     so every total, list, digest and Live summary already leaves them out. The page shows
//     them only while Test is on, and they can be deleted one by one or all at once.
//   - Delete is a real delete, allowed only for rows this file made: "trip:" ids on the two
//     wallet accounts with source 'manual'. Bank rows are never deleted; the only change to
//     one is "mark ATM as Transfer", which can be undone.
//   - Every write uses an id made by the phone ("trip:" + id), so a retry after a lost
//     connection finds the row it already saved instead of saving it twice.
// The bot never touches these rows: it writes only rows with Plaid ids on Plaid accounts,
// and rules / AI filing only touch rows with no category.

const TRIP_CASH_ACCOUNT = "manual:trip-cash";
const TRIP_FREE_ACCOUNT = "manual:free-cash";
// Typed card charges sit here until the bank's row syncs and they match (shared/trip_matching.js).
const TRIP_CARD_ACCOUNT = TRIP_MATCH_CARD_ACCOUNT;
const TRIP_WALLETS = { cash: TRIP_CASH_ACCOUNT, free: TRIP_FREE_ACCOUNT, card: TRIP_CARD_ACCOUNT };
const TRIP_COLUMNS = ["orig_amount", "orig_currency", "fx_rate", "trip_cat", "trip_test", "trip_days", "archived", "archived_at", "archive_reason", "source", "iso_currency"];
const TRIP_FREE_KEY = "trip_free_cash";
const TRIP_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
// A trip's local currency: Settings -> Trips (currency), pesos when unset. Amounts in a currency
// without cents (pesos, yen, ...) are whole numbers; the rest keep 2 decimals. The DB columns and
// API fields still say "cop" (trip_cash_funding.cop, left_cop, ...): they hold the trip's own
// currency, which for every trip saved before this was pesos.
const TRIP_LOCAL_CURRENCIES = ["COP", "EUR", "GBP", "MXN", "CAD", "ILS", "JPY", "CHF", "AUD", "BRL", "PEN", "ARS", "CLP", "DOP", "CRC", "THB", "INR", "TRY", "KRW", "VND", "IDR", "MAD", "ZAR", "NZD", "SEK", "NOK", "DKK", "PLN", "CZK", "HUF", "ISK", "AED", "EGP", "PHP", "TWD", "SGD", "HKD", "CNY"];
const TRIP_WHOLE = ["COP", "JPY", "CLP", "KRW", "VND", "IDR", "ISK", "HUF", "TWD"];
function tripCur(trip) {
  const c = trip && typeof trip.currency === "string" ? trip.currency.toUpperCase() : "";
  return TRIP_LOCAL_CURRENCIES.includes(c) ? c : "COP";
}
function tripWhole(cur) {
  return TRIP_WHOLE.includes(cur);
}
function tripRoundLocal(n, cur) {
  return tripWhole(cur) ? Math.round(n) : tripRound2(n);
}
function tripLocalAmountOk(n, cur) {
  return typeof n === "number" && Number.isFinite(n) && (tripWhole(cur) ? Number.isInteger(n) : Math.abs(n * 100 - Math.round(n * 100)) < 1e-6);
}
// Local units per dollar: 2 decimals for big rates (pesos: unchanged), 6 for small ones (euros).
function tripRateRound(r) {
  return r >= 100 ? Math.round(r * 100) / 100 : Math.round(r * 1e6) / 1e6;
}
// The currencies a spend may use on this trip: its own, or dollars.
function tripCurrencies(trip) {
  return [tripCur(trip), "USD"];
}
const TRIP_RECENT = 60;
// Only until a trip has funding with dollars: then the pool rate prices every cash spend.
// Pesos only: a trip in another currency has no made-up rate (it uses the daily feed or a typed one).
const TRIP_COP_TEMPORARY = TRIP_MATCH_TEMP_RATE;
function tripTempRate(cur) {
  return cur === "COP" ? TRIP_COP_TEMPORARY : null;
}
const TRIP_CASH_SOURCES = ["exchange", "atm", "other"];
const TRIP_MAX_DAYS = 60;
const TRIP_ADJUST = "Cash count adjustment";
const TRIP_RATE_SOURCES = [
  { name: "open.er-api.com", url: "https://open.er-api.com/v6/latest/USD", pick: (j, cur) => j && j.result === "success" && j.rates && j.rates[cur] },
  { name: "fawazahmed0/currency-api", url: "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json", pick: (j, cur) => j && j.usd && j.usd[cur.toLowerCase()] },
];
const tripReadyCache = new WeakMap();

function tripRound2(n) {
  return Math.round(n * 100) / 100;
}

// Are migrations 0015 and 0016 in? Probed directly and remembered once true, so a migration
// applied while the Worker is warm counts.
async function tripReady(db) {
  if (tripReadyCache.get(db) === true) return true;
  try {
    const cols = new Set((await dbAll(db, "SELECT name FROM pragma_table_info('transactions')")).map((r) => r.name));
    const accts = await dbAll(db, "SELECT account_id FROM accounts WHERE account_id IN (?, ?)", [TRIP_CASH_ACCOUNT, TRIP_FREE_ACCOUNT]);
    const tables = new Set((await dbAll(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('trip_atm_links', 'fx_rates')")).map((r) => r.name));
    const ok = TRIP_COLUMNS.every((c) => cols.has(c)) && accts.length === 2 && tables.size === 2;
    if (ok) tripReadyCache.set(db, true);
    return ok;
  } catch (e) {
    return false;
  }
}

function tripNotReady() {
  return jsonRes({ error: "trip-not-ready" }, 503);
}

function tripList() {
  const list = AI_HOUSE && Array.isArray(AI_HOUSE.trips) ? AI_HOUSE.trips : [];
  return list
    .map((t) => ({ category: String((t && t.category) || "").trim(), from: String((t && t.from) || ""), to: String((t && t.to) || ""), currency: tripCur(t) }))
    .filter((t) => t.category);
}

// The trip named (any case), else the one happening today, else the next one, else the last.
function tripPick(name) {
  const trips = tripList();
  if (name) return trips.find((t) => normCat(t.category) === normCat(name)) || null;
  const today = todayET();
  return trips.find((t) => t.from <= today && today <= t.to)
    || trips.filter((t) => t.from > today).sort((a, b) => (a.from < b.from ? -1 : 1))[0]
    || trips.slice().sort((a, b) => (a.to < b.to ? 1 : -1))[0]
    || null;
}

// Bank rows that count anywhere on the site.
const TRIP_COUNTED = "t.removed = 0 AND COALESCE(t.archived, 0) = 0 AND t.replaced_by IS NULL";
// Trip Mode's own rows for one mode: real entries (counted) or Test mode entries.
function tripScope(test) {
  return test
    ? "t.removed = 0 AND t.trip_test = 1"
    : TRIP_COUNTED + " AND COALESCE(t.trip_test, 0) = 0";
}
const TRIP_OWN = "transaction_id LIKE 'trip:%' AND account_id IN ('" + TRIP_CASH_ACCOUNT + "', '" + TRIP_FREE_ACCOUNT + "', '" + TRIP_CARD_ACCOUNT + "') AND source = 'manual'";

// Is migration 0018 in (typed card charges, matching, "not this one")? Remembered once true.
const tripCardReadyCache = new WeakMap();
async function tripCardReady(db) {
  if (tripCardReadyCache.get(db) === true) return true;
  const ok = await tripMatchSchema(db);
  if (ok) tripCardReadyCache.set(db, true);
  return ok;
}
// Before 0018, ATM links still work (0016/0017): leave out the statements that need its tables.
function tripMatchUsable(statements, ready) {
  return ready ? statements : statements.filter((st) => !/trip_match_rejects|trip_card_matches/.test(st.sql));
}

function tripFreeKey(test) {
  return TRIP_FREE_KEY + (test ? "_test" : "");
}

async function tripFreeStart(env, test, cur) {
  const kv = env.BX_PREFS;
  if (!kv) return null;
  try {
    const v = JSON.parse((await kv.get(tripFreeKey(test))) || "null");
    if (v && Number.isFinite(Number(v.amount)) && (v.currency === "USD" || v.currency === (cur || "COP")) && typeof v.set_at === "string") {
      return { amount: Number(v.amount), currency: v.currency, set_at: v.set_at };
    }
  } catch (e) {}
  return null;
}

function tripEntry(row) {
  return {
    id: String(row.transaction_id || "").replace(/^trip:/, ""),
    kind: row.account_id === TRIP_CASH_ACCOUNT && normCat(row.category) === "transfer" ? "topup" : "spend",
    wallet: row.account_id === TRIP_FREE_ACCOUNT ? "free" : row.account_id === TRIP_CARD_ACCOUNT ? "card" : "cash",
    date: row.date || null,
    usd: row.amount == null ? null : Number(row.amount),
    amount: row.orig_amount == null ? null : Number(row.orig_amount),
    currency: row.orig_currency || "USD",
    rate: row.fx_rate == null ? null : Number(row.fx_rate),
    name: row.merchant_name || row.name || "",
    category: row.trip_cat || "",
    trip: row.category || "",
    note: row.note || "",
    days: Number(row.trip_days) > 1 ? Number(row.trip_days) : 1,
    test: row.trip_test ? 1 : 0,
    created_at: row.created_at || null,
  };
}

const TRIP_ROW_COLS = `t.transaction_id, t.account_id, t.date, t.amount, t.orig_amount, t.orig_currency, t.fx_rate,
  t.trip_cat, t.category, t.note, t.name, t.merchant_name, t.trip_days, t.trip_test, t.created_at, t.authorized_date`;

// A bank (card) row filed under a trip, as the Trip page lists it. category is its trip
// subcategory (trip_cat), which the owner can set from the Trip page like a cash entry's.
function tripCardEntry(row) {
  // Dated by when it really happened (Plaid's authorized date), like the per-day chart.
  return { id: row.transaction_id, kind: "card", date: row.authorized_date || row.date, name: row.trip_title || row.merchant_name || row.name || "Card transaction",
    usd: Number(row.amount), amount: Number(row.amount), currency: "USD", rate: null,
    category: row.trip_cat || "", trip: row.category, note: row.note || "", created_at: row.created_at };
}

async function tripMarket(db, cur) {
  const row = await dbFirst(db, "SELECT rate, day, source, fetched_at FROM fx_rates WHERE base = 'USD' AND quote = ? ORDER BY day DESC LIMIT 1", [cur || "COP"]);
  if (!row) return null;
  return { rate: Number(row.rate), day: row.day, source: row.source || "", fetched_at: row.fetched_at || null, stale: row.day < todayET() };
}

async function tripWallets(env, test, cur) {
  cur = cur || "COP";
  const db = env.DB;
  const rows = await dbAll(db, `SELECT t.account_id AS account_id, COALESCE(t.orig_currency, 'USD') AS cur,
      SUM(t.amount) AS usd, SUM(COALESCE(t.orig_amount, t.amount)) AS orig,
      SUM(CASE WHEN lower(t.category) = 'transfer' AND t.amount < 0 AND t.transaction_id NOT LIKE '%:in' THEN -t.amount ELSE 0 END) AS topup_usd,
      SUM(CASE WHEN lower(t.category) = 'transfer' AND t.amount < 0 AND t.transaction_id NOT LIKE '%:in' THEN -COALESCE(t.orig_amount, t.amount) ELSE 0 END) AS topup_orig
    FROM transactions t
    WHERE t.account_id IN (?, ?) AND ${tripScope(test)}
    GROUP BY t.account_id, cur`, [TRIP_CASH_ACCOUNT, TRIP_FREE_ACCOUNT]);
  const cashCop = rows.find((r) => r.account_id === TRIP_CASH_ACCOUNT && r.cur === cur);
  const topUsd = Number(cashCop?.topup_usd) || 0, topCop = Number(cashCop?.topup_orig) || 0;
  const cash = {
    wallet: "cash", account_id: TRIP_CASH_ACCOUNT, name: "Cash (trip)",
    currency: cur,
    cop_left: tripRoundLocal(-(Number(cashCop?.orig) || 0), cur),
    usd_left: tripRound2(-(Number(cashCop?.usd) || 0)),
    rate: topUsd > 0 ? tripRateRound(topCop / topUsd) : null,
    topped_up_cop: tripRoundLocal(topCop, cur),
    topped_up_usd: tripRound2(topUsd),
  };
  const start = await tripFreeStart(env, test, cur);
  let spentSinceStart = 0;
  if (start) {
    const r = await dbFirst(db, `SELECT SUM(t.orig_amount) AS spent FROM transactions t
      WHERE t.account_id = ? AND ${tripScope(test)} AND t.amount > 0 AND t.orig_currency = ? AND t.created_at >= ?`,
    [TRIP_FREE_ACCOUNT, start.currency, start.set_at]);
    spentSinceStart = Number(r?.spent) || 0;
  }
  const freeRows = rows.filter((r) => r.account_id === TRIP_FREE_ACCOUNT);
  const free = {
    wallet: "free", account_id: TRIP_FREE_ACCOUNT, name: "Free cash",
    start: start ? start.amount : null,
    currency: start ? start.currency : cur,
    left: start ? tripRound2(start.amount - spentSinceStart) : null,
    balance_usd: tripRound2(freeRows.reduce((s, r) => s + (Number(r.usd) || 0), 0)), // always 0
  };
  return { cash, free };
}

// The real ATM rate (pesos per dollar over all real top-ups), whatever mode the page is in.
async function tripAtmRate(env, cur) {
  return (await tripWallets(env, false, cur)).cash.rate;
}

// Which pesos-per-dollar rate a spend uses, and why.
//   Cash (trip): the wallet's own ATM rate; before any top-up, the phone's rate, the daily
//                feed, then nothing.
//   Free cash:   the phone's rate, else the daily feed, else the ATM rate.
async function tripRateFor(env, wallet, clientRate, test, cur) {
  const own = wallet === "cash" ? (await tripWallets(env, test, cur)).cash.rate : null;
  if (own) return { rate: own, source: "atm" };
  if (clientRate) return { rate: clientRate, source: "typed" };
  const market = await tripMarket(env.DB, cur);
  if (market && market.rate > 0) return { rate: market.rate, source: "feed" };
  const atm = await tripAtmRate(env, cur);
  if (atm) return { rate: atm, source: "atm" };
  return { rate: null, source: "none" };
}

// Card charges that might be the same purchase as a cash entry: a bank row (not a wallet, not a
// Transfer) within 2 days of when it really happened and about the same dollars (within 4%, at
// least $1). Only for cash spends of $10 or more: below that, every coffee looked like a match.
// Typed card charges are not checked here; they match their bank row on their own.
async function tripDuplicates(db, entries) {
  const spends = entries.filter((e) => e.kind === "spend" && e.wallet !== "card" && e.usd >= 10 && e.date);
  if (!spends.length) return {};
  const ids = spends.map((e) => "trip:" + e.id);
  const out = {};
  for (let i = 0; i < ids.length; i += 80) {
    const rows = await dbAll(db, `SELECT s.transaction_id AS sid, c.transaction_id AS cid, c.date AS date, c.amount AS amount,
        COALESCE(NULLIF(c.merchant_name, ''), c.name, '') AS name
      FROM transactions s JOIN transactions c
        ON c.account_id NOT LIKE 'manual:%' AND c.amount > 0
       AND abs(c.amount - s.amount) <= max(1.0, s.amount * 0.04)
       AND COALESCE(c.authorized_date, c.date) >= date(s.date, '-2 day') AND COALESCE(c.authorized_date, c.date) <= date(s.date, '+2 day')
      WHERE s.transaction_id IN (SELECT value FROM json_each(?)) AND s.account_id <> '${TRIP_CARD_ACCOUNT}'
        AND c.removed = 0 AND COALESCE(c.archived, 0) = 0 AND c.replaced_by IS NULL AND lower(COALESCE(c.category, '')) <> 'transfer'
      ORDER BY abs(c.amount - s.amount) LIMIT 200`, [JSON.stringify(ids.slice(i, i + 80))]);
    for (const r of rows) {
      const k = String(r.sid).replace(/^trip:/, "");
      (out[k] = out[k] || []).push({ transaction_id: r.cid, date: r.date, usd: Number(r.amount), name: r.name });
    }
  }
  return out;
}

function tripDaysBetween(from, to) {
  const out = [];
  let d = from;
  for (let i = 0; i < 120 && d <= to; i++) { out.push(d); d = addDaysIso(d, 1); }
  return out;
}

async function tripCashFundingReady(db) {
  return Boolean(await dbFirst(db, "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'trip_cash_funding'"));
}

async function tripCashLedger(db, trip, test, spentCop, options, cashUsd, market) {
  if (!trip || !(await tripCashFundingReady(db))) return null;
  const funding = await dbAll(db, "SELECT id, source, date, cop, usd_cents, bank_id, created_at FROM trip_cash_funding WHERE trip = ? AND test = ? ORDER BY date DESC, created_at DESC", [trip.category, test ? 1 : 0]);
  if (!test && funding.length === 0 && trip.to < todayET()) return null;
  await tripFundingDetails(db, funding, options);
  const receivedCop = funding.reduce((total, row) => total + Number(row.cop), 0);
  const grossCents = funding.reduce((total, row) => total + Number(row.usd_cents), 0);
  const refunds = tripRound2(funding.reduce((total, row) => total + (row.refund_usd || 0), 0));
  // Dollars paid for pesos, after the ATM fee refunds that came back (owner's decision 2026-12-14).
  const fundedUsd = tripRound2(grossCents / 100 - refunds);
  const poolRate = tripMatchPoolRate(receivedCop, Math.round(fundedUsd * 100));
  const cash = tripRound2(Number(cashUsd) || 0);
  // Pesos left are worth what is left of the dollars paid after the cash spent (priced at the pool
  // rate): category subtotals + pesos left = card charges + dollars paid for pesos, to the cent.
  // Negative when more pesos were spent than received (short_cop says by how many).
  return { funding, received_cop: receivedCop, spent_cop: spentCop, left_cop: receivedCop - spentCop, short_cop: Math.max(0, spentCop - receivedCop),
    funded_usd: fundedUsd, gross_funded_usd: tripRound2(grossCents / 100), refunds_usd: refunds, net_funded_usd: fundedUsd,
    pool_rate: poolRate, rate_is_temp: poolRate == null, currency: tripCur(trip),
    reference_rate: poolRate != null ? poolRate : (tripTempRate(tripCur(trip)) || (market && market.rate > 0 ? market.rate : null)),
    cash_usd: cash, left_usd: poolRate == null ? null : tripRound2(fundedUsd - cash) };
}

// Each ATM row with the withdrawal it is linked to (name, real dollars, still pending?), the fee
// refunds the bank paid back for it (shown, never written: the refund row keeps its own
// category), and close matches to pick from when it is not linked yet.
async function tripFundingDetails(db, funding, options) {
  const ids = funding.map((f) => f.bank_id).filter(Boolean);
  const banks = ids.length ? await dbAll(db, `SELECT transaction_id, account_id, date, authorized_date, amount, name, merchant_name, pending, removed
    FROM transactions WHERE transaction_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)]) : [];
  const byId = new Map(banks.map((b) => [b.transaction_id, b]));
  let credits = [];
  if (banks.length) {
    const accounts = [...new Set(banks.map((b) => b.account_id))];
    const days = banks.map((b) => tripMatchBankDay(b)).sort();
    credits = await dbAll(db, `SELECT t.transaction_id, t.account_id, t.date, t.authorized_date, t.amount, t.name, t.merchant_name, t.plaid_category
      FROM transactions t WHERE t.account_id IN (SELECT value FROM json_each(?)) AND t.amount < 0 AND t.amount >= -20 AND ${TRIP_COUNTED}
        AND COALESCE(t.authorized_date, t.date) >= ? AND COALESCE(t.authorized_date, t.date) <= ?`,
    [JSON.stringify(accounts), tripMatchShift(days[0], -1), tripMatchShift(days[days.length - 1], 5)]);
  }
  const used = new Set();
  for (const f of funding) {
    const b = f.bank_id ? byId.get(f.bank_id) : null;
    f.bank = b ? { transaction_id: b.transaction_id, name: b.merchant_name || b.name || "", usd: Number(b.amount), pending: b.pending ? 1 : 0,
      date: tripMatchBankDay(b), removed: b.removed ? 1 : 0 } : null;
    // A linked row costs what the bank really took (a pending amount can change when it posts).
    if (b && !b.removed && Number(b.amount) > 0) f.usd_cents = Math.round(Number(b.amount) * 100);
    f.refunds = b ? credits.filter((c) => !used.has(c.transaction_id) && tripMatchIsAtmRefund(c, b))
      .map((c) => { used.add(c.transaction_id); return { transaction_id: c.transaction_id, name: c.merchant_name || c.name || "", usd: tripRound2(-Number(c.amount)) }; }) : [];
    f.refund_usd = tripRound2(f.refunds.reduce((total, c) => total + c.usd, 0));
    f.options = (options && options[f.id]) || [];
  }
}

async function postTripCashFunding(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  if (!(await tripCashFundingReady(env.DB))) return tripNotReady();
  const v = got.v;
  const id = tripId(v.id);
  if (!id) return jsonRes({ error: "trip-id" }, 400);
  const trip = typeof v.trip === "string" && v.trip && tripPick(v.trip);
  if (!trip) return jsonRes({ error: "trip-unknown" }, 400);
  const date = isoDate(v.date);
  if (!date) return jsonRes({ error: "bad-date" }, 400);
  if (!TRIP_CASH_SOURCES.includes(v.source)) return jsonRes({ error: "trip-cash-source" }, 400);
  const cop = tripPositive(v.cop, 100000000);
  const usd = typeof v.usd === "number" ? v.usd : NaN;
  if (!tripLocalAmountOk(cop, tripCur(trip)) || !Number.isFinite(usd) || usd < 0 || usd > 100000 || (v.source !== "other" && usd < 0.01)) {
    return jsonRes({ error: "bad-amount" }, 400);
  }
  const bankId = typeof v.bank_id === "string" && v.bank_id ? v.bank_id : null;
  if (bankId && (v.source !== "atm" || v.test === true || !(await tripAtmCandidates(env.DB, trip)).some((row) => row.transaction_id === bankId))) {
    return jsonRes({ error: "trip-cash-bank" }, 400);
  }
  const res = await dbRun(env.DB, "INSERT INTO trip_cash_funding (id, trip, source, date, cop, usd_cents, bank_id, test, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?) ON CONFLICT DO NOTHING",
    [id, trip.category, v.source, date, cop, Math.round(usd * 100), v.test === true ? 1 : 0, isoNow()]);
  if (!Number(res?.meta?.changes) && !(await dbFirst(env.DB, "SELECT id FROM trip_cash_funding WHERE id = ?", [id]))) {
    return jsonRes({ error: "trip-cash-bank-used" }, 409);
  }
  // Picked a withdrawal: link it the same way the matcher does (its real dollars, and the bank
  // row becomes a Transfer with Undo). Before, the link was saved but the withdrawal stayed
  // filed as spending until it was marked again from the ATM screen.
  if (bankId) {
    if (await dbFirst(env.DB, "SELECT id FROM trip_cash_funding WHERE bank_id = ? AND id <> ?", [bankId, id])) return jsonRes({ error: "trip-cash-bank-used" }, 409);
    await tripMatchBatch(env.DB, tripMatchUsable(tripMatchAtmLinkStatements(id, bankId, isoNow()), await tripCardReady(env.DB)));
  }
  await tripMatchPoolReprice(env.DB, { trip: trip.category, test: v.test === true });
  return jsonRes({ ok: true });
}

// POST /api/books/trip/cash-funding/edit  { id, test?, cop?, usd?, date?, bank_id? }
// Change a pesos row: pesos received, date, dollars (only while no withdrawal is linked: a linked
// row always carries the withdrawal's real dollars), or the withdrawal it is linked to
// (bank_id: an id to link or relink, null to unlink; unlinking puts the bank row's category back).
async function postTripEditFunding(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const db = env.DB, v = got.v;
  if (!(await tripCashFundingReady(db))) return tripNotReady();
  const id = tripId(v.id);
  if (!id) return jsonRes({ error: "trip-id" }, 400);
  const test = v.test === true ? 1 : 0;
  const row = await dbFirst(db, "SELECT id, trip, source, date, cop, usd_cents, bank_id FROM trip_cash_funding WHERE id = ? AND test = ?", [id, test]);
  if (!row) return jsonRes({ error: "trip-entry-missing" }, 404);
  const has = (k) => Object.prototype.hasOwnProperty.call(v, k) && v[k] !== undefined;
  const sets = [], binds = [];
  if (has("cop")) {
    const cop = tripPositive(v.cop, 100000000);
    if (!tripLocalAmountOk(cop, tripCur(tripPick(row.trip)))) return jsonRes({ error: "bad-amount" }, 400);
    sets.push("cop = ?"); binds.push(cop);
  }
  if (has("date")) {
    const date = isoDate(v.date);
    if (!date) return jsonRes({ error: "bad-date" }, 400);
    sets.push("date = ?"); binds.push(date);
  }
  const linkTo = has("bank_id") ? (typeof v.bank_id === "string" && v.bank_id ? asId(v.bank_id) : null) : row.bank_id;
  if (has("bank_id") && v.bank_id && !linkTo) return jsonRes({ error: "trip-cash-bank" }, 400);
  const relink = has("bank_id") && linkTo !== row.bank_id;
  if (relink && test) return jsonRes({ error: "trip-test-mode" }, 400);
  if (relink && linkTo) {
    if (row.source !== "atm") return jsonRes({ error: "trip-cash-source" }, 400);
    const trip = tripPick(row.trip);
    if (!trip || !(await tripAtmCandidates(db, trip)).some((c) => c.transaction_id === linkTo)) return jsonRes({ error: "trip-cash-bank" }, 400);
    if (await dbFirst(db, "SELECT id FROM trip_cash_funding WHERE bank_id = ? AND id <> ?", [linkTo, id])) return jsonRes({ error: "trip-cash-bank-used" }, 409);
  }
  if (has("usd")) {
    const usd = typeof v.usd === "number" ? v.usd : NaN;
    if (!Number.isFinite(usd) || usd < 0 || usd > 100000 || (row.source !== "other" && usd < 0.01)) return jsonRes({ error: "bad-amount" }, 400);
    if (linkTo) {
      if (Math.round(usd * 100) !== Number(row.usd_cents) || relink) return jsonRes({ error: "trip-cash-linked-usd" }, 400);
    } else {
      sets.push("usd_cents = ?"); binds.push(Math.round(usd * 100));
    }
  }
  if (!sets.length && !relink) return jsonRes({ error: "bad-input" }, 400);
  const now = isoNow();
  const ready = await tripCardReady(db);
  const statements = [];
  if (sets.length) statements.push({ sql: "UPDATE trip_cash_funding SET " + sets.join(", ") + " WHERE id = ? AND test = ?", binds: [...binds, id, test] });
  if (relink && row.bank_id) statements.push(...tripMatchUsable(tripMatchAtmUnlinkStatements(id, now), ready));
  if (relink && linkTo) statements.push(...tripMatchUsable(tripMatchAtmLinkStatements(id, linkTo, now), ready));
  await tripMatchBatch(db, statements);
  await tripMatchPoolReprice(db, { trip: row.trip, test: Boolean(test) });
  const after = await dbFirst(db, "SELECT id, source, date, cop, usd_cents, bank_id, created_at FROM trip_cash_funding WHERE id = ?", [id]);
  return jsonRes({ ok: true, funding: after });
}

// POST /api/books/trip/link-card  { manual_id, bank_id }
// He picks which bank row a typed card charge is (a close call the matcher left to him, or a
// charge it could not find). Same result as an automatic match, marked 'manual'.
async function postTripLinkCard(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const db = env.DB, v = got.v;
  if (!(await tripCardReady(db))) return tripNotReady();
  if (v.test === true) return jsonRes({ error: "trip-test-mode" }, 400);
  const id = tripId(v.manual_id);
  const bankId = asId(v.bank_id);
  if (!id || !bankId || bankId.startsWith("trip:")) return jsonRes({ error: "bad-input" }, 400);
  const manualId = "trip:" + id;
  if (await dbFirst(db, "SELECT bank_id FROM trip_card_matches WHERE manual_id = ?", [manualId])) return jsonRes({ error: "trip-card-linked" }, 409);
  const manual = await dbFirst(db, `SELECT t.transaction_id FROM transactions t WHERE t.transaction_id = ? AND t.account_id = ? AND t.source = 'manual'
    AND ${TRIP_COUNTED} AND COALESCE(t.trip_test, 0) = 0`, [manualId, TRIP_CARD_ACCOUNT]);
  if (!manual) return jsonRes({ error: "trip-entry-missing" }, 404);
  const bank = await dbFirst(db, `SELECT t.transaction_id FROM transactions t WHERE t.transaction_id = ? AND t.account_id NOT LIKE 'manual:%'
    AND ${TRIP_COUNTED} AND t.amount > 0
    AND t.transaction_id NOT IN (SELECT bank_id FROM trip_card_matches)
    AND t.transaction_id NOT IN (SELECT bank_id FROM trip_cash_funding WHERE bank_id IS NOT NULL)`, [bankId]);
  if (!bank) return jsonRes({ error: "trip-card-taken" }, 409);
  await tripMatchBatch(db, tripMatchCardLinkStatements(manualId, bankId, "manual", null, isoNow()));
  const m = await dbFirst(db, "SELECT bank_id FROM trip_card_matches WHERE manual_id = ? AND bank_id = ?", [manualId, bankId]);
  if (!m) return jsonRes({ error: "trip-card-taken" }, 409);
  return jsonRes({ ok: true, bank_id: bankId });
}

// POST /api/books/trip/unlink-card  { manual_id }  Undo of a card match: the bank row gets back
// what it had, the typed charge counts again, and that pair is never linked automatically again.
async function postTripUnlinkCard(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const db = env.DB, v = got.v;
  if (!(await tripCardReady(db))) return tripNotReady();
  const id = tripId(v.manual_id);
  if (!id) return jsonRes({ error: "trip-id" }, 400);
  const manualId = "trip:" + id;
  if (!(await dbFirst(db, "SELECT bank_id FROM trip_card_matches WHERE manual_id = ?", [manualId]))) return jsonRes({ error: "trip-not-linked" }, 404);
  await tripMatchBatch(db, tripMatchCardUnlinkStatements(manualId, isoNow()));
  return jsonRes({ ok: true });
}

async function postTripRemoveFunding(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  if (!(await tripCashFundingReady(env.DB))) return tripNotReady();
  const id = tripId(got.v.id);
  if (!id) return jsonRes({ error: "trip-id" }, 400);
  // A linked withdrawal gets its category back (it is spending again unless he files it).
  const row = await dbFirst(env.DB, "SELECT trip, bank_id FROM trip_cash_funding WHERE id = ? AND test = ?", [id, got.v.test === true ? 1 : 0]);
  if (row && row.bank_id) await tripMatchBatch(env.DB, tripMatchUsable(tripMatchAtmUnlinkStatements(id, isoNow()), await tripCardReady(env.DB)));
  await dbRun(env.DB, "DELETE FROM trip_cash_funding WHERE id = ? AND test = ?", [id, got.v.test === true ? 1 : 0]);
  if (row) await tripMatchPoolReprice(env.DB, { trip: row.trip, test: got.v.test === true });
  return jsonRes({ ok: true });
}

async function getTrip(req, url, env) {
  const missing = requireDb(env);
  if (missing) return missing;
  const db = env.DB;
  const test = url.searchParams.get("test") === "1";
  const trips = tripList();
  const trip = tripPick(url.searchParams.get("trip") || "");
  const ready = await tripReady(db);
  const settings = typeof siteSettingsNow === "function" ? siteSettingsNow() : {};
  const warnings = [];
  const categories = (await loadCategories(db, warnings))
    .filter((c) => !c.income && !c.internal && !isDefaultInternal(c.name) && !trips.some((t) => normCat(t.category) === normCat(c.name)))
    .map((c) => ({ name: c.name, group: c.group || "" }));
  const base = { ready, test, trips, trip, categories, today: todayET(), trip_mode: settings.trip_mode === true };
  if (!ready) return jsonRes({ ...base, subcategories: [], wallets: null, recent: [], transactions: [], summary: null, atm: [], market: null, dashboard: null, card_candidates: [] });
  base.subcategories = trip ? await tripSubcats(env, trip.category) : [];
  const tripCat = trip ? trip.category : "";
  const cur = tripCur(trip);
  const scope = tripScope(test);
  // Link typed card charges and ATM rows that are clearly matched before reading anything, so
  // the page never shows a charge twice while the bot's next sync is still hours away.
  const cardReady = await tripCardReady(db);
  let matched = null;
  if (cardReady && !test) {
    try { matched = await tripMatchRun(db); } catch (e) { warnings.push("trip-match"); }
  }
  // Cash rows are always priced at the trip's current pool rate before the totals are read (the
  // matcher does it too; this covers Test mode and a database without the card tables).
  if (!matched && (await tripCashFundingReady(db))) {
    try { await tripMatchPoolReprice(db); } catch (e) { warnings.push("trip-pool"); }
  }
  const [recentRows, byCat, cardRows, wallets, atm, market, allRows, transactionRows] = await Promise.all([
    dbAll(db, `SELECT ${TRIP_ROW_COLS} FROM transactions t
      WHERE t.transaction_id LIKE 'trip:%' AND t.transaction_id NOT LIKE '%:in' AND ${scope}
      ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?`, [TRIP_RECENT]),
    dbAll(db, `SELECT COALESCE(NULLIF(t.trip_cat, ''), 'Other') AS cat, SUM(t.amount) AS usd,
        SUM(CASE WHEN t.orig_currency = ? THEN t.orig_amount ELSE 0 END) AS cop, COUNT(*) AS n
      FROM transactions t
      WHERE t.transaction_id LIKE 'trip:%' AND t.transaction_id NOT LIKE '%:in' AND ${scope}
        AND t.account_id <> '${TRIP_CARD_ACCOUNT}' AND lower(trim(t.category)) = lower(trim(?))
      GROUP BY cat ORDER BY usd DESC`, [cur, tripCat]),
    // Card spending per day, by the day it really happened (Plaid's authorized date), typed card
    // charges still waiting for the bank included.
    dbAll(db, `SELECT COALESCE(t.authorized_date, t.date) AS date, SUM(t.amount) AS usd, COUNT(*) AS n FROM transactions t
      WHERE (t.transaction_id NOT LIKE 'trip:%' OR t.account_id = '${TRIP_CARD_ACCOUNT}') AND ${TRIP_COUNTED} AND lower(trim(t.category)) = lower(trim(?))
      GROUP BY COALESCE(t.authorized_date, t.date)`, [tripCat]),
    tripWallets(env, test, cur),
    trip ? tripAtmCandidates(db, trip) : Promise.resolve([]),
    tripMarket(db, cur),
    dbAll(db, `SELECT t.date, t.amount, t.trip_days FROM transactions t
      WHERE t.transaction_id LIKE 'trip:%' AND t.transaction_id NOT LIKE '%:in' AND ${scope}
        AND t.account_id <> '${TRIP_CARD_ACCOUNT}' AND lower(trim(t.category)) = lower(trim(?))`, [tripCat]),
    trip ? dbAll(db, `SELECT ${TRIP_ROW_COLS} FROM transactions t
      WHERE lower(trim(t.category)) = lower(trim(?)) AND t.transaction_id NOT LIKE 'trip:%:in' AND ${scope}
      ORDER BY t.date DESC, t.created_at DESC, t.rowid DESC`, [tripCat]) : Promise.resolve([]),
  ]);
  const recent = recentRows.map(tripEntry);
  const dupes = await tripDuplicates(db, recent);
  for (const e of recent) e.duplicates = dupes[e.id] || [];
  const transactions = transactionRows.map((row) => {
    if (!row.transaction_id.startsWith("trip:")) return tripCardEntry(row);
    const entry = tripEntry(row);
    return { ...entry, duplicates: dupes[entry.id] || [] };
  });
  if (cardReady) await tripCardDetails(db, [...recent, ...transactions], matched ? matched.card_options : {});
  const cash = byCat.reduce((s, r) => s + (Number(r.usd) || 0), 0);
  const cardsUsd = cardRows.reduce((s, r) => s + (Number(r.usd) || 0), 0);
  const cardsCount = cardRows.reduce((s, r) => s + (Number(r.n) || 0), 0);
  const summary = {
    trip: tripCat,
    by_category: byCat.map((r) => ({ category: r.cat, usd: tripRound2(Number(r.usd) || 0), cop: tripRoundLocal(Number(r.cop) || 0, cur), count: Number(r.n) || 0 })),
    cash_usd: tripRound2(cash),
    cards_usd: tripRound2(cardsUsd),
    cards_count: cardsCount,
    total_usd: tripRound2(cash + cardsUsd),
  };
  // Dashboard: spending per day, with a multi-day cost spread evenly over its days.
  let dashboard = null;
  if (trip) {
    const perDay = new Map();
    const bump = (d, key, v) => { const x = perDay.get(d) || { date: d, cash: 0, cards: 0 }; x[key] += v; perDay.set(d, x); };
    for (const r of allRows) {
      const days = Math.min(TRIP_MAX_DAYS, Math.max(1, Number(r.trip_days) || 1));
      for (let i = 0; i < days; i++) bump(addDaysIso(r.date, i), "cash", (Number(r.amount) || 0) / days);
    }
    for (const r of cardRows) bump(r.date, "cards", Number(r.usd) || 0);
    const range = tripDaysBetween(trip.from, trip.to);
    const extra = [...perDay.keys()].filter((d) => !range.includes(d)).sort();
    const days = [...range, ...extra].map((d) => {
      const x = perDay.get(d) || { date: d, cash: 0, cards: 0 };
      return { date: d, cash: tripRound2(x.cash), cards: tripRound2(x.cards), total: tripRound2(x.cash + x.cards), in_trip: range.includes(d) };
    });
    const today = todayET();
    const elapsed = range.filter((d) => d <= today).length || range.length;
    const atmRate = wallets.cash.rate;
    dashboard = {
      days,
      days_in_trip: range.length,
      days_so_far: Math.min(elapsed, range.length),
      per_day_usd: tripRound2(summary.total_usd / Math.max(1, Math.min(elapsed, range.length))),
      atm_vs_market_pct: atmRate && market && market.rate ? Math.round(((market.rate - atmRate) / market.rate) * 1000) / 10 : null,
    };
  }
  const spentCop = byCat.reduce((total, row) => total + (Number(row.cop) || 0), 0);
  const cash_ledger = await tripCashLedger(db, trip, test, spentCop, matched ? matched.atm_options : {}, cash, market);
  const linkedAtms = new Set((cash_ledger?.funding || []).map((row) => row.bank_id).filter(Boolean));
  const ledgerTransactions = transactions.filter((entry) => entry.kind !== "card" || !linkedAtms.has(entry.id));
  // Spending by subcategory, cash and cards together (an ATM withdrawal that funded pesos is
  // not spending, and a top-up is a Transfer, so neither is here).
  const subTotals = new Map();
  for (const e of ledgerTransactions) {
    if (e.kind !== "card" && e.kind !== "spend") continue;
    const key = e.category || TRIP_UNSORTED;
    const x = subTotals.get(key) || { category: key, usd: 0, cop: 0, count: 0, cash_usd: 0, card_usd: 0 };
    const u = Number(e.usd) || 0;
    x.usd += u; x.count += 1;
    if (e.kind === "card" || e.wallet === "card") x.card_usd += u; else { x.cash_usd += u; if (e.currency === cur) x.cop += Number(e.amount) || 0; }
    subTotals.set(key, x);
  }
  summary.by_category = [...subTotals.values()]
    .map((x) => ({ ...x, usd: tripRound2(x.usd), cop: tripRoundLocal(x.cop, cur), cash_usd: tripRound2(x.cash_usd), card_usd: tripRound2(x.card_usd) }))
    .sort((a, b) => b.usd - a.usd);
  const card_candidates = trip && !test ? await tripCardCandidates(db, trip, linkedAtms) : [];
  if (cash_ledger) {
    const linkedUsd = transactions.reduce((total, entry) => total + (entry.kind === "card" && linkedAtms.has(entry.id) ? entry.usd : 0), 0);
    cash_ledger.card_usd = test ? 0 : tripRound2(summary.cards_usd - linkedUsd);
    // With funding priced, the headline is card charges + the dollars paid for pesos, and the
    // category subtotals plus "pesos left" add up to it exactly.
    if (cash_ledger.pool_rate != null) {
      summary.pesos_left = { cop: cash_ledger.left_cop, usd: cash_ledger.left_usd, short_cop: cash_ledger.short_cop };
      summary.total_usd = tripRound2(cash_ledger.card_usd + cash_ledger.funded_usd);
      if (dashboard) dashboard.per_day_usd = tripRound2(summary.total_usd / Math.max(1, dashboard.days_so_far));
    }
  }
  const cards = cardReady ? await tripCardAccounts(db) : [];
  return jsonRes({ ...base, warnings, wallets, recent, transactions: ledgerTransactions, summary, atm, market, dashboard, cash_ledger, card_candidates, cards, card_ready: cardReady });
}

// The cards he can pick when typing a card charge: live bank accounts, credit and debit.
async function tripCardAccounts(db) {
  const rows = await dbAll(db, `SELECT account_id, name, mask, institution, type FROM accounts
    WHERE account_id NOT LIKE 'manual:%' AND (status IS NULL OR status = 'active') AND merged_into IS NULL AND type IN ('credit', 'depository')
    ORDER BY type, institution, name`);
  return rows.map((r) => ({ account_id: r.account_id, name: r.name || "", mask: r.mask || "", institution: r.institution || "", type: r.type }));
}

// Adds to each listed row: for a bank row, the title typed for it, whether it is still pending
// and which typed charge it was matched to (for Unlink); for a typed card charge, the card
// picked and the close bank rows to choose from when it did not match on its own.
async function tripCardDetails(db, entries, options) {
  const rowId = (e) => (e.kind === "card" ? e.id : "trip:" + e.id);
  const ids = [...new Set(entries.filter((e) => e.kind === "card" || e.wallet === "card").map(rowId))];
  if (!ids.length) return;
  const info = new Map();
  for (let i = 0; i < ids.length; i += 80) {
    const rows = await dbAll(db, `SELECT t.transaction_id, t.trip_title, t.trip_card, t.pending, t.name, t.merchant_name, m.manual_id, m.status
      FROM transactions t LEFT JOIN trip_card_matches m ON m.bank_id = t.transaction_id
      WHERE t.transaction_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids.slice(i, i + 80))]);
    for (const r of rows) info.set(r.transaction_id, r);
  }
  for (const e of entries) {
    const r = info.get(rowId(e));
    if (!r) continue;
    if (e.kind === "card") {
      e.pending = r.pending ? 1 : 0;
      e.statement_name = r.merchant_name || r.name || "";
      if (r.trip_title) e.name = r.trip_title;
      e.match = r.manual_id ? { manual_id: String(r.manual_id).replace(/^trip:/, ""), status: r.status } : null;
    } else {
      e.card = r.trip_card || null;
      e.options = (options && options[rowId(e)]) || [];
    }
  }
}

// Bank rows that look like ATM withdrawals around the trip, so the page can offer to
// mark them as a Transfer into Cash (trip). Plaid accounts only. X Money's ATM rows carry only
// the machine's street address, so a bank-account outflow of $20+ that
// he has not filed himself (unfiled, filed by AI, or already a Transfer) is offered too.
async function tripAtmCandidates(db, trip) {
  const from = addDaysIso(trip.from, -7), to = addDaysIso(trip.to, 3);
  const rows = await dbAll(db, `SELECT t.transaction_id, t.date, t.authorized_date, t.amount, t.name, t.merchant_name, t.category, t.pending,
      l.transaction_id AS linked, l.before_category AS before_category
    FROM transactions t LEFT JOIN trip_atm_links l ON l.transaction_id = t.transaction_id
      LEFT JOIN accounts a ON a.account_id = t.account_id
    WHERE t.account_id NOT LIKE 'manual:%' AND ${TRIP_COUNTED} AND t.amount > 0
      AND COALESCE(t.authorized_date, t.date) >= ? AND COALESCE(t.authorized_date, t.date) <= ?
      AND (upper(COALESCE(t.name, '') || ' ' || COALESCE(t.merchant_name, '') || ' ' || COALESCE(t.plaid_category, '')) LIKE '%ATM%'
        OR upper(COALESCE(t.name, '') || ' ' || COALESCE(t.merchant_name, '')) LIKE '%WITHDRAW%'
        OR upper(COALESCE(t.name, '') || ' ' || COALESCE(t.merchant_name, '')) LIKE '%CAJERO%'
        OR (a.type = 'depository' AND t.amount >= 20 AND (t.category IS NULL OR lower(t.category) = 'transfer'
          OR COALESCE(t.category_source, '') IN ('', 'ai'))))
    ORDER BY t.date DESC LIMIT 30`, [from, to]);
  return rows.map((r) => ({
    transaction_id: r.transaction_id, date: r.authorized_date || r.date, usd: Number(r.amount),
    name: r.merchant_name || r.name || "", category: r.category || "", pending: r.pending ? 1 : 0,
    is_transfer: normCat(r.category) === "transfer",
    linked: r.linked ? 1 : 0,
    before: r.linked ? (r.before_category || "") : null,
  }));
}

function addDaysIso(iso, n) {
  const t = Date.parse(iso + "T00:00:00Z");
  if (!Number.isFinite(t)) return iso;
  return new Date(t + n * 86400000).toISOString().slice(0, 10);
}

async function tripBody(req, env) {
  const missing = requireDb(env);
  if (missing) return { res: missing };
  const body = await readJsonBody(req);
  if (body.error) return { res: jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400) };
  const v = body.value && typeof body.value === "object" ? body.value : {};
  if (!(await tripReady(env.DB))) return { res: tripNotReady() };
  return { v };
}

function tripId(v) {
  return typeof v === "string" && TRIP_ID_RE.test(v) ? v : null;
}

function tripPositive(v, max) {
  const n = typeof v === "number" ? v : (typeof v === "string" && v.trim() ? Number(v) : NaN);
  return Number.isFinite(n) && n > 0 && n <= max ? n : null;
}

async function tripExisting(db, txnId) {
  const row = await dbFirst(db, `SELECT ${TRIP_ROW_COLS} FROM transactions t WHERE t.transaction_id = ?`, [txnId]);
  return row ? tripEntry(row) : null;
}

// Test entries are saved archived with reason 'trip-test', so every total leaves them out.
const TRIP_INSERT = `INSERT INTO transactions
  (transaction_id, account_id, date, authorized_date, amount, iso_currency, name, merchant_name, pending,
   category, category_source, flagged, note, created_at, updated_at, removed, source,
   orig_amount, orig_currency, fx_rate, trip_cat, trip_days, trip_test, archived, archived_at, archive_reason)
  VALUES (?, ?, ?, ?, ?, 'USD', ?, ?, 0, ?, 'user', 0, ?, ?, ?, 0, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(transaction_id) DO NOTHING`;

function tripRow(r) {
  const test = r.test ? 1 : 0;
  return { sql: TRIP_INSERT, binds: [r.id, r.account, r.date, r.date, r.usd, r.name, r.merchant, r.category, r.note, r.now, r.now,
    r.orig, r.currency, r.rate, r.tripCat, r.days && r.days > 1 ? r.days : null, test || null, test, test ? r.now : null, test ? "trip-test" : null] };
}

// A trip row's subcategory (trip_cat): one of the trip's own subcategories (editable on the
// Trip page), or one of the everyday spending categories. Never income, a transfer or a trip.
async function tripSpendCategory(db, name, env, tripName) {
  const tripCat = asText(name, 120);
  if (!tripCat) return { error: "bad-category" };
  const known = await loadCategories(db, []);
  const match = known.find((c) => normCat(c.name) === normCat(tripCat));
  if (match && (match.income || match.internal || isDefaultInternal(match.name))) return { error: "bad-category" };
  if (isDefaultInternal(tripCat) || tripList().some((t) => normCat(t.category) === normCat(tripCat))) return { error: "bad-category" };
  if (env && tripName) {
    const own = (await tripSubcats(env, tripName)).find((n) => normCat(n) === normCat(tripCat));
    if (own) return { name: own };
  }
  if (known.length && !match) return { error: "bad-category" };
  return { name: match ? match.name : tripCat };
}

// POST /api/books/trip/spend
// { id, trip, wallet: "cash" | "free", amount, currency: "COP" | "USD", rate?, name?, category,
//   note?, date, days?, test? }   (the page's three steps: amount, name, category)
async function postTripSpend(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const v = got.v, db = env.DB;
  const id = tripId(v.id);
  if (!id) return jsonRes({ error: "trip-id" }, 400);
  const txnId = "trip:" + id;
  const already = await tripExisting(db, txnId);
  if (already) return jsonRes({ ok: true, duplicate: true, entry: already, duplicates: (await tripDuplicates(db, [already]))[already.id] || [] });
  const trip = tripPick(typeof v.trip === "string" ? v.trip : "");
  if (!trip || !v.trip) return jsonRes({ error: "trip-unknown" }, 400);
  // wallet "card": a card charge typed now, matched to the bank's row when it syncs.
  const byCard = v.wallet === "card";
  if (byCard && !(await tripCardReady(db))) return tripNotReady();
  const cur = tripCur(trip);
  const pooled = !byCard && v.pooled === true && v.currency === cur;
  const wallet = byCard ? "card" : (pooled || v.wallet === "free" ? "free" : (v.wallet === "cash" ? "cash" : null));
  if (!wallet) return jsonRes({ error: "trip-wallet" }, 400);
  let cardId = null;
  if (byCard && typeof v.card === "string" && v.card) {
    const acct = await dbFirst(db, "SELECT account_id FROM accounts WHERE account_id = ? AND account_id NOT LIKE 'manual:%'", [v.card]);
    if (!acct) return jsonRes({ error: "trip-card" }, 400);
    cardId = acct.account_id;
  }
  const currency = tripCurrencies(trip).includes(v.currency) ? v.currency : null;
  if (!currency || (wallet === "cash" && currency !== cur)) return jsonRes({ error: "trip-currency" }, 400);
  const amount = tripPositive(v.amount, currency === "USD" ? 100000 : 100000000);
  if (amount == null) return jsonRes({ error: "bad-amount" }, 400);
  const date = isoDate(v.date);
  if (!date) return jsonRes({ error: "bad-date" }, 400);
  const note = asOptionalText(v.note, 200);
  if (note == null) return jsonRes({ error: "trip-note" }, 400);
  const name = asText(v.name, 120);
  if (name == null) return jsonRes({ error: "trip-name" }, 400);
  const cat = await tripSpendCategory(db, v.category, env, trip.category);
  if (cat.error) return jsonRes({ error: cat.error }, 400);
  const days = v.days == null || v.days === "" ? 1 : Number(v.days);
  if (!Number.isInteger(days) || days < 1 || days > TRIP_MAX_DAYS) return jsonRes({ error: "trip-days" }, 400);
  const test = v.test === true;
  let rate = 1, rateSource = "usd";
  if (currency !== "USD") {
    // Cash: once the trip has funding with dollars, the pool rate prices it (a typed rate is not
    // used). Before that, the typed rate, the daily feed, or (pooled) a temporary 3,500 that is
    // priced again as soon as funding is added.
    const pool = wallet !== "card" && (await tripCashFundingReady(db)) ? await tripMatchPoolState(db, trip.category, test) : null;
    if (pool && pool.rate) { rate = pool.rate; rateSource = "pool"; }
    else {
      // Pesos pooled ignore a typed rate (the temporary 3,500 stands in); other currencies have no
      // temporary rate, so a typed one is used.
      const r = await tripRateFor(env, wallet === "card" ? "free" : wallet, pooled && tripTempRate(cur) ? null : tripPositive(v.rate, 100000), test, cur);
      rate = r.rate; rateSource = r.source;
      if (!rate && pooled && tripTempRate(cur)) { rate = tripTempRate(cur); rateSource = "temporary"; }
    }
    if (!rate || !(rate >= (cur === "COP" ? 1 : 0.0001))) return jsonRes({ error: "trip-rate" }, 400);
  }
  const usd = tripRound2(amount / rate);
  if (!(usd > 0)) return jsonRes({ error: "bad-amount" }, 400);
  const orig = tripRoundLocal(amount, currency);
  const now = isoNow();
  const label = name;
  const common = { date, now, currency, rate, note, test, days };
  const jobs = [tripRow({ ...common, id: txnId, account: TRIP_WALLETS[wallet], usd, name: label, merchant: label, category: trip.category, orig, tripCat: cat.name })];
  if (wallet === "free") {
    jobs.push(tripRow({ ...common, days: 1, id: txnId + ":in", account: TRIP_FREE_ACCOUNT, usd: -usd, name: "Free cash used", merchant: "Free cash used", category: "Transfer", orig: -orig, tripCat: null }));
  }
  if (cardId) jobs.push({ sql: "UPDATE transactions SET trip_card = ? WHERE transaction_id = ? AND account_id = ?", binds: [cardId, txnId, TRIP_CARD_ACCOUNT] });
  await dbBatch(db, jobs);
  // A card charge whose bank row already synced links straight away.
  let match = null;
  if (wallet === "card" && !test) {
    try { await tripMatchRun(db); } catch (e) {}
    match = await dbFirst(db, "SELECT bank_id, status FROM trip_card_matches WHERE manual_id = ?", [txnId]);
  }
  const entry = await tripExisting(db, txnId);
  const duplicates = (await tripDuplicates(db, [entry]))[entry.id] || [];
  return jsonRes({ ok: true, duplicate: false, entry, rate_source: rateSource, duplicates, match });
}

// POST /api/books/trip/topup  { id, cop, usd, date, note?, test? }
// Pesos taken out of an ATM, and the dollars the bank took for them (fees included).
async function postTripTopup(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const v = got.v, db = env.DB;
  const id = tripId(v.id);
  if (!id) return jsonRes({ error: "trip-id" }, 400);
  const txnId = "trip:" + id;
  const already = await tripExisting(db, txnId);
  if (already) return jsonRes({ ok: true, duplicate: true, entry: already });
  const cop = tripPositive(v.cop, 100000000);
  const usd = tripPositive(v.usd, 100000);
  if (cop == null || usd == null) return jsonRes({ error: "bad-amount" }, 400);
  // The currency of the trip it is for (named, else the one happening now), pesos when none.
  const cur = tripCur(tripPick(typeof v.trip === "string" ? v.trip : ""));
  const date = isoDate(v.date);
  if (!date) return jsonRes({ error: "bad-date" }, 400);
  const note = asOptionalText(v.note, 200);
  if (note == null) return jsonRes({ error: "trip-note" }, 400);
  const usd2 = tripRound2(usd), cop0 = tripRoundLocal(cop, cur);
  if (!(cop0 > 0)) return jsonRes({ error: "bad-amount" }, 400);
  const rate = tripRateRound(cop0 / usd2);
  const now = isoNow();
  await dbBatch(db, [tripRow({ id: txnId, account: TRIP_CASH_ACCOUNT, date, now, usd: -usd2, name: "ATM cash in", merchant: "ATM cash in",
    category: "Transfer", note, orig: -cop0, currency: cur, rate, tripCat: null, test: v.test === true })]);
  const entry = await tripExisting(db, txnId);
  return jsonRes({ ok: true, duplicate: false, entry });
}

// POST /api/books/trip/link-atm  { transaction_id }
// The owner taps "This is my ATM withdrawal": the bank row becomes a Transfer he chose
// himself, so it is not counted as spending. Its category from before is kept in
// trip_atm_links, so /trip/unlink-atm can put it back.
async function postTripLinkAtm(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const db = env.DB;
  if (got.v.test === true) return jsonRes({ error: "trip-test-mode" }, 400);
  const id = asId(got.v.transaction_id);
  if (!id || id.startsWith("trip:")) return jsonRes({ error: "not-found" }, 404);
  const row = await dbFirst(db, `SELECT t.transaction_id, t.category FROM transactions t
    WHERE t.transaction_id = ? AND t.account_id NOT LIKE 'manual:%' AND t.amount > 0 AND ${TRIP_COUNTED}`, [id]);
  if (!row) return jsonRes({ error: "not-found" }, 404);
  if (normCat(row.category) === "transfer") return jsonRes({ ok: true, changed: 0, before: row.category || "" });
  const now = isoNow();
  await dbBatch(db, [
    { sql: `INSERT OR IGNORE INTO trip_atm_links (transaction_id, before_category, before_source, before_flagged, linked_at)
      SELECT transaction_id, category, category_source, flagged, ? FROM transactions WHERE transaction_id = ?`, binds: [now, id] },
    { sql: `UPDATE transactions SET category = 'Transfer', category_source = 'user', flagged = 0, updated_at = ?
      WHERE transaction_id = ? AND account_id NOT LIKE 'manual:%'`, binds: [now, id] },
  ]);
  return jsonRes({ ok: true, changed: 1, before: row.category || "" });
}

// POST /api/books/trip/unlink-atm  { transaction_id }  Undo of link-atm: the bank row gets its
// category, source and flag back, if it is still the Transfer this page made.
async function postTripUnlinkAtm(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const db = env.DB;
  const id = asId(got.v.transaction_id);
  if (!id) return jsonRes({ error: "not-found" }, 404);
  const link = await dbFirst(db, "SELECT before_category, before_source, before_flagged FROM trip_atm_links WHERE transaction_id = ?", [id]);
  if (!link) return jsonRes({ error: "trip-not-linked" }, 404);
  await dbBatch(db, [
    { sql: `UPDATE transactions SET category = ?, category_source = ?, flagged = ?, updated_at = ?
      WHERE transaction_id = ? AND account_id NOT LIKE 'manual:%' AND lower(COALESCE(category, '')) = 'transfer'`,
    binds: [link.before_category, link.before_source, Number(link.before_flagged) || 0, isoNow(), id] },
    { sql: "DELETE FROM trip_atm_links WHERE transaction_id = ?", binds: [id] },
  ]);
  const now = await dbFirst(db, "SELECT category FROM transactions WHERE transaction_id = ?", [id]);
  const restored = now && normCat(now.category) !== "transfer" ? 1 : (normCat(link.before_category) === "transfer" ? 1 : 0);
  return jsonRes({ ok: true, restored, category: now ? now.category || "" : "" });
}

// Update the displayed title of a manual expense, leaving the companion transfer alone.
async function postTripRename(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const id = tripId(got.v.id);
  if (!id) return jsonRes({ error: "trip-id" }, 400);
  const name = asText(got.v.name, 120);
  if (name == null) return jsonRes({ error: "trip-name" }, 400);
  const res = await dbRun(env.DB, "UPDATE transactions SET name = ?, merchant_name = ?, updated_at = ? WHERE " + TRIP_OWN +
    " AND transaction_id = ? AND COALESCE(trip_test, 0) = ? AND removed = 0 AND replaced_by IS NULL AND COALESCE(trip_cat, '') <> '' AND trip_cat <> ?",
    [name, name, isoNow(), "trip:" + id, got.v.test === true ? 1 : 0, TRIP_ADJUST]);
  if (!Number(res?.meta?.changes)) return jsonRes({ error: "trip-entry-missing" }, 404);
  return jsonRes({ ok: true });
}

// POST /api/books/trip/delete  { id }  (also /trip/undo)
// A real delete of one Trip Mode entry and its free-cash match. Only rows this file made.
async function postTripDelete(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const id = tripId(got.v.id);
  if (!id) return jsonRes({ error: "trip-id" }, 400);
  // A typed card charge that matched its bank row is kept for Unlink; unlink it first.
  const res = await dbRun(env.DB, "DELETE FROM transactions WHERE " + TRIP_OWN + " AND COALESCE(archive_reason, '') <> 'trip-matched' AND transaction_id IN (?, ?)", ["trip:" + id, "trip:" + id + ":in"]);
  return jsonRes({ ok: true, deleted: Number(res?.meta?.changes) || 0 });
}

// POST /api/books/trip/delete-test  Deletes every Test mode entry. Real entries stay.
async function postTripDeleteTest(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const res = await dbRun(env.DB, "DELETE FROM transactions WHERE " + TRIP_OWN + " AND trip_test = 1");
  if (await tripCashFundingReady(env.DB)) await dbRun(env.DB, "DELETE FROM trip_cash_funding WHERE test = 1");
  if (env.BX_PREFS) { try { await env.BX_PREFS.delete(tripFreeKey(true)); } catch (e) {} }
  return jsonRes({ ok: true, deleted: Number(res?.meta?.changes) || 0 });
}

// POST /api/books/trip/free-cash  { amount, currency, test? }  How much free cash he starts with.
// Kept in KV, not D1: it is never money in the books, only a number for "cash left".
async function postTripFreeCash(req, env) {
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const v = body.value || {};
  if (!env.BX_PREFS) return jsonRes({ error: "prefs-unbound" }, 503);
  const key = tripFreeKey(v.test === true);
  const tripCurrency = tripCur(tripPick(typeof v.trip === "string" ? v.trip : ""));
  const currency = v.currency === "USD" || v.currency === tripCurrency ? v.currency : null;
  if (!currency) return jsonRes({ error: "trip-currency" }, 400);
  if (v.amount === null || v.amount === 0 || v.amount === "0") {
    await env.BX_PREFS.delete(key);
    return jsonRes({ ok: true, free: null });
  }
  const amount = tripPositive(v.amount, currency === "USD" ? 100000 : 100000000);
  if (amount == null) return jsonRes({ error: "bad-amount" }, 400);
  const value = { amount: tripRoundLocal(amount, currency), currency, set_at: isoNow() };
  await env.BX_PREFS.put(key, JSON.stringify(value));
  return jsonRes({ ok: true, free: value });
}

// POST /api/books/trip/reconcile  { id, trip, counted, test? }
// He counts the pesos in his pocket. A shortfall becomes a "Cash count adjustment" spend on the
// trip (cash spent and not typed in); extra cash becomes a negative one (spending typed twice).
async function postTripReconcile(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const v = got.v, db = env.DB;
  const id = tripId(v.id);
  if (!id) return jsonRes({ error: "trip-id" }, 400);
  const txnId = "trip:" + id;
  const already = await tripExisting(db, txnId);
  if (already) return jsonRes({ ok: true, duplicate: true, entry: already });
  const trip = tripPick(typeof v.trip === "string" ? v.trip : "");
  if (!trip || !v.trip) return jsonRes({ error: "trip-unknown" }, 400);
  const counted = typeof v.counted === "number" ? v.counted : Number(v.counted);
  if (!Number.isFinite(counted) || counted < 0 || counted > 100000000) return jsonRes({ error: "bad-amount" }, 400);
  const test = v.test === true;
  const cur = tripCur(trip);
  const w = (await tripWallets(env, test, cur)).cash;
  const diff = tripRoundLocal(w.cop_left - counted, cur);
  if (Math.abs(diff) < (tripWhole(cur) ? 1 : 0.01)) return jsonRes({ ok: true, adjusted: false, expected: w.cop_left, counted });
  const r = await tripRateFor(env, "cash", tripPositive(v.rate, 100000), test, cur);
  if (!r.rate) return jsonRes({ error: "trip-rate" }, 400);
  const usd = tripRound2(diff / r.rate);
  const now = isoNow();
  await dbBatch(db, [tripRow({ id: txnId, account: TRIP_CASH_ACCOUNT, date: isoDate(v.date) || todayET(), now, usd, name: TRIP_ADJUST, merchant: TRIP_ADJUST,
    category: trip.category, note: "Counted " + tripRoundLocal(counted, cur) + " " + (cur === "COP" ? "pesos" : cur) + ", expected " + w.cop_left, orig: diff, currency: cur, rate: r.rate, tripCat: TRIP_ADJUST, test })]);
  if (await tripCashFundingReady(db)) await tripMatchPoolReprice(db, { trip: trip.category, test });
  return jsonRes({ ok: true, adjusted: true, expected: w.cop_left, counted, diff, entry: await tripExisting(db, txnId) });
}

// ---------------------------------------------------------------------------
// Daily rate feed. Free, no-key public APIs, cached in fx_rates (one row per day).
// Called by the Worker's cron (scheduled() in worker_head.js) and by the page when the
// newest rate is older than today. When every feed fails, spends fall back to the ATM rate.
async function tripRefreshRates(env) {
  const db = env && env.DB;
  if (!db || !(await tripReady(db))) return { ok: false, error: "trip-not-ready" };
  const day = todayET();
  // Pesos always (as before), plus each trip's own currency. One feed call has them all.
  const want = [...new Set(["COP", ...tripList().map((t) => t.currency)])];
  for (const src of TRIP_RATE_SOURCES) {
    try {
      const res = await fetch(src.url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined });
      if (!res.ok) continue;
      const j = await res.json();
      const got = {};
      for (const cur of want) {
        const rate = Number(src.pick(j, cur));
        // Pesos keep their old sanity range; other currencies only need a believable rate.
        const ok = cur === "COP" ? rate >= 100 && rate <= 100000 : rate >= 0.01 && rate <= 100000;
        if (Number.isFinite(rate) && ok) got[cur] = tripRateRound(rate);
      }
      if (got.COP == null) continue;
      for (const cur of Object.keys(got)) {
        await dbRun(db, `INSERT INTO fx_rates (day, base, quote, rate, source, fetched_at) VALUES (?, 'USD', ?, ?, ?, ?)
          ON CONFLICT(day, base, quote) DO UPDATE SET rate = excluded.rate, source = excluded.source, fetched_at = excluded.fetched_at`,
        [day, cur, got[cur], src.name, isoNow()]);
      }
      return { ok: true, day, rate: got.COP, rates: got, source: src.name };
    } catch (e) {}
  }
  return { ok: false, error: "trip-rates-unavailable" };
}

async function postTripRatesRefresh(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const r = await tripRefreshRates(env);
  return jsonRes({ ...r, market: await tripMarket(env.DB, tripCur(tripPick(typeof got.v.trip === "string" ? got.v.trip : ""))) }, r.ok ? 200 : 502);
}

// ---------------------------------------------------------------------------
// TravelSpend CSV import (Statistics -> Export to CSV in TravelSpend). Columns used:
// amount, localCurrency, amountInHomeCurrency, homeCurrency, datePaid, category, notes, place,
// numberOfDays, paymentMethod, type. Card payments are skipped by default: the bank already
// has them. Each row gets an id from its own contents, so importing the same file twice
// adds nothing the second time.
function tripCsvRows(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  const s = String(text || "").replace(/^\uFEFF/, "");
  const sep = (s.split(/\r?\n/)[0] || "").split(";").length > (s.split(/\r?\n/)[0] || "").split(",").length ? ";" : ",";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

function tripCsvNumber(v) {
  let t = String(v || "").replace(/[\s\u00a0$]/g, "").replace(/[^\d.,-]/g, "");
  if (!t) return null;
  const lastComma = t.lastIndexOf(","), lastDot = t.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    t = lastComma > lastDot ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
  } else if (lastComma >= 0) {
    t = /,\d{3}$/.test(t) && t.split(",").length > 1 && !/,\d{1,2}$/.test(t) ? t.replace(/,/g, "") : t.replace(",", ".");
  } else if (lastDot >= 0 && /\.\d{3}$/.test(t) && t.split(".").length > 2) {
    t = t.replace(/\./g, "");
  }
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function tripCsvDate(v) {
  const s = String(v || "").trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return m[1] + "-" + m[2] + "-" + m[3];
  m = /^(\d{1,2})[./](\d{1,2})[./](\d{4})/.exec(s);
  if (m) {
    // TravelSpend writes dates the way the phone does. Day first unless that cannot be.
    let d = Number(m[1]), mo = Number(m[2]);
    if (mo > 12 && d <= 12) [d, mo] = [mo, d];
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return m[3] + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0");
  }
  const t = Date.parse(s);
  if (Number.isFinite(t)) return new Date(t).toISOString().slice(0, 10);
  return null;
}

function tripHash(s) {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    h1 = Math.imul(h1 ^ s.charCodeAt(i), 16777619) >>> 0;
    h2 = Math.imul(h2 ^ s.charCodeAt(i), 2246822519) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

async function tripParseImport(env, v, test) {
  const rows = tripCsvRows(typeof v.csv === "string" ? v.csv : "");
  if (rows.length < 2) return { error: "trip-csv-empty" };
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = (name) => head.indexOf(name.toLowerCase());
  const need = ["amount", "datepaid"];
  if (need.some((n) => col(n) < 0)) return { error: "trip-csv-columns" };
  const get = (r, name) => { const i = col(name); return i >= 0 ? String(r[i] || "").trim() : ""; };
  const known = await loadCategories(env.DB, []);
  const includeCards = v.include_cards === true;
  const wallet = v.wallet === "free" ? "free" : "cash";
  const cur = tripCur(tripPick(typeof v.trip === "string" ? v.trip : ""));
  const seen = new Map();
  const out = [];
  for (let i = 1; i < rows.length && i <= 2000; i++) {
    const r = rows[i];
    const type = get(r, "type");
    const local = (get(r, "localCurrency") || cur).toUpperCase();
    const home = (get(r, "homeCurrency") || "").toUpperCase();
    const amount = Math.abs(tripCsvNumber(get(r, "amount")) || 0);
    const inHome = Math.abs(tripCsvNumber(get(r, "amountInHomeCurrency")) || 0);
    const date = tripCsvDate(get(r, "datePaid"));
    const pay = get(r, "paymentMethod");
    const tsCat = get(r, "category");
    const name = (get(r, "notes") || get(r, "place") || tsCat || "TravelSpend").slice(0, 120);
    const days = Math.min(TRIP_MAX_DAYS, Math.max(1, Math.round(tripCsvNumber(get(r, "numberOfDays")) || 1)));
    const match = known.find((c) => normCat(c.name) === normCat(tsCat) && !c.income && !c.internal && !isDefaultInternal(c.name));
    const base = { line: i + 1, date, name, amount, currency: local, category: match ? match.name : (tsCat || "Other"), days, payment: pay };
    const key = [test ? "test" : "real", date, amount, local, name, tsCat, pay].join("|");
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    const id = "ts-" + tripHash(key) + "-" + n;
    if (type && !/expense|ausgabe|gasto/i.test(type)) { out.push({ ...base, id, status: "skip", reason: "not an expense" }); continue; }
    if (!date) { out.push({ ...base, id, status: "skip", reason: "date not readable" }); continue; }
    if (!(amount > 0)) { out.push({ ...base, id, status: "skip", reason: "no amount" }); continue; }
    if (!includeCards && /card|credit|debit|tarjeta|karte/i.test(pay)) { out.push({ ...base, id, status: "skip", reason: "card payment (your bank already has it)" }); continue; }
    let usd = null, orig = amount, currency = local, rate = null;
    if (local === "USD") { usd = tripRound2(amount); rate = 1; currency = "USD"; }
    else if (local === cur) {
      if (home === "USD" && inHome > 0) { usd = tripRound2(inHome); rate = tripRateRound(amount / inHome); }
      else {
        const rr = await tripRateFor(env, wallet, null, test, cur);
        if (rr.rate) { rate = rr.rate; usd = tripRound2(amount / rr.rate); }
      }
    } else if (home === "USD" && inHome > 0) { usd = tripRound2(inHome); rate = tripRateRound(amount / inHome); }
    if (!usd || usd <= 0) { out.push({ ...base, id, status: "skip", reason: "no dollar amount or rate" }); continue; }
    if (wallet === "cash" && currency !== cur) { out.push({ ...base, id, status: "skip", reason: "Cash (trip) is " + (cur === "COP" ? "pesos" : cur) + " only; import as Free cash" }); continue; }
    out.push({ ...base, id, status: "new", usd, orig: tripWhole(currency) ? Math.round(orig) : tripRound2(orig), rate, currency });
  }
  for (let i = 0; i < out.length; i += 80) {
    const ids = out.slice(i, i + 80).filter((x) => x.status === "new").map((x) => "trip:" + x.id);
    if (!ids.length) continue;
    const have = new Set((await dbAll(env.DB, "SELECT transaction_id FROM transactions WHERE transaction_id IN (SELECT value FROM json_each(?))", [JSON.stringify(ids)])).map((r) => r.transaction_id));
    for (const x of out.slice(i, i + 80)) if (x.status === "new" && have.has("trip:" + x.id)) { x.status = "skip"; x.reason = "already imported"; }
  }
  return { rows: out, wallet };
}

// POST /api/books/trip/import/preview and /trip/import  { csv, trip, wallet?, include_cards?, test? }
async function postTripImport(req, env, commit) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const v = got.v, db = env.DB;
  const trip = tripPick(typeof v.trip === "string" ? v.trip : "");
  if (!trip || !v.trip) return jsonRes({ error: "trip-unknown" }, 400);
  if (typeof v.csv !== "string" || v.csv.length > 60000) return jsonRes({ error: "trip-csv-empty" }, 400);
  const test = v.test === true;
  const parsed = await tripParseImport(env, v, test);
  if (parsed.error) return jsonRes({ error: parsed.error }, 400);
  const fresh = parsed.rows.filter((r) => r.status === "new");
  const counts = { new: fresh.length, skipped: parsed.rows.length - fresh.length };
  if (!commit) return jsonRes({ ok: true, rows: parsed.rows.slice(0, 300), counts });
  const now = isoNow();
  const jobs = [];
  for (const r of fresh) {
    const common = { date: r.date, now, currency: r.currency, rate: r.rate, note: "TravelSpend import", test, days: r.days };
    jobs.push(tripRow({ ...common, id: "trip:" + r.id, account: TRIP_WALLETS[parsed.wallet], usd: r.usd, name: r.name, merchant: r.name, category: trip.category, orig: r.orig, tripCat: r.category }));
    if (parsed.wallet === "free") jobs.push(tripRow({ ...common, days: 1, id: "trip:" + r.id + ":in", account: TRIP_FREE_ACCOUNT, usd: -r.usd, name: "Free cash used", merchant: "Free cash used", category: "Transfer", orig: -r.orig, tripCat: null }));
  }
  for (let i = 0; i < jobs.length; i += 50) await dbBatch(db, jobs.slice(i, i + 50));
  if (await tripCashFundingReady(db)) await tripMatchPoolReprice(db, { trip: trip.category, test });
  return jsonRes({ ok: true, imported: fresh.length, counts });
}

// ---------------------------------------------------------------------------
// Subcategories, edits and card charges (the Trip page's list).
//
// Every trip row (cash and card) has the trip as its category, so it stays out of monthly
// spending. Its subcategory is trip_cat: for cash, the one picked when it was typed in; for a
// card charge, the one set from the Trip page (or the category it had before it was added to
// the trip). The trip's list of subcategories is the owner's own, kept in KV per trip
// ("trip_subcats:<trip>"), so changing it needs no database change. Renaming or removing one
// also relabels the rows that use it.

const TRIP_SUBCATS_KEY = "trip_subcats:";
const TRIP_SUBCAT_DEFAULTS = ["Food", "Groceries", "Transport", "Lodging", "Activities", "Shopping", "Tips", "Other"];
const TRIP_UNSORTED = "Not sorted";
const TRIP_MAX_SUBCATS = 40;

function tripSubKey(tripName) {
  return TRIP_SUBCATS_KEY + normCat(tripName);
}

async function tripSubcatsSaved(env, tripName) {
  if (!env.BX_PREFS) return null;
  try {
    const v = JSON.parse((await env.BX_PREFS.get(tripSubKey(tripName))) || "null");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()) : null;
  } catch (e) {
    return null;
  }
}

// The trip's subcategories: the saved list (or the starting list), then any other name a row
// of this trip already uses, so nothing in use ever disappears from the picker.
async function tripSubcats(env, tripName) {
  const saved = await tripSubcatsSaved(env, tripName);
  const out = [...(saved || TRIP_SUBCAT_DEFAULTS)];
  try {
    const used = await dbAll(env.DB, `SELECT DISTINCT trim(t.trip_cat) AS name FROM transactions t
      WHERE lower(trim(t.category)) = lower(trim(?)) AND t.removed = 0 AND COALESCE(trim(t.trip_cat), '') <> '' AND t.trip_cat <> ?
      ORDER BY name`, [tripName, TRIP_ADJUST]);
    for (const r of used) if (!out.some((n) => normCat(n) === normCat(r.name))) out.push(r.name);
  } catch (e) {}
  return out;
}

function tripSubName(v) {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return s && s.length <= 40 ? s : null;
}

// POST /api/books/trip/subcats  { trip, list, renames?: [{from, to}], removals?: [{name, into}] }
// Saves the trip's subcategory list. A rename relabels every row of this trip that uses the old
// name; a removal moves its rows into another subcategory on the list.
async function postTripSubcats(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  if (!env.BX_PREFS) return jsonRes({ error: "prefs-unbound" }, 503);
  const v = got.v, db = env.DB;
  const trip = typeof v.trip === "string" && v.trip ? tripPick(v.trip) : null;
  if (!trip) return jsonRes({ error: "trip-unknown" }, 400);
  if (!Array.isArray(v.list) || v.list.length > TRIP_MAX_SUBCATS) return jsonRes({ error: "trip-subcat" }, 400);
  const known = await loadCategories(db, []);
  const blocked = (n) => isDefaultInternal(n) || n === TRIP_ADJUST || normCat(n) === normCat(TRIP_UNSORTED)
    || tripList().some((t) => normCat(t.category) === normCat(n))
    || known.some((c) => normCat(c.name) === normCat(n) && (c.income || c.internal));
  const list = [];
  for (const x of v.list) {
    const n = tripSubName(x);
    if (!n || blocked(n)) return jsonRes({ error: "trip-subcat", name: typeof x === "string" ? x.slice(0, 40) : "" }, 400);
    if (!list.some((y) => normCat(y) === normCat(n))) list.push(n);
  }
  const onList = (n) => list.find((y) => normCat(y) === normCat(n));
  const jobs = [];
  const now = isoNow();
  const relabel = (from, to) => ({ sql: `UPDATE transactions SET trip_cat = ?, updated_at = ?
    WHERE lower(trim(category)) = lower(trim(?)) AND removed = 0 AND lower(trim(COALESCE(trip_cat, ''))) = lower(trim(?))`, binds: [to, now, trip.category, from] });
  for (const r of Array.isArray(v.renames) ? v.renames.slice(0, 20) : []) {
    const from = tripSubName(r && r.from), to = r && onList(String(r.to || ""));
    if (!from || !to) return jsonRes({ error: "trip-subcat" }, 400);
    if (normCat(from) !== normCat(to) || from !== to) jobs.push(relabel(from, to));
  }
  for (const r of Array.isArray(v.removals) ? v.removals.slice(0, 20) : []) {
    const name = tripSubName(r && r.name), into = r && onList(String(r.into || ""));
    if (!name || !into || onList(name)) return jsonRes({ error: "trip-subcat" }, 400);
    jobs.push(relabel(name, into));
  }
  if (jobs.length) await dbBatch(db, jobs);
  await env.BX_PREFS.put(tripSubKey(trip.category), JSON.stringify(list));
  return jsonRes({ ok: true, subcategories: await tripSubcats(env, trip.category), relabeled: jobs.length });
}

// POST /api/books/trip/edit
//   cash: { kind: "cash", id, test?, name?, note?, sub?, amount?, date?, days? }
//   card: { kind: "card", id, note?, sub? }   (sub "" clears it)
// Cash entries are this page's own rows, so every field can change; a new amount is turned into
// dollars at the rate the entry was saved with, and a free-cash entry's matching row follows.
// A card charge is the bank's row: only its note and its trip subcategory change here.
async function postTripEdit(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const v = got.v, db = env.DB;
  const now = isoNow();
  const has = (k) => Object.prototype.hasOwnProperty.call(v, k) && v[k] !== undefined;
  const note = has("note") ? asOptionalText(v.note, 500) : undefined;
  if (note === null) return jsonRes({ error: "trip-note" }, 400);
  if (v.kind === "card") {
    if (v.test === true) return jsonRes({ error: "trip-test-mode" }, 400);
    const id = asId(v.id);
    if (!id || id.startsWith("trip:")) return jsonRes({ error: "trip-entry-missing" }, 404);
    const row = await dbFirst(db, `SELECT ${TRIP_ROW_COLS} FROM transactions t
      WHERE t.transaction_id = ? AND t.account_id NOT LIKE 'manual:%' AND ${TRIP_COUNTED}`, [id]);
    const trip = row && tripList().find((x) => normCat(x.category) === normCat(row.category));
    if (!row || !trip) return jsonRes({ error: "trip-entry-missing" }, 404);
    const sets = [], binds = [];
    if (note !== undefined) { sets.push("note = ?"); binds.push(note || null); }
    if (has("sub")) {
      if (v.sub === "" || v.sub === null) { sets.push("trip_cat = NULL"); }
      else {
        const cat = await tripSpendCategory(db, v.sub, env, trip.category);
        if (cat.error) return jsonRes({ error: cat.error }, 400);
        sets.push("trip_cat = ?"); binds.push(cat.name);
      }
    }
    if (!sets.length) return jsonRes({ error: "bad-input" }, 400);
    await dbRun(db, "UPDATE transactions SET " + sets.join(", ") + ", updated_at = ? WHERE transaction_id = ? AND account_id NOT LIKE 'manual:%'", [...binds, now, id]);
    const after = await dbFirst(db, `SELECT ${TRIP_ROW_COLS} FROM transactions t WHERE t.transaction_id = ?`, [id]);
    return jsonRes({ ok: true, entry: tripCardEntry(after) });
  }
  const id = tripId(v.id);
  if (!id) return jsonRes({ error: "trip-id" }, 400);
  const txnId = "trip:" + id;
  const row = await dbFirst(db, `SELECT ${TRIP_ROW_COLS} FROM transactions t WHERE ${TRIP_OWN}
    AND t.transaction_id = ? AND COALESCE(t.trip_test, 0) = ? AND t.removed = 0`, [txnId, v.test === true ? 1 : 0]);
  if (!row) return jsonRes({ error: "trip-entry-missing" }, 404);
  const entry = tripEntry(row);
  const spend = entry.kind === "spend" && row.trip_cat !== TRIP_ADJUST;
  const sets = [], binds = [], pair = [], pairBinds = [];
  if (note !== undefined) { sets.push("note = ?"); binds.push(note); }
  if (has("name") || has("sub") || has("amount") || has("date") || has("days")) {
    if (!spend) return jsonRes({ error: "trip-entry-fixed" }, 400);
  }
  if (has("name")) {
    const name = asText(v.name, 120);
    if (name == null) return jsonRes({ error: "trip-name" }, 400);
    sets.push("name = ?", "merchant_name = ?"); binds.push(name, name);
  }
  if (has("sub")) {
    const cat = await tripSpendCategory(db, v.sub, env, row.category);
    if (cat.error) return jsonRes({ error: cat.error }, 400);
    sets.push("trip_cat = ?"); binds.push(cat.name);
  }
  if (has("date")) {
    const date = isoDate(v.date);
    if (!date) return jsonRes({ error: "bad-date" }, 400);
    sets.push("date = ?", "authorized_date = ?"); binds.push(date, date);
    pair.push("date = ?", "authorized_date = ?"); pairBinds.push(date, date);
  }
  if (has("days")) {
    const days = Number(v.days);
    if (!Number.isInteger(days) || days < 1 || days > TRIP_MAX_DAYS) return jsonRes({ error: "trip-days" }, 400);
    sets.push("trip_days = ?"); binds.push(days > 1 ? days : null);
  }
  if (has("amount")) {
    const cur = row.orig_currency && row.orig_currency !== "USD" ? row.orig_currency : "USD";
    const amount = tripPositive(v.amount, cur === "USD" ? 100000 : 100000000);
    const rate = cur === "USD" ? 1 : Number(row.fx_rate);
    if (amount == null || !(rate >= (cur === "COP" ? 1 : 0.0001))) return jsonRes({ error: "bad-amount" }, 400);
    const orig = tripRoundLocal(amount, cur);
    const usd = tripRound2(orig / rate);
    if (!(usd > 0)) return jsonRes({ error: "bad-amount" }, 400);
    sets.push("orig_amount = ?", "amount = ?"); binds.push(orig, usd);
    pair.push("orig_amount = ?", "amount = ?"); pairBinds.push(-orig, -usd);
  }
  if (!sets.length) return jsonRes({ error: "bad-input" }, 400);
  const jobs = [{ sql: "UPDATE transactions SET " + sets.join(", ") + ", updated_at = ? WHERE " + TRIP_OWN + " AND transaction_id = ?", binds: [...binds, now, txnId] }];
  if (pair.length) jobs.push({ sql: "UPDATE transactions SET " + pair.join(", ") + ", updated_at = ? WHERE " + TRIP_OWN + " AND transaction_id = ?", binds: [...pairBinds, now, txnId + ":in"] });
  await dbBatch(db, jobs);
  if (await tripCashFundingReady(db)) await tripMatchPoolReprice(db, { test: v.test === true });
  return jsonRes({ ok: true, entry: await tripExisting(db, txnId) });
}

const TRIP_ATM_WORDS = /\b(ATM|CAJERO)\b|WITHDRAW/i;

// Card charges dated during the trip that are not filed under it yet, so the owner can add them
// with one tap. Spending only: no income, transfers or ATM withdrawals. Pending charges are
// offered too (marked pending): the trip category follows the charge when it posts.
async function tripCardCandidates(db, trip, linked) {
  const tripNames = tripList().map((t) => normCat(t.category));
  const rows = await dbAll(db, `SELECT t.transaction_id, t.date, t.amount, t.name, t.merchant_name, t.category, t.note, t.pending
    FROM transactions t
    WHERE t.account_id NOT LIKE 'manual:%' AND ${TRIP_COUNTED} AND t.amount > 0
      AND t.date >= ? AND t.date <= ?
      AND t.transaction_id NOT IN (SELECT transaction_id FROM trip_atm_links)
    ORDER BY t.date DESC, t.amount DESC LIMIT 200`, [trip.from, addDaysIso(trip.to, 3)]);
  const known = await loadCategories(db, []);
  const skip = (name) => {
    if (!name) return false;
    if (tripNames.includes(normCat(name)) || isDefaultInternal(name)) return true;
    const c = known.find((x) => normCat(x.name) === normCat(name));
    return Boolean(c && (c.income || c.internal));
  };
  return rows
    .filter((r) => !skip(r.category) && !(linked && linked.has(r.transaction_id)) && !TRIP_ATM_WORDS.test((r.name || "") + " " + (r.merchant_name || "")))
    .slice(0, 100)
    .map((r) => ({ transaction_id: r.transaction_id, date: r.date, usd: Number(r.amount), name: r.merchant_name || r.name || "Card transaction", category: r.category || "", note: r.note || "", pending: r.pending ? 1 : 0 }));
}

// POST /api/books/trip/add-cards  { trip, ids }
// The owner adds card charges to the trip: each becomes the trip's (category_source 'user', so
// no rule changes it again), and keeps its old category as its trip subcategory. The answer
// lists each row as it was, so the page's Undo can put them back (/trip/remove-cards).
async function postTripAddCards(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const v = got.v, db = env.DB;
  if (v.test === true) return jsonRes({ error: "trip-test-mode" }, 400);
  const trip = typeof v.trip === "string" && v.trip ? tripPick(v.trip) : null;
  if (!trip) return jsonRes({ error: "trip-unknown" }, 400);
  const ids = Array.isArray(v.ids) ? [...new Set(v.ids.map(asId).filter((x) => x && !x.startsWith("trip:")))].slice(0, 100) : [];
  if (!ids.length) return jsonRes({ error: "bad-input" }, 400);
  const rows = await dbAll(db, `SELECT t.transaction_id, t.category, t.category_source, t.flagged, t.trip_cat FROM transactions t
    WHERE t.transaction_id IN (SELECT value FROM json_each(?)) AND t.account_id NOT LIKE 'manual:%' AND ${TRIP_COUNTED} AND t.amount > 0`, [JSON.stringify(ids)]);
  const subs = await tripSubcats(env, trip.category);
  const known = await loadCategories(db, []);
  const now = isoNow();
  const before = [], jobs = [];
  for (const r of rows) {
    if (normCat(r.category) === normCat(trip.category)) continue;
    const prev = String(r.category || "").trim();
    const c = known.find((x) => normCat(x.name) === normCat(prev));
    const spending = prev && !isDefaultInternal(prev) && !(c && (c.income || c.internal)) && !tripList().some((t) => normCat(t.category) === normCat(prev));
    const sub = (r.trip_cat && String(r.trip_cat).trim()) || (spending ? (subs.find((n) => normCat(n) === normCat(prev)) || prev) : null);
    before.push({ id: r.transaction_id, category: r.category || null, source: r.category_source || null, flagged: Number(r.flagged) || 0, trip_cat: r.trip_cat || null });
    jobs.push({ sql: `UPDATE transactions SET category = ?, category_source = 'user', flagged = 0, trip_cat = ?, updated_at = ?
      WHERE transaction_id = ? AND account_id NOT LIKE 'manual:%'`, binds: [trip.category, sub, now, r.transaction_id] });
  }
  for (let i = 0; i < jobs.length; i += 50) await dbBatch(db, jobs.slice(i, i + 50));
  if (jobs.length) await bumpDataVersion(db);
  return jsonRes({ ok: true, changed: jobs.length, before });
}

// POST /api/books/trip/remove-cards  { items: [{ id, category, source?, flagged?, trip_cat? }] }
// Takes card charges out of the trip: Undo of add-cards (with what it returned), or "Not part of
// the trip" from a card's details (category = the one he picks, or "" to leave it unfiled for
// review). Only rows that are still filed under a trip change.
async function postTripRemoveCards(req, env) {
  const got = await tripBody(req, env);
  if (got.res) return got.res;
  const v = got.v, db = env.DB;
  if (v.test === true) return jsonRes({ error: "trip-test-mode" }, 400);
  const items = Array.isArray(v.items) ? v.items.slice(0, 100) : [];
  if (!items.length) return jsonRes({ error: "bad-input" }, 400);
  const known = await loadCategories(db, []);
  const tripNames = tripList().map((t) => normCat(t.category));
  const now = isoNow();
  const jobs = [];
  for (const it of items) {
    const id = asId(it && it.id);
    if (!id || id.startsWith("trip:")) return jsonRes({ error: "bad-input" }, 400);
    const raw = it.category == null ? "" : String(it.category).trim();
    const match = raw ? known.find((c) => normCat(c.name) === normCat(raw)) : null;
    if (raw && (!match || tripNames.includes(normCat(raw)))) return jsonRes({ error: "bad-category" }, 400);
    const category = match ? match.name : null;
    const source = category ? (["user", "rule", "ai"].includes(it.source) ? it.source : "user") : null;
    const flagged = category ? (it.flagged === 1 ? 1 : 0) : 1;
    const tripCat = typeof it.trip_cat === "string" && it.trip_cat.trim() ? it.trip_cat.trim().slice(0, 120) : null;
    jobs.push({ sql: `UPDATE transactions SET category = ?, category_source = ?, flagged = ?, trip_cat = ?, updated_at = ?
      WHERE transaction_id = ? AND account_id NOT LIKE 'manual:%' AND lower(trim(COALESCE(category, ''))) IN (SELECT value FROM json_each(?))`,
    binds: [category, source, flagged, tripCat, now, id, JSON.stringify(tripNames)] });
  }
  let changed = 0;
  for (const job of jobs) changed += dbChanges(await dbRun(db, job.sql, job.binds));
  await bumpDataVersion(db);
  return jsonRes({ ok: true, changed });
}
