// Receipt-to-transaction matching rules, shared by both Workers.
//   bot/src/receipt_match.js imports this file as a module.
//   cf/build.py splices it into the website Worker with the "export" keywords removed,
//   so every name here must be unique across the website's spliced files.
// Pure functions only: no database, no network. Never writes a category or an amount.

export const DATE_BEFORE = 2;
export const DATE_AFTER = 5;
export const TIE_DELTA = 0.08;
export const AMOUNT_EPS = 0.009;

const STOP = new Set([
  "zelle", "payment", "from", "to", "the", "a", "an", "and", "with", "you",
  "received", "sent", "paid", "for", "conf", "confirmation", "chase", "bank",
  "of", "america", "bofa", "venmo", "paypal", "cash", "app", "square", "toast",
  "clover", "amazon", "order", "receipt", "money", "inc", "llc", "jpm", "via",
  "transfer", "debit", "credit", "card", "purchase",
]);

export function shiftDay(ymd, days) {
  const parts = String(ymd || "").slice(0, 10).split("-").map(Number);
  if (parts.length !== 3 || !parts[0]) return "";
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], 12, 0, 0));
  if (Number.isNaN(d.getTime())) return "";
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}

export function tokens(text) {
  const out = new Set();
  for (const raw of String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/)) {
    if (raw.length < 2 || STOP.has(raw) || /^\d+$/.test(raw)) continue;
    out.add(raw);
  }
  return out;
}

export function tokenSimilarity(a, b) {
  const left = a instanceof Set ? a : tokens(a);
  const right = b instanceof Set ? b : tokens(b);
  if (!left.size || !right.size) return 0;
  let inter = 0;
  for (const t of left) if (right.has(t)) inter++;
  return inter / (left.size + right.size - inter);
}

export function amountMatches(receiptAmount, txnAmount, direction) {
  const rec = Number(receiptAmount);
  const txn = Number(txnAmount);
  if (!Number.isFinite(rec) || !Number.isFinite(txn)) return false;
  if (Math.abs(Math.abs(txn) - rec) > AMOUNT_EPS) return false;
  if (direction === "in") return txn < 0;
  if (direction === "out") return txn > 0;
  return true;
}

export function inDateWindow(txnDate, receiptDate) {
  const txn = String(txnDate || "").slice(0, 10);
  const rec = String(receiptDate || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(txn) || !/^\d{4}-\d{2}-\d{2}$/.test(rec)) return false;
  const start = shiftDay(rec, -DATE_BEFORE);
  const end = shiftDay(rec, DATE_AFTER);
  return start && end && txn >= start && txn <= end;
}

export function receiptSearchText(row) {
  return [row.counterparty, row.merchant, row.memo].filter(Boolean).join(" ");
}

export function txnSearchText(row) {
  return [row.merchant_name, row.name].filter(Boolean).join(" ");
}

export function scoreCandidate(receipt, txn) {
  return tokenSimilarity(receiptSearchText(receipt), txnSearchText(txn));
}

