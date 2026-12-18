// Trip Mode matching rules, shared by both Workers.
//   bot/src/trip_match.js imports this file as a module and runs tripMatchRun after every sync.
//   cf/build.py splices it into the website Worker with the "export" keywords removed, so every
//   name here starts with "tripMatch" / "TRIP_MATCH" and must stay unique across the spliced files.
// No imports. The scoring functions are pure; tripMatchRun and the statement builders use the
// D1 API (prepare / bind / all / batch), which both Workers have.
//
// Two kinds of match:
//   card  A card charge he typed on the Trip page (account manual:trip-card) <-> the bank's row
//         once it syncs (pending or posted). On a match the bank row takes the typed title,
//         trip category, subcategory, days and note; the typed row is archived
//         ('trip-matched', replaced_by = bank id). Both happen in one batch, so no total ever
//         counts the charge twice. Undo (Unlink) puts both rows back exactly.
//   atm   An ATM row in trip_cash_funding (pesos received) <-> the bank or X Money withdrawal.
//         On a match the funding row gets bank_id and the withdrawal's real dollars, and the
//         withdrawal becomes a Transfer (its category from before kept in trip_atm_links).
// A pair is linked automatically only when it is clearly the best: its score is at least
// TRIP_MATCH_MIN and no other free pairing for either side is within TRIP_MATCH_TIE of it.
// Anything closer than that is left for him to pick on the Trip page.

export const TRIP_MATCH_CARD_ACCOUNT = "manual:trip-card";
export const TRIP_MATCH_BEFORE_DAYS = 1;
export const TRIP_MATCH_AFTER_DAYS = 4;
export const TRIP_MATCH_ATM_AFTER_DAYS = 3;
export const TRIP_MATCH_TIE = 0.08;
export const TRIP_MATCH_MIN = 0.35;

export function tripMatchDayNum(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ""));
  if (!m) return null;
  return Math.round(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000);
}

export function tripMatchShift(ymd, days) {
  const n = tripMatchDayNum(ymd);
  if (n == null) return "";
  return new Date((n + Number(days || 0)) * 86400000).toISOString().slice(0, 10);
}

// The day a bank row really happened: Plaid's authorized date when it has one (the posted date
// can be a day or two later).
export function tripMatchBankDay(row) {
  return String((row && (row.authorized_date || row.date)) || "").slice(0, 10);
}

const TRIP_MATCH_STOP = new Set(["the", "and", "of", "a", "an", "to", "at", "for", "with", "pos", "purchase", "debit", "credit", "card", "payment", "sq", "tst"]);

export function tripMatchWords(text) {
  const out = new Set();
  for (const w of String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/)) {
    if (w.length < 3 || TRIP_MATCH_STOP.has(w) || /^\d+$/.test(w)) continue;
    out.add(w);
  }
  return out;
}

