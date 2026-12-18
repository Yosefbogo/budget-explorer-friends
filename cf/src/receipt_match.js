// Match extracted receipt fields to ledger transactions. Keep in step with
// budget-bot/src/receipt_match.js. Never writes a category.
// This Worker copy also has a body-less reparse helper (we do not store raw mail).
// Spliced into the Worker in front of books_api.js, so it uses that file's
// dbAll, dbRun, bumpDataVersion, and addDays. Do not redeclare them here.


function looksLikeEmailOrBank(value) {
  const s = String(value || "").trim();
  if (!s) return false;
  if (/@/.test(s)) return true;
  return /no\.?\s*reply|do-?not-?reply|noreply|alerts?@|chase\b|bank of america|\bbofa\b/i.test(s);
}

function reparseStoredReceipt(row) {
  const subject = String(row.subject || "");
  const merchant = String(row.merchant || "");
  if (row.parse_status === "gmail_verify") return { ...row, changed: false, reparse_note: "gmail_verify" };
  // Not a receipt (a newsletter or notice): hidden and never matched. A row the owner brought
  // back is "owner_kept" and is never judged again. (shared/receipt_matching.js)
  if (row.parse_status === "not_receipt" || row.parse_status === "owner_kept") return { ...row, changed: false, reparse_note: "" };
  if (storedLooksLikeNotReceipt(row)) return { ...row, parse_status: "not_receipt", changed: true, reparse_note: "not-receipt" };
  const next = {
    ...row,
    direction: row.direction || "",
    counterparty: row.counterparty || "",
    merchant,
    parse_status: row.parse_status,
    reparse_note: "",
  };
  const blob = subject + " " + merchant + " " + String(row.memo || "");
  if (!next.direction) {
    if (/you received|sent you|paid you|received money|payment from/i.test(blob)) next.direction = "in";
    else if (/you sent|you paid|order of|amount paid|receipt from|thanks for dining|thanks for visiting/i.test(blob)) next.direction = "out";
  }
  if (looksLikeEmailOrBank(next.merchant)) {
    if (next.counterparty) next.merchant = next.counterparty;
    else if (/zelle/i.test(blob)) next.merchant = "Zelle";
    else if (/venmo/i.test(blob)) next.merchant = "Venmo";
    else next.merchant = "Receipt";
    next.reparse_note = "cleared-from-header";
  }
  if (/zelle/i.test(subject) && !next.counterparty) next.reparse_note = (next.reparse_note ? next.reparse_note + "," : "") + "no-body";
  if (next.amount == null && row.parse_status !== "gmail_verify") next.parse_status = "no_amount";
  next.changed = next.direction !== (row.direction || "")
    || next.counterparty !== (row.counterparty || "")
    || next.merchant !== (row.merchant || "")
    || next.parse_status !== row.parse_status;
  return next;
}

// Matching rules (DATE_BEFORE, chooseMatches, ...) come from shared/receipt_matching.js,
// spliced in ahead of this file by cf/build.py.

async function tableExists(db, name) {
  try {
    const rows = await dbAll(db, "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?", [name]);
    return rows.length > 0;
  } catch (e) {
    const msg = String(e && e.message || e);
    if (/no such table/i.test(msg)) return false;
    throw e;
  }
}


async function receiptColumns(db) {
  try {
    const rows = await dbAll(db, "PRAGMA table_info(receipt_messages)");
    return new Set(rows.map((r) => r.name));
  } catch {
    return new Set();
  }
}