// Pure assignment. receipts and transactions are plain rows. existing is
// { acceptedTx: Set, acceptedReceipts: Set, rejectedPairs: Set of "rid::tid" }.
export function chooseMatches(receipts, transactions, existing = {}) {
  const acceptedTx = existing.acceptedTx || new Set();
  const acceptedReceipts = existing.acceptedReceipts || new Set();
  const rejectedPairs = existing.rejectedPairs || new Set();
  const byReceipt = new Map();

  for (const rec of receipts) {
    if (acceptedReceipts.has(rec.id)) continue;
    if (rec.parse_status === "gmail_verify" || rec.parse_status === "no_amount") continue;
    if (rec.amount == null || !rec.txn_date) continue;
    const cands = [];
    for (const txn of transactions) {
      const tid = txn.transaction_id;
      if (!tid || acceptedTx.has(tid)) continue;
      if (rejectedPairs.has(rec.id + "::" + tid)) continue;
      if (Number(txn.removed) === 1) continue;
      if (!amountMatches(rec.amount, txn.amount, rec.direction)) continue;
      if (!inDateWindow(txn.date, rec.txn_date)) continue;
      cands.push({ txn, score: scoreCandidate(rec, txn) });
    }
    cands.sort((a, b) => b.score - a.score || String(a.txn.transaction_id).localeCompare(String(b.txn.transaction_id)));
    byReceipt.set(rec.id, { receipt: rec, cands });
  }

  const out = [];
  const usedTx = new Set(acceptedTx);
  const reservedTx = new Set();
  const assignedReceipts = new Set();

  // Ties first: a receipt whose top two scores are too close is ambiguous.
  for (const [rid, { cands }] of byReceipt) {
    if (cands.length < 2) continue;
    const top = cands.filter((c) => !usedTx.has(c.txn.transaction_id));
    if (top.length < 2) continue;
    if (top[0].score - top[1].score <= TIE_DELTA) {
      const tied = top.filter((c) => top[0].score - c.score <= TIE_DELTA);
      for (const c of tied) {
        out.push({ receipt_id: rid, transaction_id: c.txn.transaction_id, score: c.score, status: "ambiguous" });
        reservedTx.add(c.txn.transaction_id);
      }
      assignedReceipts.add(rid);
    }
  }

  // Unique best remaining, greedy by score, one-to-one.
  const unique = [];
  for (const [rid, { cands }] of byReceipt) {
    if (assignedReceipts.has(rid)) continue;
    const top = cands.filter((c) => !usedTx.has(c.txn.transaction_id) && !reservedTx.has(c.txn.transaction_id));
    if (!top.length) continue;
    unique.push({ rid, cand: top[0] });
  }
  unique.sort((a, b) => b.cand.score - a.cand.score || a.rid - b.rid);
  const claimed = new Set();
  for (const row of unique) {
    const tid = row.cand.txn.transaction_id;
    if (claimed.has(tid) || usedTx.has(tid)) continue;
    claimed.add(tid);
    usedTx.add(tid);
    out.push({ receipt_id: row.rid, transaction_id: tid, score: row.cand.score, status: "suggested" });
    assignedReceipts.add(row.rid);
  }
  return out;
}

// Why a receipt has no suggested charge, in the same terms chooseMatches uses. Read only:
// it explains, it never matches. transactions should cover the receipt's date +/- 30 days
// and may include pending rows (pending = 1). existing is the same shape chooseMatches takes,
// plus claimedTx: transaction ids another receipt's open suggestion already holds.
// firstTxnDate is the oldest stored bank charge ("" when unknown).
// Returns { code, ... }: no_amount, no_date, before_history, pending, direction, rejected,
// taken, date_off (with nearest_date), none.
export const EXPLAIN_SPAN = 30;
export function explainReceiptNoMatch(rec, transactions, existing = {}, firstTxnDate = "") {
  const acceptedTx = existing.acceptedTx || new Set();
  const rejectedPairs = existing.rejectedPairs || new Set();
  const claimedTx = existing.claimedTx || new Set();
  if (rec.parse_status === "no_amount" || rec.amount == null || !Number.isFinite(Number(rec.amount))) return { code: "no_amount" };
  const day = String(rec.txn_date || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { code: "no_date" };
  const first = String(firstTxnDate || "").slice(0, 10);
  if (first && shiftDay(day, DATE_AFTER) < first) return { code: "before_history", first_date: first };
  const sameAmount = transactions.filter((t) => Number(t.removed) !== 1
    && Math.abs(Math.abs(Number(t.amount)) - Number(rec.amount)) <= AMOUNT_EPS);
  const inWindow = sameAmount.filter((t) => inDateWindow(t.date, day));
  if (!inWindow.length) {
    let nearest = "";
    let best = Infinity;
    for (const t of sameAmount) {
      const gap = Math.abs(Date.parse(String(t.date).slice(0, 10)) - Date.parse(day));
      if (Number.isFinite(gap) && gap <= EXPLAIN_SPAN * 86400000 && (gap < best || (gap === best && t.date < nearest))) {
        best = gap; nearest = String(t.date).slice(0, 10);
      }
    }
    return nearest ? { code: "date_off", nearest_date: nearest } : { code: "none" };
  }
  const posted = inWindow.filter((t) => Number(t.pending) !== 1);
  if (!posted.length) return { code: "pending" };
  const rightWay = posted.filter((t) => amountMatches(rec.amount, t.amount, rec.direction));
  if (!rightWay.length) return { code: "direction" };
  const notRejected = rightWay.filter((t) => !rejectedPairs.has(rec.id + "::" + t.transaction_id));
  if (!notRejected.length) return { code: "rejected" };
  const free = notRejected.filter((t) => !acceptedTx.has(t.transaction_id) && !claimedTx.has(t.transaction_id));
  if (!free.length) return { code: "taken" };
  // A free charge exists, so the next matching run will suggest it.
  return { code: "waiting" };
}