export function tripMatchSimilar(a, b) {
  const x = tripMatchWords(a), y = tripMatchWords(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

// How far the bank's dollars may be from the typed dollars. A charge typed in pesos was turned
// into dollars at the day's rate; the card's own rate and a foreign fee can add a few percent.
export function tripMatchTolerance(entry) {
  const usd = Math.abs(Number(entry && entry.usd) || 0);
  return entry && entry.currency && entry.currency !== "USD" ? Math.max(1, usd * 0.06) : Math.max(0.5, usd * 0.01);
}

// entry: { usd, currency, date, name, card }   bank: { amount, date, authorized_date, name,
// merchant_name, account_id }. null = cannot be the same charge.
export function tripMatchCardScore(entry, bank) {
  const amount = Number(bank && bank.amount), usd = Number(entry && entry.usd);
  if (!(amount > 0) || !(usd > 0)) return null;
  if (entry.card && bank.account_id !== entry.card) return null;
  const e = tripMatchDayNum(entry.date), b = tripMatchDayNum(tripMatchBankDay(bank));
  if (e == null || b == null) return null;
  const dd = b - e;
  if (dd < -TRIP_MATCH_BEFORE_DAYS || dd > TRIP_MATCH_AFTER_DAYS) return null;
  const tol = tripMatchTolerance(entry);
  const diff = Math.abs(amount - usd);
  if (diff > tol + 1e-9) return null;
  const sim = tripMatchSimilar(entry.name, (bank.merchant_name || "") + " " + (bank.name || ""));
  const score = 0.55 * (1 - diff / tol) + 0.25 * (1 - Math.abs(dd) / 5) + 0.2 * sim + (entry.card ? 0.05 : 0);
  return Math.round(score * 1000) / 1000;
}

const TRIP_MATCH_ATM_RE = /\b(ATM|CAJERO|RETIRO)\b|WITHDRAW/i;

// Words or Plaid's category say ATM. X Money's ATM rows often carry only the machine's street
// address, so a withdrawal from a bank (depository) account can also match on amount alone.
export function tripMatchLooksAtm(bank) {
  return TRIP_MATCH_ATM_RE.test([bank && bank.name, bank && bank.merchant_name, bank && bank.plaid_category].filter(Boolean).join(" "));
}

// funding: { date, usd }   bank: as above plus account_type and plaid_category.
export function tripMatchAtmScore(funding, bank) {
  const amount = Number(bank && bank.amount), usd = Number(funding && funding.usd);
  if (!(amount > 0) || !(usd > 0)) return null;
  const atm = tripMatchLooksAtm(bank);
  if (!atm && bank.account_type !== "depository") return null;
  const f = tripMatchDayNum(funding.date), b = tripMatchDayNum(tripMatchBankDay(bank));
  if (f == null || b == null) return null;
  const dd = b - f;
  if (dd < -TRIP_MATCH_BEFORE_DAYS || dd > TRIP_MATCH_ATM_AFTER_DAYS) return null;
  const tol = atm ? Math.max(2, usd * 0.08) : Math.max(1, usd * 0.02);
  const diff = Math.abs(amount - usd);
  if (diff > tol + 1e-9) return null;
  const score = 0.6 * (1 - diff / tol) + 0.3 * (1 - Math.abs(dd) / 4) + (atm ? 0.1 : 0);
  return Math.round(score * 1000) / 1000;
}

// A credit that gives back an ATM withdrawal's fee: same account, up to $20, within 5 days after,
// and the bank calls it an ATM fee or a reimbursement. Shown next to the withdrawal; never written.
export function tripMatchIsAtmRefund(credit, atmBank) {
  const amount = Number(credit && credit.amount);
  if (!(amount < 0) || amount < -20 || !atmBank || credit.account_id !== atmBank.account_id) return false;
  const c = tripMatchDayNum(tripMatchBankDay(credit)), a = tripMatchDayNum(tripMatchBankDay(atmBank));
  if (c == null || a == null || c < a - 1 || c > a + 5) return false;
  return /\bATM\b|\bFEE|REIMBURS|REFUND|REBATE/i.test([credit.name, credit.merchant_name].filter(Boolean).join(" "))
    || /BANK_FEES/i.test(String(credit.plaid_category || ""));
}

// pairs: [{ a: left id, b: bank id, score }]. Greedy best-first, one-to-one, and a pair is taken
// only when no other free pairing for either side scores within tie of it.
// Returns { links: [{ a, b, score }], ambiguous: { [a]: [{ b, score }] } }.
export function tripMatchAssign(pairs, opts) {
  const min = opts && opts.min != null ? opts.min : TRIP_MATCH_MIN;
  const tie = opts && opts.tie != null ? opts.tie : TRIP_MATCH_TIE;
  const valid = (pairs || []).filter((p) => p && p.score != null && p.score >= min)
    .sort((x, y) => y.score - x.score || String(x.a).localeCompare(String(y.a)) || String(x.b).localeCompare(String(y.b)));
  const usedA = new Set(), usedB = new Set(), links = [];
  for (const p of valid) {
    if (usedA.has(p.a) || usedB.has(p.b)) continue;
    const rival = valid.some((q) => q !== p && p.score - q.score < tie &&
      ((q.a === p.a && !usedB.has(q.b)) || (q.b === p.b && !usedA.has(q.a))));
    if (rival) continue;
    links.push(p); usedA.add(p.a); usedB.add(p.b);
  }
  const ambiguous = {};
  for (const p of valid) {
    if (usedA.has(p.a) || usedB.has(p.b)) continue;
    (ambiguous[p.a] = ambiguous[p.a] || []).push({ b: p.b, score: p.score });
  }
  return { links, ambiguous };
}

async function tripMatchRows(db, sql, binds) {
  const stmt = db.prepare(sql);
  const res = await (binds && binds.length ? stmt.bind(...binds) : stmt).all();
  return (res && res.results) || [];
}

// Is migration 0018 in (and 0016/0017 under it)? Code keeps working without it.
export async function tripMatchSchema(db) {
  try {
    const cols = new Set((await tripMatchRows(db, "SELECT name FROM pragma_table_info('transactions')")).map((r) => r.name));
    const tables = new Set((await tripMatchRows(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('trip_card_matches', 'trip_match_rejects', 'trip_cash_funding', 'trip_atm_links')")).map((r) => r.name));
    return cols.has("trip_title") && cols.has("trip_card") && cols.has("trip_test") && cols.has("archive_reason") && tables.size === 4;
  } catch (e) {
    return false;
  }
}

const TRIP_MATCH_COUNTED = "t.removed = 0 AND COALESCE(t.archived, 0) = 0 AND t.replaced_by IS NULL";

// A typed card charge as the scorer wants it.
export function tripMatchEntry(row) {
  return { id: row.transaction_id, usd: Number(row.amount), currency: row.orig_currency && row.orig_currency !== "USD" ? row.orig_currency : "USD",
    date: row.date, name: row.merchant_name || row.name || "", card: row.trip_card || null, category: row.category || "" };
}

function tripMatchNorm(s) {
  return String(s || "").trim().toLowerCase();
}

// The bank rows that could still take a typed card charge (or an ATM funding row).
async function tripMatchBankRows(db, from, to, atm) {
  return tripMatchRows(db, `SELECT t.transaction_id, t.date, t.authorized_date, t.amount, t.name, t.merchant_name, t.account_id,
      t.category, t.category_source, t.pending, t.plaid_category, a.type AS account_type
    FROM transactions t LEFT JOIN accounts a ON a.account_id = t.account_id
    WHERE t.account_id NOT LIKE 'manual:%' AND ${TRIP_MATCH_COUNTED} AND t.amount > 0
      AND COALESCE(t.authorized_date, t.date) >= ? AND COALESCE(t.authorized_date, t.date) <= ?
      AND t.transaction_id NOT IN (SELECT bank_id FROM trip_card_matches)
      AND t.transaction_id NOT IN (SELECT bank_id FROM trip_cash_funding WHERE bank_id IS NOT NULL)
      ${atm ? "" : "AND t.transaction_id NOT IN (SELECT transaction_id FROM trip_atm_links) AND lower(COALESCE(t.category, '')) <> 'transfer'"}
    ORDER BY t.date, t.transaction_id LIMIT 400`, [from, to]);
}

// The automatic matcher never overwrites a category he chose himself, unless it is the trip's.
function tripMatchMayRefile(bank, tripCategory) {
  return !bank.category || bank.category_source !== "user" || tripMatchNorm(bank.category) === tripMatchNorm(tripCategory)
    || tripMatchNorm(bank.category) === "transfer";
}

// What the matcher would do now. Reads only.
export async function tripMatchPlan(db) {
  const rejects = await tripMatchRows(db, "SELECT kind, left_id, bank_id FROM trip_match_rejects");
  const rejected = new Set(rejects.map((r) => r.kind + "|" + r.left_id + "|" + r.bank_id));
  const out = { card: { entries: [], banks: [], links: [], ambiguous: {} }, atm: { funding: [], banks: [], links: [], ambiguous: {} } };

  const cardRows = await tripMatchRows(db, `SELECT t.transaction_id, t.date, t.amount, t.orig_currency, t.name, t.merchant_name, t.category, t.trip_card
    FROM transactions t
    WHERE t.account_id = ? AND t.source = 'manual' AND ${TRIP_MATCH_COUNTED} AND COALESCE(t.trip_test, 0) = 0 AND t.amount > 0
      AND t.transaction_id NOT IN (SELECT manual_id FROM trip_card_matches)
    ORDER BY t.date LIMIT 200`, [TRIP_MATCH_CARD_ACCOUNT]);
  if (cardRows.length) {
    const entries = cardRows.map(tripMatchEntry);
    const days = entries.map((e) => e.date).filter(Boolean).sort();
    const banks = (await tripMatchBankRows(db, tripMatchShift(days[0], -TRIP_MATCH_BEFORE_DAYS), tripMatchShift(days[days.length - 1], TRIP_MATCH_AFTER_DAYS), false))
      .filter((b) => !tripMatchLooksAtm(b));
    const pairs = [];
    for (const e of entries) for (const b of banks) {
      if (rejected.has("card|" + e.id + "|" + b.transaction_id) || !tripMatchMayRefile(b, e.category)) continue;
      const score = tripMatchCardScore(e, b);
      if (score != null) pairs.push({ a: e.id, b: b.transaction_id, score });
    }
    const r = tripMatchAssign(pairs);
    out.card = { entries, banks, links: r.links, ambiguous: r.ambiguous };
  }

  const funding = await tripMatchRows(db, `SELECT id, trip, date, cop, usd_cents FROM trip_cash_funding
    WHERE source = 'atm' AND test = 0 AND bank_id IS NULL ORDER BY date LIMIT 100`);
  if (funding.length) {
    const days = funding.map((f) => f.date).sort();
    const banks = await tripMatchBankRows(db, tripMatchShift(days[0], -TRIP_MATCH_BEFORE_DAYS), tripMatchShift(days[days.length - 1], TRIP_MATCH_ATM_AFTER_DAYS), true);
    const taken = new Set(out.card.links.map((l) => l.b));
    const pairs = [];
    for (const f of funding) for (const b of banks) {
      if (taken.has(b.transaction_id) || rejected.has("atm|" + f.id + "|" + b.transaction_id) || !tripMatchMayRefile(b, f.trip)) continue;
      const score = tripMatchAtmScore({ date: f.date, usd: Number(f.usd_cents) / 100 }, b);
      if (score != null) pairs.push({ a: f.id, b: b.transaction_id, score });
    }
    const r = tripMatchAssign(pairs);
    out.atm = { funding, banks, links: r.links, ambiguous: r.ambiguous };
  }
  return out;
}

// Link one typed card charge to one bank row. Every statement re-checks the match row, so a
// statement that finds nothing to do changes nothing.
export function tripMatchCardLinkStatements(manualId, bankId, status, score, now) {
  const fromManual = (expr) => "(SELECT " + expr + " FROM transactions m WHERE m.transaction_id = ?)";
  const linked = "EXISTS (SELECT 1 FROM trip_card_matches x WHERE x.manual_id = ? AND x.bank_id = ?)";
  return [
    { sql: `INSERT INTO trip_card_matches (manual_id, bank_id, status, score, matched_at, before_json)
        SELECT ?, t.transaction_id, ?, ?, ?, json_object('category', t.category, 'category_source', t.category_source, 'flagged', t.flagged,
          'trip_cat', t.trip_cat, 'trip_days', t.trip_days, 'note', t.note, 'trip_title', t.trip_title)
        FROM transactions t
        WHERE t.transaction_id = ? AND t.account_id NOT LIKE 'manual:%'
          AND EXISTS (SELECT 1 FROM transactions m WHERE m.transaction_id = ? AND m.account_id = '${TRIP_MATCH_CARD_ACCOUNT}' AND m.removed = 0 AND COALESCE(m.archived, 0) = 0)
        ON CONFLICT DO NOTHING`, binds: [manualId, status, score == null ? null : score, now, bankId, manualId] },
    { sql: `UPDATE transactions SET category = ${fromManual("m.category")}, category_source = 'user', flagged = 0,
          trip_cat = COALESCE(${fromManual("m.trip_cat")}, trip_cat),
          trip_days = COALESCE(${fromManual("m.trip_days")}, trip_days),
          trip_title = ${fromManual("COALESCE(NULLIF(m.merchant_name, ''), m.name)")},
          note = CASE WHEN COALESCE(note, '') = '' THEN ${fromManual("NULLIF(m.note, '')")} ELSE note END,
          updated_at = ?
        WHERE transaction_id = ? AND ${linked}`, binds: [manualId, manualId, manualId, manualId, manualId, now, bankId, manualId, bankId] },
    { sql: `UPDATE transactions SET archived = 1, archived_at = ?, archive_reason = 'trip-matched', replaced_by = ?, updated_at = ?
        WHERE transaction_id = ? AND account_id = '${TRIP_MATCH_CARD_ACCOUNT}' AND ${linked}`, binds: [now, bankId, now, manualId, manualId, bankId] },
    { sql: "DELETE FROM trip_match_rejects WHERE kind = 'card' AND left_id = ? AND bank_id = ?", binds: [manualId, bankId] },
  ];
}

// Undo of a card link: the bank row gets back what it had, the typed charge counts again, and
// the pair is remembered so the automatic matcher does not link it again.
export function tripMatchCardUnlinkStatements(manualId, now) {
  const before = (key) => "(SELECT json_extract(x.before_json, '$." + key + "') FROM trip_card_matches x WHERE x.manual_id = ?)";
  return [
    { sql: `INSERT OR IGNORE INTO trip_match_rejects (kind, left_id, bank_id, created_at)
        SELECT 'card', manual_id, bank_id, ? FROM trip_card_matches WHERE manual_id = ?`, binds: [now, manualId] },
    { sql: `UPDATE transactions SET category = ${before("category")}, category_source = ${before("category_source")},
          flagged = COALESCE(${before("flagged")}, 0), trip_cat = ${before("trip_cat")}, trip_days = ${before("trip_days")},
          note = ${before("note")}, trip_title = ${before("trip_title")}, updated_at = ?
        WHERE transaction_id = (SELECT bank_id FROM trip_card_matches WHERE manual_id = ?) AND account_id NOT LIKE 'manual:%'`,
    binds: [manualId, manualId, manualId, manualId, manualId, manualId, manualId, now, manualId] },
    { sql: `UPDATE transactions SET archived = 0, archived_at = NULL, archive_reason = NULL, replaced_by = NULL, updated_at = ?
        WHERE transaction_id = ? AND account_id = '${TRIP_MATCH_CARD_ACCOUNT}' AND archive_reason = 'trip-matched'`, binds: [now, manualId] },
    { sql: "DELETE FROM trip_card_matches WHERE manual_id = ?", binds: [manualId] },
  ];
}

// Link an ATM funding row to its withdrawal: real dollars from the bank, and the withdrawal
// becomes a Transfer (category from before kept in trip_atm_links for Undo).
export function tripMatchAtmLinkStatements(fundingId, bankId, now) {
  const linked = "EXISTS (SELECT 1 FROM trip_cash_funding f WHERE f.id = ? AND f.bank_id = ?)";
  return [
    { sql: `UPDATE trip_cash_funding SET bank_id = ?,
          usd_cents = COALESCE((SELECT CAST(ROUND(t.amount * 100) AS INTEGER) FROM transactions t WHERE t.transaction_id = ? AND t.amount > 0), usd_cents)
        WHERE id = ? AND test = 0 AND (bank_id IS NULL OR bank_id = ?)
          AND NOT EXISTS (SELECT 1 FROM trip_cash_funding o WHERE o.bank_id = ? AND o.id <> ?)`, binds: [bankId, bankId, fundingId, bankId, bankId, fundingId] },
    { sql: `INSERT OR IGNORE INTO trip_atm_links (transaction_id, before_category, before_source, before_flagged, linked_at)
        SELECT transaction_id, category, category_source, flagged, ? FROM transactions
        WHERE transaction_id = ? AND account_id NOT LIKE 'manual:%' AND lower(COALESCE(category, '')) <> 'transfer' AND ${linked}`,
    binds: [now, bankId, fundingId, bankId] },
    { sql: `UPDATE transactions SET category = 'Transfer', category_source = 'user', flagged = 0, updated_at = ?
        WHERE transaction_id = ? AND account_id NOT LIKE 'manual:%' AND lower(COALESCE(category, '')) <> 'transfer' AND ${linked}`,
    binds: [now, bankId, fundingId, bankId] },
    { sql: "DELETE FROM trip_match_rejects WHERE kind = 'atm' AND left_id = ? AND bank_id = ?", binds: [fundingId, bankId] },
  ];
}

// Undo of an ATM link: the withdrawal gets its category back if this page made it a Transfer,
// the funding row keeps its dollars and loses the link, and the pair is not linked again.
export function tripMatchAtmUnlinkStatements(fundingId, now) {
  const bank = "(SELECT bank_id FROM trip_cash_funding WHERE id = ?)";
  const before = (col) => "(SELECT l." + col + " FROM trip_atm_links l WHERE l.transaction_id = transactions.transaction_id)";
  return [
    { sql: `INSERT OR IGNORE INTO trip_match_rejects (kind, left_id, bank_id, created_at)
        SELECT 'atm', id, bank_id, ? FROM trip_cash_funding WHERE id = ? AND bank_id IS NOT NULL`, binds: [now, fundingId] },
    { sql: `UPDATE transactions SET category = ${before("before_category")}, category_source = ${before("before_source")},
          flagged = COALESCE(${before("before_flagged")}, 0), updated_at = ?
        WHERE transaction_id = ${bank} AND account_id NOT LIKE 'manual:%' AND lower(COALESCE(category, '')) = 'transfer'
          AND EXISTS (SELECT 1 FROM trip_atm_links l WHERE l.transaction_id = transactions.transaction_id)`, binds: [now, fundingId] },
    { sql: `DELETE FROM trip_atm_links WHERE transaction_id = ${bank}`, binds: [fundingId] },
    { sql: "UPDATE trip_cash_funding SET bank_id = NULL WHERE id = ?", binds: [fundingId] },
  ];
}

// A linked ATM row always carries the withdrawal's real dollars (a pending amount can change
// when it posts).
export const TRIP_MATCH_FUNDING_DOLLARS = `UPDATE trip_cash_funding
  SET usd_cents = (SELECT CAST(ROUND(t.amount * 100) AS INTEGER) FROM transactions t WHERE t.transaction_id = trip_cash_funding.bank_id)
  WHERE bank_id IS NOT NULL AND test = 0 AND EXISTS (
    SELECT 1 FROM transactions t WHERE t.transaction_id = trip_cash_funding.bank_id AND t.removed = 0 AND t.amount > 0
      AND CAST(ROUND(t.amount * 100) AS INTEGER) <> trip_cash_funding.usd_cents)`;

// When Plaid posts a pending charge it gets a new id: every trip link follows it.
export function tripMatchMoveStatements(postedId, pendingId) {
  return [
    { sql: "UPDATE OR IGNORE trip_card_matches SET bank_id = ? WHERE bank_id = ?", binds: [postedId, pendingId] },
    { sql: `UPDATE transactions SET replaced_by = ? WHERE account_id = '${TRIP_MATCH_CARD_ACCOUNT}' AND replaced_by = ?`, binds: [postedId, pendingId] },
    { sql: "UPDATE OR IGNORE trip_cash_funding SET bank_id = ? WHERE bank_id = ?", binds: [postedId, pendingId] },
    { sql: "UPDATE OR IGNORE trip_atm_links SET transaction_id = ? WHERE transaction_id = ?", binds: [postedId, pendingId] },
    { sql: "UPDATE OR IGNORE trip_match_rejects SET bank_id = ? WHERE bank_id = ?", binds: [postedId, pendingId] },
  ];
}

export async function tripMatchBatch(db, statements) {
  for (let i = 0; i < statements.length; i += 50) {
    const chunk = statements.slice(i, i + 50).map((s) => db.prepare(s.sql).bind(...(s.binds || [])));
    if (chunk.length) await db.batch(chunk);
  }
}

// Link everything that is clearly a match, and keep linked ATM rows at the withdrawal's dollars.
export async function tripMatchRun(db, opts) {
  if (!db || !(await tripMatchSchema(db))) return { ok: false, reason: "schema", card_links: 0, atm_links: 0, card_options: {}, atm_options: {} };
  const now = (opts && opts.now) || new Date().toISOString();
  const plan = await tripMatchPlan(db);
  const statements = [];
  for (const l of plan.card.links) statements.push(...tripMatchCardLinkStatements(l.a, l.b, "auto", l.score, now));
  for (const l of plan.atm.links) statements.push(...tripMatchAtmLinkStatements(l.a, l.b, now));
  statements.push({ sql: TRIP_MATCH_FUNDING_DOLLARS, binds: [] });
  await tripMatchBatch(db, statements);
  // A withdrawal that was linked or changed its dollars changes the trip's cash rate: price the
  // cash rows again (does nothing when nothing changed).
  const pool = await tripMatchPoolReprice(db);
  return { ok: true, card_links: plan.card.links.length, atm_links: plan.atm.links.length, pool,
    card_options: tripMatchOptions(plan.card.ambiguous, plan.card.banks), atm_options: tripMatchOptions(plan.atm.ambiguous, plan.atm.banks) };
}

// The close calls, with what the page needs to show each bank row as a choice.
export function tripMatchOptions(ambiguous, banks) {
  const byId = new Map((banks || []).map((b) => [b.transaction_id, b]));
  const out = {};
  for (const [left, list] of Object.entries(ambiguous || {})) {
    out[left] = list.slice(0, 4).map((o) => {
      const b = byId.get(o.b) || {};
      return { transaction_id: o.b, date: tripMatchBankDay(b), usd: Number(b.amount) || 0, name: b.merchant_name || b.name || "", pending: b.pending ? 1 : 0, score: o.score };
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The cash pool: what a trip's pesos cost, and so what each peso spent is worth.
//
//   Dollars paid for pesos = every trip_cash_funding row's dollars (a row linked to a bank or
//   X Money withdrawal uses that withdrawal's real amount, so a pending amount that changes when
//   it posts changes the pool). Pesos received = the sum of their pesos, including pesos that
//   cost nothing (source 'other', 0 dollars), which lower the rate on purpose.
//   Pool rate = pesos received / dollars paid. Every peso spent from cash (the wallets
//   manual:trip-cash and manual:free-cash) is worth pesos / pool rate, stored on the row
//   (amount, fx_rate) so the budget's trip category matches the Trip page. orig_amount and
//   orig_currency stay the pesos typed in.
//   Trip total = card and bank charges + dollars paid for pesos. The pesos still unspent are
//   worth the difference between the dollars paid and the cash rows' dollars ("pesos left").
//   Before any funding with dollars exists there is no pool rate: rows keep the temporary rate
//   they were saved with, and are priced again the moment funding is added.
//   "Pesos" here means the trip's own currency (Settings -> Trips, pesos when unset): any
//   non-dollar amount on the trip's cash rows.
// ---------------------------------------------------------------------------

export const TRIP_MATCH_TEMP_RATE = 3500;
const TRIP_MATCH_CASH_WALLETS = "('manual:trip-cash', 'manual:free-cash')";

// Pesos per dollar, to 4 decimals, or null when no dollars were paid.
export function tripMatchPoolRate(receivedCop, usdCents) {
  const cop = Number(receivedCop), cents = Number(usdCents);
  if (!(cop > 0) || !(cents > 0)) return null;
  return Math.round((cop / (cents / 100)) * 10000) / 10000;
}

// Dollars for pesos at a rate, to the cent, keeping the sign. null when there is no rate.
export function tripMatchPoolUsd(cop, rate) {
  const n = Number(cop), r = Number(rate);
  if (!Number.isFinite(n) || !(r > 0)) return null;
  return (n < 0 ? -1 : 1) * Math.round((Math.abs(n) / r) * 100) / 100;
}

// One trip's pool as stored now. Reads only.
export async function tripMatchPoolState(db, trip, test) {
  const norm = tripMatchNorm(trip), t = test ? 1 : 0;
  const funding = await tripMatchRows(db, `SELECT f.id, f.cop, f.bank_id,
      CASE WHEN b.transaction_id IS NOT NULL AND b.removed = 0 AND b.amount > 0 THEN CAST(ROUND(b.amount * 100) AS INTEGER) ELSE f.usd_cents END AS usd_cents
    FROM trip_cash_funding f LEFT JOIN transactions b ON b.transaction_id = f.bank_id
    WHERE lower(trim(f.trip)) = ? AND f.test = ?`, [norm, t]);
  // ATM fee refunds that came back for the linked withdrawals lower what the pesos cost.
  const refunds = t ? {} : await tripMatchPoolRefunds(db, funding.filter((f) => f.bank_id).map((f) => f.bank_id));
  for (const f of funding) f.refund_cents = f.bank_id ? Math.round((refunds[f.bank_id] || 0) * 100) : 0;
  const scope = t ? "t.removed = 0 AND t.trip_test = 1" : TRIP_MATCH_COUNTED + " AND COALESCE(t.trip_test, 0) = 0";
  const rows = await tripMatchRows(db, `SELECT t.transaction_id, t.account_id, t.amount, t.orig_amount, t.fx_rate FROM transactions t
    WHERE t.transaction_id LIKE 'trip:%' AND t.transaction_id NOT LIKE '%:in' AND t.account_id IN ${TRIP_MATCH_CASH_WALLETS}
      AND t.source = 'manual' AND t.orig_currency IS NOT NULL AND t.orig_currency <> 'USD' AND t.orig_amount IS NOT NULL
      AND lower(trim(t.category)) = ? AND ${scope}`, [norm]);
  const receivedCop = funding.reduce((n, f) => n + Number(f.cop), 0);
  const grossCents = funding.reduce((n, f) => n + Number(f.usd_cents), 0);
  const refundCents = funding.reduce((n, f) => n + Number(f.refund_cents || 0), 0);
  const usdCents = grossCents - refundCents;
  const spentCop = rows.reduce((n, r) => n + Number(r.orig_amount), 0);
  return { funding, rows, received_cop: receivedCop, usd_cents: usdCents, gross_usd_cents: grossCents, refund_cents: refundCents, rate: tripMatchPoolRate(receivedCop, usdCents),
    spent_cop: spentCop, left_cop: receivedCop - spentCop, short_cop: Math.max(0, spentCop - receivedCop) };
}

// Price every trip's cash rows at its pool rate, and each free-cash row's matching "Free cash
// used" Transfer to the same dollars (so the wallet still nets to zero). Writes only rows whose
// dollars or rate are not already right, so running it again changes nothing.
// opts: { trip, test } to do one pool only. Returns { pools, rows } (rows = cash rows changed).
export async function tripMatchPoolReprice(db, opts) {
  const pairs = await tripMatchRows(db, "SELECT DISTINCT trip, test FROM trip_cash_funding");
  const seen = new Set(), now = new Date().toISOString(), statements = [];
  let pools = 0, rows = 0;
  for (const p of pairs) {
    const key = tripMatchNorm(p.trip) + "|" + (p.test ? 1 : 0);
    if (seen.has(key)) continue;
    seen.add(key);
    if (opts && opts.trip != null && tripMatchNorm(opts.trip) !== tripMatchNorm(p.trip)) continue;
    if (opts && opts.test != null && Boolean(opts.test) !== Boolean(p.test)) continue;
    const pool = await tripMatchPoolState(db, p.trip, Boolean(p.test));
    if (!pool.rate) continue;
    pools++;
    for (const r of pool.rows) {
      const usd = tripMatchPoolUsd(r.orig_amount, pool.rate);
      if (usd == null) continue;
      if (Math.abs(Number(r.amount) - usd) < 0.0049 && r.fx_rate != null && Math.abs(Number(r.fx_rate) - pool.rate) < 0.00005) continue;
      rows++;
      statements.push({ sql: `UPDATE transactions SET amount = ?, fx_rate = ?, updated_at = ?
          WHERE transaction_id = ? AND account_id IN ${TRIP_MATCH_CASH_WALLETS} AND source = 'manual'`, binds: [usd, pool.rate, now, r.transaction_id] });
      statements.push({ sql: `UPDATE transactions SET amount = ?, fx_rate = ?, updated_at = ?
          WHERE transaction_id = ? AND account_id = 'manual:free-cash' AND source = 'manual'`, binds: [-usd, pool.rate, now, r.transaction_id + ":in"] });
    }
  }
  await tripMatchBatch(db, statements);
  return { pools, rows };
}

// ATM fee refunds (credits the bank paid back for a withdrawal's fee), by linked withdrawal id:
// { [bank id]: dollars refunded }. The same rule the Trip page uses to show them on the ATM row
// (tripMatchIsAtmRefund: same account, up to $20, from a day before to 5 days after), and each
// credit counts for one withdrawal only. Reads only; the credit keeps its own category.
export async function tripMatchPoolRefunds(db, bankIds) {
  const out = {};
  const ids = [...new Set((bankIds || []).filter(Boolean))];
  if (!ids.length) return out;
  const banks = await tripMatchRows(db, `SELECT transaction_id, account_id, date, authorized_date, amount, name, merchant_name, removed
    FROM transactions WHERE transaction_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)]);
  const live = banks.filter((b) => !b.removed).sort((a, b) => tripMatchBankDay(a).localeCompare(tripMatchBankDay(b)) || String(a.transaction_id).localeCompare(String(b.transaction_id)));
  if (!live.length) return out;
  const accounts = [...new Set(live.map((b) => b.account_id))];
  const days = live.map((b) => tripMatchBankDay(b)).sort();
  const credits = await tripMatchRows(db, `SELECT t.transaction_id, t.account_id, t.date, t.authorized_date, t.amount, t.name, t.merchant_name, t.plaid_category
    FROM transactions t WHERE t.account_id IN (SELECT value FROM json_each(?)) AND t.amount < 0 AND t.amount >= -20 AND ${TRIP_MATCH_COUNTED}
      AND COALESCE(t.authorized_date, t.date) >= ? AND COALESCE(t.authorized_date, t.date) <= ?
    ORDER BY t.date, t.transaction_id`, [JSON.stringify(accounts), tripMatchShift(days[0], -1), tripMatchShift(days[days.length - 1], 5)]);
  const used = new Set();
  for (const b of live) {
    let sum = 0;
    for (const c of credits) {
      if (used.has(c.transaction_id) || !tripMatchIsAtmRefund(c, b)) continue;
      used.add(c.transaction_id);
      sum += -Number(c.amount);
    }
    out[b.transaction_id] = Math.round(sum * 100) / 100;
  }
  return out;
}
