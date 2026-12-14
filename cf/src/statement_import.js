// American Express statement import for user-named manual accounts.
const IMPORT_MAX_BYTES = 1_000_000;
const IMPORT_MAX_ROWS = 2500;
const AMEX_COLUMNS = [
  "date", "description", "amount", "extended details",
  "appears on your statement as", "reference", "category",
];

class StatementError extends Error {
  constructor(code, row) {
    super(code);
    this.row = row;
  }
}

// CSV records can contain commas, escaped quotes, and newlines inside quotes.
function* statementRecords(text) {
  let row = [];
  let value = "";
  let state = "start";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (state === "quoted") {
      if (ch === '"' && text[i + 1] === '"') {
        value += ch;
        i++;
      } else if (ch === '"') {
        state = "closed";
      } else {
        value += ch;
      }
    } else if (ch === "," || ch === "\r" || ch === "\n") {
      row.push(value);
      value = "";
      state = "start";
      if (ch !== ",") {
        yield row;
        row = [];
        if (ch === "\r" && text[i + 1] === "\n") i++;
      }
    } else if (ch === '"' && state === "start") {
      state = "quoted";
    } else if (ch === '"' || state === "closed") {
      throw new StatementError("csv-format");
    } else {
      value += ch;
      state = "plain";
    }
  }
  if (state === "quoted") throw new StatementError("csv-format");
  if (row.length || state !== "start") yield [...row, value];
}