async function matchReceipts(env) {
  const db = env && env.DB;
  if (!db) return { matched: 0, reason: "no-db" };
  if (!(await tableExists(db, "receipt_matches")) || !(await tableExists(db, "receipt_messages"))) {
    return { matched: 0, reason: "no-table" };
  }
  const rcols = await receiptColumns(db);
  const receipts = await dbAll(
    db,
    "SELECT id, amount, txn_date, merchant, memo, parse_status"
    + (rcols.has("direction") ? ", direction, counterparty" : "")
    + " FROM receipt_messages"
    // A receipt the owner dismissed is never matched (migration 0013).
    + (rcols.has("dismissed") ? " WHERE COALESCE(dismissed, 0) = 0" : "")
  );
  const existing = await dbAll(db, "SELECT receipt_id, transaction_id, status FROM receipt_matches");
  const acceptedTx = new Set();
  const acceptedReceipts = new Set();
  const rejectedPairs = new Set();
  for (const row of existing) {
    if (row.status === "accepted") {
      acceptedTx.add(row.transaction_id);
      acceptedReceipts.add(row.receipt_id);
    } else if (row.status === "rejected") {
      rejectedPairs.add(row.receipt_id + "::" + row.transaction_id);
    }
  }
  if (!receipts.length) return { matched: 0, assignments: [] };
  const dates = receipts.map((r) => r.txn_date).filter((d) => d);
  const minDate = addDays(dates.reduce((a, b) => (a && a < b ? a : b), dates[0]), -DATE_BEFORE);
  const maxDate = addDays(dates.reduce((a, b) => (a && a > b ? a : b), dates[0]), DATE_AFTER);
  // Only charges the owner can see and that will not change id: posted, not removed, not
  // archived. (A pending charge gets a new id when it posts, which would orphan the match.)
  const txCols = new Set((await dbAll(db, "SELECT name FROM pragma_table_info('transactions')")).map((r) => r.name));
  const visible = (txCols.has("pending") ? " AND COALESCE(pending, 0) = 0" : "")
    + (txCols.has("archived") ? " AND COALESCE(archived, 0) = 0" : "");
  const transactions = minDate && maxDate
    ? await dbAll(
      db,
      "SELECT transaction_id, date, amount, name, merchant_name, COALESCE(removed, 0) AS removed FROM transactions WHERE date >= ? AND date <= ?" + visible,
      [minDate, maxDate]
    )
    : [];
  const assignments = chooseMatches(receipts, transactions, { acceptedTx, acceptedReceipts, rejectedPairs });
  const now = new Date().toISOString();
  // Replace suggested/ambiguous rows for receipts we considered, except accepted/rejected.
  const considered = new Set(receipts.filter((r) => !acceptedReceipts.has(r.id)).map((r) => r.id));
  // In chunks: D1 allows at most 100 bound values per statement, and this list grows with
  // every receipt that is never accepted.
  let cleared = 0;
  const ids = [...considered];
  for (let i = 0; i < ids.length; i += 80) {
    const chunk = ids.slice(i, i + 80);
    const res = await dbRun(
      db,
      "DELETE FROM receipt_matches WHERE status IN ('suggested', 'ambiguous') AND receipt_id IN (" + chunk.map(() => "?").join(",") + ")",
      chunk
    );
    cleared += Number((res && res.meta && res.meta.changes) || 0);
  }
  for (const row of assignments) {
    await dbRun(
      db,
      "INSERT INTO receipt_matches (receipt_id, transaction_id, score, status, created_at) VALUES (?, ?, ?, ?, ?) "
      + "ON CONFLICT(receipt_id, transaction_id) DO UPDATE SET score = excluded.score, status = excluded.status",
      [row.receipt_id, row.transaction_id, row.score, row.status, now]
    );
  }
  // Pages cache by data_version and receipt tables have no trigger, so bump, but only when
  // the open suggestions actually changed (every sync re-runs this; an unchanged result
  // must not make every page download everything again).
  const key = (r) => r.receipt_id + "::" + r.transaction_id + "::" + r.status;
  const before = existing.filter((r) => r.status === "suggested" || r.status === "ambiguous").map(key).sort().join("|");
  if (cleared || assignments.length) {
    const kept = existing.filter((r) => (r.status === "suggested" || r.status === "ambiguous") && !considered.has(r.receipt_id)).map(key);
    const afterAll = [...kept, ...assignments.map(key)].sort().join("|");
    if (afterAll !== before) await bumpDataVersion(db);
  }
  return { matched: assignments.length, assignments };
}

async function reparseStoredReceipts(env) {
  const db = env && env.DB;
  if (!db) return { updated: 0, notes: [], reason: "no-db" };
  if (!(await tableExists(db, "receipt_messages"))) return { updated: 0, notes: [], reason: "no-table" };
  const cols = await receiptColumns(db);
  const rows = await dbAll(db, "SELECT * FROM receipt_messages ORDER BY id");
  const notes = [];
  let updated = 0;
  // A receipt the owner matched to a charge is a receipt; it is never moved out.
  let confirmed = new Set();
  try {
    confirmed = new Set((await dbAll(db, "SELECT receipt_id FROM receipt_matches WHERE status = 'accepted'")).map((r) => r.receipt_id));
  } catch (e) {
    if (!/no such table/i.test(String(e && e.message || e))) throw e;
  }
  for (const row of rows) {
    const next = reparseStoredReceipt(row);
    if (next.parse_status === "not_receipt" && row.parse_status !== "not_receipt" && confirmed.has(row.id)) continue;
    if (next.reparse_note) notes.push({ id: row.id, note: next.reparse_note, subject: row.subject });
    if (!next.changed) continue;
    const sets = [];
    const binds = [];
    if (cols.has("direction") && next.direction !== (row.direction || "")) {
      sets.push("direction = ?"); binds.push(next.direction || null);
    }
    if (cols.has("counterparty") && next.counterparty !== (row.counterparty || "")) {
      sets.push("counterparty = ?"); binds.push(next.counterparty || null);
    }
    if (next.merchant !== (row.merchant || "")) {
      sets.push("merchant = ?"); binds.push(next.merchant || null);
    }
    if (next.parse_status !== row.parse_status) {
      sets.push("parse_status = ?"); binds.push(next.parse_status);
    }
    if (!sets.length) continue;
    binds.push(row.id);
    await dbRun(db, "UPDATE receipt_messages SET " + sets.join(", ") + " WHERE id = ?", binds);
    updated++;
  }
  if (updated) await bumpDataVersion(db);
  const matched = await matchReceipts(env);
  return { updated, notes, matched };
}

async function setMatchStatus(env, { receipt_id, transaction_id, status }) {
  const db = env && env.DB;
  if (!db) return { ok: false, error: "no-db" };
  if (status !== "accepted" && status !== "rejected") return { ok: false, error: "bad-status" };
  const rid = Number(receipt_id);
  const tid = String(transaction_id || "");
  if (!Number.isInteger(rid) || rid < 1 || !tid || tid.length > 200) return { ok: false, error: "bad-input" };
  if (!(await tableExists(db, "receipt_matches"))) return { ok: false, error: "no-table" };
  const now = new Date().toISOString();
  await dbRun(
    db,
    "INSERT INTO receipt_matches (receipt_id, transaction_id, score, status, created_at) VALUES (?, ?, ?, ?, ?) "
    + "ON CONFLICT(receipt_id, transaction_id) DO UPDATE SET status = excluded.status",
    [rid, tid, 0, status, now]
  );
  if (status === "accepted") {
    await dbRun(
      db,
      "UPDATE receipt_matches SET status = 'rejected' WHERE receipt_id = ? AND transaction_id <> ? AND status IN ('suggested', 'ambiguous')",
      [rid, tid]
    );
  }
  await bumpDataVersion(db);
  return { ok: true, receipt_id: rid, transaction_id: tid, status };
}