function amexDate(value) {
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  const iso = us ? us[3] + "-" + us[1].padStart(2, "0") + "-" + us[2].padStart(2, "0") : value;
  if (!isoDate(iso)) return null;
  const date = new Date(iso + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

function amexAmount(value) {
  // Plaid and Amex both use positive charges and negative credits.
  if (!/^[+-]?\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value)) return null;
  const amount = Number(value.replace(/[,$]/g, ""));
  return Math.abs(amount) <= 1e9 ? amount || 0 : null;
}

function* parseAmexStatement(text) {
  let header;
  let columns;
  let rowNumber = 0;
  try {
    for (const row of statementRecords(text.replace(/^\uFEFF/, ""))) {
      rowNumber++;
      if (row.every((value) => !value.trim())) continue;
      if (!header) {
        header = row.map((value) => value.trim().toLowerCase());
        columns = AMEX_COLUMNS.map((name) => header.indexOf(name));
        if (columns.includes(-1)) throw new StatementError("csv-header", rowNumber || 1);
        continue;
      }
      if (row.length !== header.length) throw new StatementError("csv-format", rowNumber);
      const [rawDate, rawName, rawAmount, details, statementName, rawReference, statementCategory] = columns.map((index) => row[index].trim());
      const date = amexDate(rawDate);
      const amount = amexAmount(rawAmount);
      const name = asText(rawName, 500);
      const reference = asOptionalText(rawReference, 300);
      if (!date || amount == null || !name || reference == null) throw new StatementError("csv-row", rowNumber);
      const note = [details, statementName !== name ? statementName : "", statementCategory].filter(Boolean).join("\n").slice(0, 500);
      yield { date, name, amount, note, reference: reference || null };
    }
    if (!header) throw new StatementError("csv-header", rowNumber || 1);
  } catch (e) {
    if (e instanceof StatementError && !e.row) e.row = rowNumber + 1;
    throw e;
  }
}

async function readStatementUpload(req) {
  if (!(req.headers.get("Content-Type") || "").toLowerCase().startsWith("application/json") || !req.body) {
    throw new StatementError("bad-input");
  }
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > IMPORT_MAX_BYTES) {
        await reader.cancel();
        throw new StatementError("csv-size");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  let upload;
  try { upload = JSON.parse(text + decoder.decode()); } catch { throw new StatementError("bad-json"); }
  const files = upload?.files;
  if (!Array.isArray(files) || !files.length || files.some((file) => typeof file !== "string")) {
    throw new StatementError("bad-input");
  }
  const name = asText(upload.account_name, 120);
  const mask = asOptionalText(upload.account_mask, 4);
  if (!name) throw new StatementError("csv-account-name");
  if (mask == null || (mask && !/^\d{4}$/.test(mask))) throw new StatementError("csv-account-mask");
  return { files, name, mask };
}

// Look up only manual accounts so a Plaid account with the same label is untouched.
const STATEMENT_ACCOUNT_SQL = `SELECT account_id FROM accounts
  WHERE item_id = 'manual' AND name = ? COLLATE NOCASE
  ORDER BY account_id LIMIT 1`;

const STATEMENT_ROWS_SQL = `SELECT CAST(key AS INTEGER) AS row_index,
  json_extract(value, '$.date') AS date, json_extract(value, '$.amount') AS amount,
  json_extract(value, '$.name') AS name, json_extract(value, '$.reference') AS reference,
  json_extract(value, '$.note') AS note, json_extract(value, '$.id') AS id
  FROM json_each(?)`;

// Use the statement reference when both rows have one. The date, amount and
// description are a fallback when either row lacks a reference.
// Both the read-only preview and the atomic insert use the same D1 checks.
const STATEMENT_DUPLICATE_SQL = `(
  (r.reference IS NOT NULL AND EXISTS (
    SELECT 1 FROM transactions t
    WHERE t.account_id = a.account_id AND t.statement_reference = r.reference
  )) OR EXISTS (
    SELECT 1 FROM transactions t
    WHERE t.account_id = a.account_id AND t.date = r.date AND t.amount = r.amount AND t.name = r.name
      AND (r.reference IS NULL OR t.statement_reference IS NULL)
  )
)`;

async function statementDuplicates(db, name, rows) {
  const found = await dbAll(db, `WITH account AS (${STATEMENT_ACCOUNT_SQL}), incoming AS (${STATEMENT_ROWS_SQL})
    SELECT r.row_index FROM incoming r CROSS JOIN account a WHERE ${STATEMENT_DUPLICATE_SQL}`,
  [name, JSON.stringify(rows)]);
  const existing = new Set(found.map((row) => row.row_index));
  const references = new Set();
  const descriptions = new Set();
  const descriptionsWithoutReference = new Set();
  return rows.map((row, i) => {
    const key = JSON.stringify([row.date, row.amount, row.name]);
    const sameDescription = row.reference ? descriptionsWithoutReference.has(key) : descriptions.has(key);
    if (existing.has(i) || references.has(row.reference) || sameDescription) return true;
    descriptions.add(key);
    if (row.reference) references.add(row.reference);
    else descriptionsWithoutReference.add(key);
    return false;
  });
}

async function postStatementImport(req, env, commit) {
  const missing = requireDb(env);
  if (missing) return missing;
  const rows = [];
  let file = 0;
  let upload;
  try {
    upload = await readStatementUpload(req);
    const { files } = upload;
    for (; file < files.length; file++) {
      for (const row of parseAmexStatement(files[file])) {
        if (rows.length === IMPORT_MAX_ROWS) throw new StatementError("csv-limit");
        rows.push(row);
      }
    }
    if (!rows.length) throw new StatementError("csv-empty");
  } catch (e) {
    if (!(e instanceof StatementError)) throw e;
    return jsonRes({ error: e.message, file, row: e.row }, e.message === "csv-size" ? 413 : 400);
  }

  const db = env.DB;
  const schema = await schemaOf(db);
  if (!schema.get("accounts").has("status") || !schema.get("transactions").has("source") ||
      !schema.get("transactions").has("statement_reference") || !hasDataVersion(schema)) {
    return jsonRes({ error: "csv-migration" }, 503);
  }
  const { name, mask } = upload;
  const duplicates = await statementDuplicates(db, name, rows);
  const fresh = rows.filter((_, i) => !duplicates[i]);
  if (!commit) {
    return jsonRes({
      rows: rows.map(({ date, name, amount }, i) => ({ date, name, amount, duplicate: duplicates[i] })),
      new_count: fresh.length,
      duplicate_count: rows.length - fresh.length,
    });
  }
  if (!fresh.length) return jsonRes({ imported: 0, duplicate_count: rows.length });

  // The batch creates the account and inserts transactions together. The insert
  // checks D1 again under the write transaction to handle concurrent imports.
  const now = isoNow();
  const hasNote = schema.get("transactions").has("note");
  const [, inserted] = await db.batch([
    db.prepare(`INSERT INTO accounts
      (account_id, item_id, name, type, subtype, mask, institution, status, first_seen_at, last_seen_at)
      SELECT ?, 'manual', ?, 'credit', 'credit card', ?, 'American Express', 'closed', ?, ?
      WHERE NOT EXISTS (${STATEMENT_ACCOUNT_SQL})`).bind("manual:" + crypto.randomUUID(), name, mask || null, now, now, name),
    db.prepare(`WITH account AS (${STATEMENT_ACCOUNT_SQL}), incoming AS (${STATEMENT_ROWS_SQL})
      INSERT INTO transactions
        (transaction_id, account_id, date, amount, iso_currency, name, merchant_name,
         source, statement_reference, created_at, updated_at${hasNote ? ", note" : ""})
      SELECT r.id, a.account_id, r.date, r.amount, 'USD', r.name, r.name,
             'csv_import', r.reference, ?, ?${hasNote ? ", r.note" : ""}
      FROM incoming r CROSS JOIN account a
      WHERE NOT ${STATEMENT_DUPLICATE_SQL}
      RETURNING transaction_id`).bind(
      name, JSON.stringify(fresh.map((row) => ({ ...row, id: "csv:" + crypto.randomUUID() }))), now, now),
  ]);

  // Migration 0006's triggers advance data_version on these inserts and on
  // subsequent category updates. The existing Rules action also covers imports.
  const imported = inserted.results.length;
  let rules_pending = false;
  if (imported) {
    try { rules_pending = !(await runBotRules(env)); } catch { rules_pending = true; }
  }
  return jsonRes({ imported, duplicate_count: rows.length - imported, rules_pending });
}
