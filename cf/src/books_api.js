// Bank books API. Reads and writes D1 (budget-db) and calls the budget-bot
// Worker over the BUDGET_BOT service binding (entrypoint BudgetBotRPC).
// Every request, including writes, calls authenticate (a verified Cloudflare Access sign-in). This file is spliced
// into the Worker; it is not a separate module.
//
// Amounts use Plaid's sign: positive is money out, negative is money in.
// budget-bot migration 0002 (applied on budget-db):
//   budgets(month, category, assigned)
//   categories.group_name, categories.sort_order
//   rules: id, field (nullable), match_type, pattern, category, priority,
//          amount_min, amount_max, account_mask, created_from_transaction_id,
//          created_at, updated_at
// A larger rules.priority is tried first. Same priority keeps the smaller id.
// If a 0002 column is missing, the page still loads and names the gap.
// Skipped review cards are stored in BX_PREFS. There is no skipped column.
//
// budget-bot keeps data_version(id = 1, version INTEGER) and bumps it with triggers
// on writes to transactions, accounts, items, rules, categories, and account_balances.
// When that table is present, the ETag is the version (one row) instead of a stamp
// that re-reads every transaction. This worker bumps the version after a budget
// edit, because budgets are not in that trigger list. Until the table exists, the
// older multi-table stamp is used, so a database from before that migration still works.

const BOOKS_TABLES = new Set(["transactions", "accounts", "categories", "rules", "budgets", "data_version"]);
const MATCH_TYPES = new Set(["contains", "exact", "prefix"]);
const RULE_FIELDS = new Set(["merchant_name", "name", "plaid_category"]);

function qident(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error("bad-column");
  return '"' + name + '"';
}

function booksLog(fields) {
  try { console.log(JSON.stringify({ event: "books", ...fields })); } catch (e) {}
}

function booksPath(pathname) {
  let p = pathname || "/";
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function isBooksPath(pathname) {
  const p = booksPath(pathname);
  return p === "/api/books" || p.startsWith("/api/books/");
}

function unauthorized() {
  return jsonRes({ error: "unauthorized" }, 403);
}

function originAllowed(req) {
  const origin = req.headers.get("Origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch (e) {
    return false;
  }
}

async function requireBooksUser(req, env) {
  // A verified Cloudflare Access sign-in (verifyAccess in worker_head.js).
  const v = await authenticate(req, env);
  if (!v.ok) return { ok: false, res: unauthorized() };
  if (!v.email) return { ok: false, res: jsonRes({ error: "no-email" }, 401) };
  if (!originAllowed(req)) return { ok: false, res: jsonRes({ error: "bad-origin" }, 403) };
  return { ok: true, email: v.email };
}

async function readJsonBody(req) {
  const text = await req.text();
  if (text.length > 65536) return { error: "too-large" };
  if (!text) return { value: {} };
  try { return { value: JSON.parse(text) }; } catch (e) { return { error: "bad-json" }; }
}

function asText(v, max) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s.length > max) return null;
  return s;
}

function asOptionalText(v, max) {
  if (v == null || v === "") return "";
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s.length > max) return null;
  return s;
}

function asId(v) {
  return asText(v, 200);
}

function asMoney(v) {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v * 100) / 100;
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Math.round(Number(v) * 100) / 100;
  return null;
}

function asOptionalMoney(v) {
  if (v == null || v === "") return null;
  return asMoney(v);
}

function isoNow() {
  return new Date().toISOString();
}

function todayET() {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch (e) {
    return new Date().toISOString().slice(0, 10);
  }
}

function monthKey(d) {
  return /^\d{4}-\d{2}$/.test(d || "") ? d : null;
}

function monthBounds(ym) {
  const key = monthKey(ym);
  if (!key) return null;
  const y = Number(key.slice(0, 4));
  const m = Number(key.slice(5, 7));
  if (m < 1 || m > 12 || y < 2000 || y > 2100) return null;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, "0");
  const dd = String(last).padStart(2, "0");
  return { from: y + "-" + mm + "-01", to: y + "-" + mm + "-" + dd };
}

function isoDate(v) {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

function warn(list, code) {
  if (code && list.indexOf(code) < 0) list.push(code);
}

// data_version, the balance tables, and items are probed here too, so Net Worth
// does not ask sqlite_master on every request. A missing table comes back with no columns.
const SCHEMA_TABLES = ["transactions", "accounts", "categories", "rules", "budgets", "data_version", "account_balances", "account_balance_history", "items"];
const schemaCache = new WeakMap();
const dayOrderProbeAfter = new WeakMap();
// These follow the data stamp, which changes whenever the underlying rows change.
const categoryCache = new WeakMap();
const accountCache = new WeakMap();
const quietCache = new WeakMap();
const monthCache = new WeakMap();

function emptySchema() {
  return new Map(SCHEMA_TABLES.map((table) => [table, new Map()]));
}

async function probeSchema(db) {
  const stmts = SCHEMA_TABLES.map((table) => db.prepare('SELECT name, "notnull" AS nn FROM pragma_table_info(?)').bind(table));
  const results = typeof db.batch === "function"
    ? await db.batch(stmts)
    : await Promise.all(stmts.map((stmt) => stmt.all()));
  const schema = new Map();
  SCHEMA_TABLES.forEach((table, i) => {
    const cols = new Map();
    for (const row of (results[i] && results[i].results) || []) {
      if (row && row.name) cols.set(row.name, { notnull: !!row.nn });
    }
    schema.set(table, cols);
  });
  return schema;
}

async function schemaOf(db) {
  if (!db) return emptySchema();
  const hit = schemaCache.get(db);
  if (hit && hit.expires > Date.now()) return hit.schema;
  try {
    const schema = await probeSchema(db);
    // A hand-applied migration can arrive after the Worker is already serving requests.
    // Cached for good only once every migration this code knows about is in (0010 is the latest).
    const settled = archiveReady(schema.get("transactions")) && schema.get("transactions").has("income_source") && schema.get("rules").has("income_source");
    schemaCache.set(db, { schema, expires: settled ? Infinity : Date.now() + 30000 });
    return schema;
  } catch (e) {
    booksLog({ op: "schema", ok: false });
    return emptySchema();
  }
}

async function tableInfo(db, table) {
  if (!BOOKS_TABLES.has(table)) return new Map();
  const schema = await schemaOf(db);
  return schema.get(table) || new Map();
}

function etagOf(text) {
  let h = 2166136261;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return '"' + (h >>> 0).toString(16) + '"';
}

function booksIfNoneMatch(req, etag) {
  const raw = req.headers.get("If-None-Match") || "";
  if (!raw) return false;
  if (raw.trim() === "*") return true;
  return raw.split(",").some((part) => part.trim().replace(/^W\//i, "") === etag);
}

function booksCacheHeaders(etag, extra) {
  return {
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cache-Control": "private, no-cache",
    ETag: etag,
    Vary: "Cf-Access-Jwt-Assertion",
    ...(extra || {}),
  };
}

function notModified(etag, extra) {
  return new Response(null, { status: 304, headers: booksCacheHeaders(etag, extra) });
}

function booksJson(obj, etag) {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { ...booksCacheHeaders(etag), "Content-Type": "application/json; charset=utf-8" },
  });
}

function hasDataVersion(schema) {
  const cols = schema && schema.get("data_version");
  return !!(cols && cols.has("version"));
}

function tableReady(schema, name) {
  const cols = schema && schema.get(name);
  return !!(cols && cols.size);
}

async function dataStamp(db, schema) {
  const build = typeof BUILT === "string" ? BUILT : "";
  // One indexed row. The triggers (and the budget bump below) are what make it
  // change, so a 304 no longer re-reads the transaction table.
  if (hasDataVersion(schema)) {
    const row = await dbFirst(db, "SELECT version FROM data_version WHERE id = 1");
    const version = row && row.version != null ? String(row.version) : "0";
    return build + "|v" + version;
  }
  const selects = [];
  const addTable = (table, exprs) => {
    const cols = schema.get(table);
    if (!cols || !cols.size) return;
    for (const expr of exprs) {
      if (expr.needs && !expr.needs.every((name) => cols.has(name))) continue;
      selects.push(expr.sql);
    }
  };
  addTable("transactions", [
    { needs: ["updated_at"], sql: "(SELECT MAX(updated_at) FROM transactions)" },
    { needs: [], sql: "(SELECT COUNT(*) FROM transactions)" },
  ]);
  addTable("rules", [
    { needs: ["updated_at"], sql: "(SELECT MAX(updated_at) FROM rules)" },
    { needs: [], sql: "(SELECT COUNT(*) FROM rules)" },
  ]);
  // A plain SUM(assigned) misses offsetting edits (A +10, B -10), so weight each
  // amount by its row's month and category text as well.
  addTable("budgets", [
    { needs: ["assigned"], sql: "(SELECT COALESCE(SUM(assigned), 0) FROM budgets)" },
    { needs: ["assigned", "category", "month"], sql: "(SELECT COALESCE(SUM(assigned * (length(category) * 31 + unicode(category) + CAST(substr(month, 6, 2) AS INTEGER) * 997)), 0) FROM budgets)" },
    { needs: [], sql: "(SELECT COUNT(*) FROM budgets)" },
  ]);
  // Categories is a small table; fold every column the pages read into the stamp.
  const catCols = schema.get("categories") || new Map();
  const catParts = ["name", "group_name", "sort_order", "is_internal", "is_income"].filter((c) => catCols.has(c)).map((c) => "COALESCE(" + qident(c) + ", '')");
  addTable("categories", [
    { needs: ["updated_at"], sql: "(SELECT MAX(updated_at) FROM categories)" },
    { needs: ["name"], sql: "(SELECT group_concat(" + (catParts.join(" || '~' || ") || "name") + ", '|') FROM categories)" },
    { needs: [], sql: "(SELECT COUNT(*) FROM categories)" },
  ]);
  addTable("accounts", [
    { needs: ["updated_at"], sql: "(SELECT MAX(updated_at) FROM accounts)" },
    { needs: ["nickname"], sql: "(SELECT group_concat(COALESCE(nickname, ''), '|') FROM accounts)" },
    { needs: ["status"], sql: "(SELECT group_concat(COALESCE(status, ''), '|') FROM accounts)" },
    { needs: [], sql: "(SELECT COUNT(*) FROM accounts)" },
  ]);
  // The build stamp changes the etag after every deploy, so a browser never
  // revalidates an old response shape against new code.
  if (!selects.length) return build + "|0";
  const row = await dbFirst(db, "SELECT " + selects.map((sql, i) => sql + " AS c" + i).join(", "));
  if (!row) return build + "|0";
  return build + "|" + selects.map((_, i) => (row["c" + i] == null ? "" : String(row["c" + i]))).join("|");
}

async function etagGate(req, env, scope) {
  const missing = requireDb(env);
  if (missing) return { error: missing };
  const schema = await schemaOf(env.DB);
  const stamp = await dataStamp(env.DB, schema);
  const archiveSchema = archiveReady(schema.get("transactions")) ? "|archive" : "";
  const etag = etagOf(scope + "|" + stamp + archiveSchema);
  if (req.method === "GET" && booksIfNoneMatch(req, etag)) return { etag, schema, stamp, response: notModified(etag) };
  return { etag, schema, stamp };
}

function hasCol(cols, name) {
  return !!(cols && cols.has(name));
}

function hasDayOrder(cols) {
  return hasCol(cols, "day_order") && hasCol(cols, "day_order_date");
}

async function dayOrderSchema(db) {
  const schema = await schemaOf(db);
  const cols = schema.get("transactions");
  if (hasDayOrder(cols)) return schema;
  // An additive migration can be applied while the Worker is still warm.
  const now = Date.now();
  const next = dayOrderProbeAfter.get(db);
  if (next === undefined) dayOrderProbeAfter.set(db, now + 30000);
  else if (now >= next) {
    dayOrderProbeAfter.set(db, now + 30000);
    schemaCache.delete(db);
    return schemaOf(db);
  }
  return schema;
}

const DAY_ORDER_SQL = "CASE WHEN t.day_order_date = t.date THEN t.day_order END ASC NULLS LAST, ";

// Accounts the live budget still counts. merged, hidden and deleted are duplicates
// or accounts the owner took out. missing still counts: the bank stopped sending
// it, and the page says so. When the column is not there yet, every account counts.
const QUIET_ACCOUNT_STATUSES = ["merged", "hidden", "deleted"];

function accountStatusValue(value) {
  const s = String(value || "").trim().toLowerCase();
  if (s === "active" || s === "closed" || s === "missing" || s === "merged" || s === "hidden" || s === "deleted") return s;
  return s ? "active" : "";
}

function accountIsQuiet(status) {
  return QUIET_ACCOUNT_STATUSES.indexOf(String(status || "").toLowerCase()) >= 0;
}

function sqlQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

// Quiet account ids, once per data version. An empty list means nothing is excluded.
// Cached across requests that share a stamp so a filter change does not re-read accounts.
async function quietAccountIds(db, schema, cacheKey) {
  const aCols = (schema && schema.get("accounts")) || new Map();
  if (!hasCol(aCols, "account_id") || !hasCol(aCols, "status")) return [];
  if (cacheKey) {
    const hit = quietCache.get(db);
    if (hit && hit.key === cacheKey) return hit.ids;
  }
  const rows = await dbAll(db, "SELECT account_id FROM accounts WHERE lower(COALESCE(status, '')) IN ('merged', 'hidden', 'deleted')");
  const ids = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || row.account_id == null) continue;
    const id = String(row.account_id);
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (cacheKey) quietCache.set(db, { key: cacheKey, ids });
  return ids;
}

// SQL fragments for "this row still belongs in a total". Queries alias transactions as t.
// Each piece is omitted when its column has not been added yet, so an older database
// keeps working. Quiet accounts are an inlined id list (built once), not a lookup per row.
// A transaction with no account_id still counts: the old per-row lookup did not exclude it,
// and "NULL NOT IN (...)" would have.
function countedTxnFilters(tCols, aCols, quietIds, alias = "t") {
  const col = (name) => alias + "." + name;
  const parts = [];
  if (hasCol(tCols, "removed")) parts.push("COALESCE(" + col("removed") + ", 0) = 0");
  if (hasCol(tCols, "archived")) parts.push("COALESCE(" + col("archived") + ", 0) = 0");
  if (hasCol(tCols, "replaced_by")) parts.push("(" + col("replaced_by") + " IS NULL OR TRIM(COALESCE(" + col("replaced_by") + ", '')) = '')");
  // Trip Mode's Test entries never count, even in lists that show archived rows.
  if (hasCol(tCols, "trip_test")) parts.push("COALESCE(" + col("trip_test") + ", 0) = 0");
  const ids = Array.isArray(quietIds) ? quietIds : [];
  if (hasCol(tCols, "account_id") && ids.length) {
    parts.push("(" + col("account_id") + " IS NULL OR " + col("account_id") + " NOT IN (" + ids.map(sqlQuote).join(", ") + "))");
  }
  return parts;
}

async function countedParts(db, schema, cacheKey, tCols, aCols) {
  return countedTxnFilters(tCols, aCols, await quietAccountIds(db, schema, cacheKey));
}

// "Count in month" (MONEY_RULES.md rule 8): a transaction can be counted in a month
// other than the one the bank posted it in, e.g. December rent paid in November, or a
// late paycheck for the month it covers. transactions.budget_month (YYYY-MM) holds the
// choice; the row then counts as if dated the 1st of that month. This is the date every
// total, month filter and month list uses. The real bank date stays in transactions.date
// and is what lists show and sort by.
function countDateSql(tCols) {
  return hasCol(tCols, "budget_month") ? "COALESCE(NULLIF(t.budget_month, '') || '-01', t.date)" : "t.date";
}

function monthListSql(parts, tCols) {
  const d = countDateSql(tCols);
  return "SELECT DISTINCT substr(" + d + ", 1, 7) AS month FROM transactions t WHERE t.date IS NOT NULL" + (parts.length ? " AND " + parts.join(" AND ") : "") + " ORDER BY month DESC";
}

function monthListFrom(rows) {
  return rows.map((r) => r.month).filter((m) => /^\d{4}-\d{2}$/.test(m || ""));
}

function cachedMonths(db, key) {
  if (!key) return null;
  const hit = monthCache.get(db);
  return hit && hit.key === key ? hit.months : null;
}

function storeMonths(db, key, months) {
  if (key) monthCache.set(db, { key, months });
}

function dbChanges(result) {
  if (!result) return 0;
  if (result.meta && typeof result.meta.changes === "number") return result.meta.changes;
  if (typeof result.changes === "number") return result.changes;
  return 0;
}

function dbLastId(result) {
  if (!result || !result.meta) return null;
  if (result.meta.last_row_id != null) return result.meta.last_row_id;
  if (result.meta.last_rowid != null) return result.meta.last_rowid;
  return null;
}

async function dbAll(db, sql, binds) {
  const s = db.prepare(sql);
  const res = binds && binds.length ? await s.bind(...binds).all() : await s.all();
  return (res && res.results) || [];
}

async function dbFirst(db, sql, binds) {
  const s = db.prepare(sql);
  const row = binds && binds.length ? await s.bind(...binds).first() : await s.first();
  return row || null;
}

async function dbRun(db, sql, binds) {
  const s = db.prepare(sql);
  return binds && binds.length ? await s.bind(...binds).run() : await s.run();
}

// One round trip for the statements a page needs together. D1's batch runs them
// in order and returns each statement's rows. Without batch, run them one by one.
async function dbBatch(db, jobs) {
  if (!jobs.length) return [];
  if (typeof db.batch === "function") {
    const stmts = jobs.map((job) => {
      const stmt = db.prepare(job.sql);
      return job.binds && job.binds.length ? stmt.bind(...job.binds) : stmt;
    });
    const results = await db.batch(stmts);
    return (results || []).map((res) => (res && res.results) || []);
  }
  const out = [];
  for (const job of jobs) out.push(await dbAll(db, job.sql, job.binds));
  return out;
}

function requireDb(env) {
  if (!env || !env.DB || typeof env.DB.prepare !== "function") return jsonRes({ error: "db-unbound" }, 503);
  return null;
}

function merchantOf(row) {
  const m = row && (row.merchant_name || row.name) || "";
  return String(m || "").trim();
}

function publicTxn(row) {
  return {
    transaction_id: row.transaction_id,
    date: row.date || null,
    amount: row.amount == null ? null : Number(row.amount),
    name: row.name || "",
    merchant_name: row.merchant_name || "",
    merchant: merchantOf(row),
    pending: row.pending ? 1 : 0,
    category: row.category || "",
    income_source: row.income_source || "",
    category_source: row.category_source || null,
    flagged: row.flagged ? 1 : 0,
    note: row.note || "",
    budget_month: row.budget_month || "",
    ...(row.moved_out == null ? {} : { moved_out: row.moved_out ? 1 : 0 }),
    account_id: row.account_id || null,
    account_name: row.account_name || "",
    account_mask: row.account_mask || "",
    account_type: row.account_type || "",
    institution: row.institution || "",
    ...(row.archived === undefined ? {} : { archived: row.archived ? 1 : 0, archived_at: row.archived_at || null, archive_reason: row.archive_reason || null }),
  };
}

function txnSelect(tCols, aCols) {
  const parts = [];
  const add = (col, expr) => { if (tCols.has(col)) parts.push(expr); };
  add("transaction_id", "t.transaction_id AS transaction_id");
  add("account_id", "t.account_id AS account_id");
  add("date", "t.date AS date");
  add("amount", "t.amount AS amount");
  add("name", "t.name AS name");
  add("merchant_name", "t.merchant_name AS merchant_name");
  add("pending", "t.pending AS pending");
  add("category", "t.category AS category");
  add("income_source", "t.income_source AS income_source");
  add("category_source", "t.category_source AS category_source");
  add("flagged", "t.flagged AS flagged");
  add("note", "t.note AS note");
  add("budget_month", "t.budget_month AS budget_month");
  for (const col of ["archived", "archived_at", "archive_reason"]) add(col, "t." + col);
  if (aCols && aCols.size) {
    if (aCols.has("name")) parts.push("a.name AS account_name");
    if (aCols.has("mask")) parts.push("a.mask AS account_mask");
    if (aCols.has("type")) parts.push("a.type AS account_type");
    if (aCols.has("institution")) parts.push("a.institution AS institution");
  }
  return parts.join(", ");
}

function isIncomeCat(name, group) {
  const n = String(name || "").trim().toLowerCase();
  const g = String(group || "").trim().toLowerCase();
  if (!n && !g) return false;
  if (g === "income" || g === "inflow") return true;
  return n === "income" || n.startsWith("income ") || n.startsWith("income–") || n.startsWith("income-") || n.startsWith("inflow");
}

async function loadCategories(db, warnings, cacheKey) {
  if (cacheKey) {
    const hit = categoryCache.get(db);
    if (hit && hit.key === cacheKey) {
      for (const code of hit.warnings) warn(warnings, code);
      return hit.categories;
    }
  }
  const noted = [];
  const note = (code) => { warn(noted, code); warn(warnings, code); };
  const cols = await tableInfo(db, "categories");
  if (!cols.size) {
    note("categories");
    if (cacheKey) categoryCache.set(db, { key: cacheKey, categories: [], warnings: noted });
    return [];
  }
  const groupCol = cols.has("group_name") ? "group_name" : (cols.has("group") ? "group" : "");
  const sortCol = cols.has("sort_order") ? "sort_order" : (cols.has("sort") ? "sort" : "");
  if (!groupCol) note("categories.group_name");
  if (!sortCol) note("categories.sort_order");
  const groupExpr = groupCol ? "c." + qident(groupCol) : "NULL";
  const sortExpr = sortCol ? "c." + qident(sortCol) : "NULL";
  const nameExpr = cols.has("name") ? "c.name" : "NULL";
  // Optional flags. When a column exists it is the source of truth; otherwise the
  // name-based defaults below are used (see INTERNAL_CATEGORIES and isIncomeCat).
  const incomeExpr = cols.has("is_income") ? "c.is_income" : "NULL";
  const internalExpr = cols.has("is_internal") ? "c.is_internal" : "NULL";
  let order = "c.name";
  if (sortCol && cols.has("name")) order = "c." + qident(sortCol) + ", c.name";
  else if (sortCol) order = "c." + qident(sortCol);
  const rows = await dbAll(db, "SELECT " + nameExpr + " AS name, " + groupExpr + " AS grp, " + sortExpr + " AS sort, " + incomeExpr + " AS is_income, " + internalExpr + " AS is_internal FROM categories c ORDER BY " + order);
  const categories = rows.filter((r) => r && r.name).map((r) => {
    const cat = {
      name: r.name,
      group: r.grp || "",
      sort: r.sort == null ? null : Number(r.sort),
      income: r.is_income == null ? isIncomeCat(r.name, r.grp) : !!Number(r.is_income),
      internal: r.is_internal == null ? isDefaultInternal(r.name) : !!Number(r.is_internal),
    };
    // Not sent to the browser: whether the internal flag came from a D1 column.
    Object.defineProperty(cat, "internalFromColumn", { value: r.is_internal != null, enumerable: false });
    return cat;
  });
  if (cacheKey) categoryCache.set(db, { key: cacheKey, categories, warnings: noted });
  return categories;
}

function accountListSql(cols) {
  if (!cols || !cols.size || !cols.has("account_id")) return "";
  const parts = ["account_id"];
  for (const c of ["name", "mask", "type", "institution", "nickname", "status"]) if (cols.has(c)) parts.push(c);
  return "SELECT " + parts.join(", ") + " FROM accounts ORDER BY " + (cols.has("institution") ? "institution, " : "") + (cols.has("name") ? "name" : "account_id");
}

function mapAccountRows(rows, cols) {
  return rows.map((r) => ({
    account_id: r.account_id,
    name: r.name || "",
    mask: r.mask || "",
    type: r.type || "",
    institution: r.institution || "",
    nickname: r.nickname || "",
    status: cols.has("status") ? (accountStatusValue(r.status) || "active") : "active",
  })).filter((a) => !accountIsQuiet(a.status));
}

function peekAccounts(db, cacheKey) {
  if (!cacheKey) return null;
  const hit = accountCache.get(db);
  return hit && hit.key === cacheKey ? hit.accounts : null;
}

function storeAccounts(db, cacheKey, accounts) {
  if (cacheKey) accountCache.set(db, { key: cacheKey, accounts });
}

async function loadAccounts(db, cacheKey) {
  const cached = peekAccounts(db, cacheKey);
  if (cached) return cached;
  const cols = await tableInfo(db, "accounts");
  const sql = accountListSql(cols);
  const accounts = sql ? mapAccountRows(await dbAll(db, sql), cols) : [];
  storeAccounts(db, cacheKey, accounts);
  return accounts;
}

// Keep the most recent skips. Older ones fall off and the card returns to Review.
const SKIP_MAX = 1000;

function skipKey(email) {
  return "books-skips:" + email;
}

async function loadSkips(env, email) {
  if (!env.BX_PREFS || typeof env.BX_PREFS.get !== "function") return [];
  try {
    const raw = await env.BX_PREFS.get(skipKey(email), { type: "json" });
    if (!Array.isArray(raw)) return [];
    return raw.filter((x) => typeof x === "string" && x.length > 0 && x.length <= 200).slice(-SKIP_MAX);
  } catch (e) {
    return [];
  }
}

async function saveSkips(env, email, ids) {
  if (!env.BX_PREFS || typeof env.BX_PREFS.put !== "function") return false;
  const clean = [];
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== "string" || !id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    clean.push(id);
  }
  await env.BX_PREFS.put(skipKey(email), JSON.stringify(clean.slice(-SKIP_MAX)));
  return true;
}

function likeNeedle(term) {
  return "%" + term.toLowerCase().replace(/[\\%_]/g, (ch) => "\\" + ch) + "%";
}

async function handleBooks(req, env, url) {
  const auth = await requireBooksUser(req, env);
  if (!auth.ok) return auth.res;
  const path = booksPath(url.pathname);
  const method = req.method;
  try {
    await loadSiteSettings(env);
    if (path === "/api/books/settings" && method === "GET") return await getSiteSettings(req, env);
    if (path === "/api/books/settings/income-sources" && method === "POST") return await addIncomeSource(req, env);
    if (path === "/api/books/settings" && method === "POST") return await postSiteSettings(req, env);
    if ((path === "/api/books" || path === "/api/books/meta") && method === "GET") return await getMeta(req, env);
    if (path === "/api/books/review" && method === "GET") return await getReview(req, env, auth.email);
    if (path === "/api/books/review/categorize" && method === "POST") return await postCategorize(req, env);
    if (path === "/api/books/review/skip" && method === "POST") return await postSkip(req, env, auth.email);
    if (path === "/api/books/review/unskip" && method === "POST") return await postUnskip(req, env, auth.email);
    if (path === "/api/books/stats" && method === "GET") return await getStats(req, url, env);
    if (path === "/api/books/transactions" && method === "GET") return await getTransactions(req, url, env, auth.email);
    if (path === "/api/books/transactions/reorder" && method === "POST") return await postDayOrder(req, env);
    if (path === "/api/books/archive" && method === "GET") return await getArchive(req, url, env);
    if (path === "/api/books/archive/export" && method === "GET") return await getArchive(req, url, env, true);
    if (path === "/api/books/archive/pairs" && method === "GET") return await getArchivePairs(req, env);
    if (path === "/api/books/archive/pre-start" && method === "POST") return await postArchiveBeforeStart(req, env);
    if (path === "/api/books/transactions/archive" && method === "POST") return await postArchive(req, env, true);
    if (path === "/api/books/transactions/unarchive" && method === "POST") return await postArchive(req, env, false);
    if (path === "/api/books/transactions/suggestions" && method === "POST") return await postTransactionSuggestions(req, env, auth.email);
    if (path === "/api/books/transactions/update" && method === "POST") return await postTxnUpdate(req, env);
    if (path === "/api/books/categories" && method === "GET") return await getCategoryLedger(req, env);
    if (path === "/api/books/categories" && method === "POST") return await postCategoryChange(req, env);
    if (path === "/api/books/rules" && method === "GET") return await getRules(req, env);
    if (path === "/api/books/rules/create" && method === "POST") return await postRuleCreate(req, env);
    if (path === "/api/books/rules/update" && method === "POST") return await postRuleUpdate(req, env);
    if (path === "/api/books/rules/delete" && method === "POST") return await postRuleDelete(req, env);
    if (path === "/api/books/rules/reorder" && method === "POST") return await postRuleReorder(req, env);
    if (path === "/api/books/budget" && method === "GET") return await getBudget(req, url, env);
    if (path === "/api/books/budget/assign" && method === "POST") return await postBudgetAssign(req, env);
    if (path === "/api/books/banks" && method === "GET") return await getBanks(req, env);
    if (path === "/api/books/banks/accounts-to-keep" && method === "GET") return await getAccountsToKeep(url, env);
    if (path === "/api/books/banks/accounts/hide" && method === "POST") return await postAccountVisibility(req, env, "hide");
    if (path === "/api/books/banks/accounts/unhide" && method === "POST") return await postAccountVisibility(req, env, "unhide");
    if (path === "/api/books/banks/accounts/delete" && method === "POST") return await postDeleteAccount(req, env);
    if (path === "/api/books/banks/link-token" && method === "POST") return await postLinkToken(req, env);
    if (path === "/api/books/banks/exchange" && method === "POST") return await postExchange(req, env);
    if (path === "/api/books/banks/sync" && method === "POST") return await postSync(req, env);
    if (path === "/api/books/banks/remove" && method === "POST") return await postRemove(req, env);
    if (path === "/api/books/banks/reconnected" && method === "POST") return await postReconnected(req, env);
    if (path === "/api/books/rules/apply" && method === "POST") return await postRulesApply(req, env);
    if (path === "/api/books/rules/from-deposit" && method === "POST") return await postDepositRule(req, env);
    if (path === "/api/books/import/preview" && method === "POST") return await postStatementImport(req, env, false);
    if (path === "/api/books/import" && method === "POST") return await postStatementImport(req, env, true);
    if (path === "/api/books/ai-test" && method === "POST") return await postAiTest(req, env);
    if (path === "/api/books/ai-test" && method === "GET") return await getAiTest(req, env);
    if (path === "/api/books/ask" && method === "POST") return await postAiChat(req, env);
    if (path === "/api/books/ask" && method === "GET") return await getAiChat(req, env);
    if (path === "/api/books/ask/starters" && method === "GET") return await getAiChatStarters(req, env);
    if (path === "/api/books/ask/engine" && method === "POST") return await postAiEngine(req, env);
    if (path === "/api/books/ask/confirm" && method === "POST") return await postAiChatConfirm(req, env);
    if (path === "/api/books/ask/undo" && method === "POST") return await postAiChatUndo(req, env);
    if (path === "/api/books/ask/chats" && method === "GET") return await getAiChats(req, env, url, auth);
    if (path === "/api/books/ask/chats/save" && method === "POST") return await postAiChatSave(req, env, auth);
    if (path === "/api/books/ask/chats/delete" && method === "POST") return await postAiChatDelete(req, env, auth);
    if (path === "/api/books/ai-file" && method === "POST") return await postAiFile(req, env);
    if (path === "/api/books/ai-file/confirm" && method === "POST") return await postAiFileConfirm(req, env);
    if (path === "/api/books/export" && method === "GET") return await getExport(req, url, env);
    if (path === "/api/books/activity" && method === "GET") return await getActivity(req, env);
    if (path === "/api/books/receipts" && method === "GET") return await getReceipts(req, url, env);
    if (path === "/api/books/receipts/dismiss" && method === "POST") return await postReceiptDismiss(req, env);
    if (path === "/api/books/receipts/reparse" && method === "POST") return await postReceiptsReparse(req, env);
    if (path === "/api/books/receipts/match" && method === "POST") return await postReceiptsMatch(req, env);
    if (path === "/api/books/receipts/matches" && method === "POST") return await postReceiptMatchStatus(req, env);
    if (path === "/api/books/networth" && method === "GET") return await getNetWorth(req, url, env);
    // Trip Mode (/budget/trip, cf/src/trip_api.js).
    if (path === "/api/books/trip" && method === "GET") return await getTrip(req, url, env);
    if (path === "/api/books/trip/cash-funding" && method === "POST") return await postTripCashFunding(req, env);
    if (path === "/api/books/trip/cash-funding/remove" && method === "POST") return await postTripRemoveFunding(req, env);
    if (path === "/api/books/trip/cash-funding/edit" && method === "POST") return await postTripEditFunding(req, env);
    if (path === "/api/books/trip/link-card" && method === "POST") return await postTripLinkCard(req, env);
    if (path === "/api/books/trip/unlink-card" && method === "POST") return await postTripUnlinkCard(req, env);
    if (path === "/api/books/trip/spend" && method === "POST") return await postTripSpend(req, env);
    if (path === "/api/books/trip/rename" && method === "POST") return await postTripRename(req, env);
    if (path === "/api/books/trip/edit" && method === "POST") return await postTripEdit(req, env);
    if (path === "/api/books/trip/subcats" && method === "POST") return await postTripSubcats(req, env);
    if (path === "/api/books/trip/add-cards" && method === "POST") return await postTripAddCards(req, env);
    if (path === "/api/books/trip/remove-cards" && method === "POST") return await postTripRemoveCards(req, env);
    if (path === "/api/books/trip/topup" && method === "POST") return await postTripTopup(req, env);
    if (path === "/api/books/trip/link-atm" && method === "POST") return await postTripLinkAtm(req, env);
    if (path === "/api/books/trip/unlink-atm" && method === "POST") return await postTripUnlinkAtm(req, env);
    if ((path === "/api/books/trip/undo" || path === "/api/books/trip/delete") && method === "POST") return await postTripDelete(req, env);
    if (path === "/api/books/trip/delete-test" && method === "POST") return await postTripDeleteTest(req, env);
    if (path === "/api/books/trip/free-cash" && method === "POST") return await postTripFreeCash(req, env);
    if (path === "/api/books/trip/reconcile" && method === "POST") return await postTripReconcile(req, env);
    if (path === "/api/books/trip/rates/refresh" && method === "POST") return await postTripRatesRefresh(req, env);
    if (path === "/api/books/trip/import/preview" && method === "POST") return await postTripImport(req, env, false);
    if (path === "/api/books/trip/import" && method === "POST") return await postTripImport(req, env, true);
    if (path === "/api/books/live-prefs" && (method === "GET" || method === "POST")) return await handleLivePrefs(req, env, auth.email);
    if (method !== "GET" && method !== "POST") return new Response("Method not allowed", { status: 405, headers: { ...SEC, Allow: "GET, POST" } });
    return jsonRes({ error: "not-found" }, 404);
  } catch (e) {
    const why = String(e && e.message || e).slice(0, 180);
    booksLog({ op: path, ok: false, why });
    // The owner cannot read Worker logs, so the page shows the cause too. Database and code
    // errors carry no secrets; anything token-shaped is blanked anyway.
    const detail = why.replace(/(access|public|link)-[a-z]+-[A-Za-z0-9-]+/g, "[redacted]").replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]");
    return jsonRes({ error: "server-error", detail }, 500);
  }
}

async function getMeta(req, env) {
  const gate = await etagGate(req, env, "meta");
  if (gate.error) return gate.error;
  if (gate.response) return gate.response;
  const warnings = [];
  const [categories, accounts] = await Promise.all([
    loadCategories(env.DB, warnings, gate.stamp),
    loadAccounts(env.DB, gate.stamp),
  ]);
  return booksJson({ categories, accounts, warnings }, gate.etag);
}

// Review shows at most this many cards per load.
const REVIEW_PAGE = 100;

function reviewConditions(tCols) {
  const conditions = [];
  // A flag means "check this filing". A category the owner chose himself never needs checking,
  // whatever older code left in the flag (2026-11-29: 72 of his own filings were still flagged).
  if (tCols.has("flagged")) conditions.push(tCols.has("category_source")
    ? "(COALESCE(t.flagged, 0) = 1 AND NOT (COALESCE(t.category_source, '') = 'user' AND TRIM(COALESCE(t.category, '')) <> ''))"
    : "COALESCE(t.flagged, 0) = 1");
  if (tCols.has("category")) conditions.push("TRIM(COALESCE(t.category, '')) = ''");
  return conditions;
}

function attentionFilter(tCols, skips) {
  const matches = reviewConditions(tCols);
  const clauses = [tCols.has("date") ? "t.date >= ?" : "0 = 1", matches.length ? "(" + matches.join(" OR ") + ")" : "0 = 1"];
  const binds = tCols.has("date") ? [AI_HOUSE.start_date] : [];
  if (tCols.has("pending")) clauses.push("COALESCE(t.pending, 0) = 0");
  if (skips.length) {
    clauses.push("t.transaction_id NOT IN (SELECT value FROM json_each(?))");
    binds.push(JSON.stringify(skips));
  }
  return { sql: clauses.join(" AND "), binds };
}

async function getReview(req, env, email) {
  const skips = await loadSkips(env, email);
  const gate = await etagGate(req, env, "review|" + (email || "") + "|" + etagOf(skips.join(",")));
  if (gate.error) return gate.error;
  if (gate.response) return gate.response;
  const warnings = [];
  const db = env.DB;
  const tCols = gate.schema.get("transactions") || new Map();
  const aCols = gate.schema.get("accounts") || new Map();
  if (!tCols.has("transaction_id")) return jsonRes({ error: "missing-column", column: "transactions.transaction_id", warnings }, 503);
  if (!tCols.has("removed")) warn(warnings, "transactions.removed");
  if (!tCols.has("flagged")) warn(warnings, "transactions.flagged");
  if (!tCols.has("category")) warn(warnings, "transactions.category");
  const joinedReview = aCols.size && aCols.has("account_id") && tCols.has("account_id");
  const select = txnSelect(tCols, joinedReview ? aCols : new Map());
  const where = ["1 = 1", ...await countedParts(db, gate.schema, gate.stamp, tCols, aCols)];
  const reviewBits = reviewConditions(tCols);
  if (reviewBits.length) where.push("(" + reviewBits.join(" OR ") + ")");
  const join = joinedReview ? " LEFT JOIN accounts a ON a.account_id = t.account_id" : "";
  const order = tCols.has("date") ? "t.date DESC, t.transaction_id DESC" : "t.transaction_id DESC";
  // Skips are filtered here rather than with NOT IN (...): D1 allows at most
  // 100 bound parameters per statement, and the skip list can be longer.
  const skipSet = new Set(skips);
  const [rows, countRow, categories] = await Promise.all([
    dbAll(db, "SELECT " + select + " FROM transactions t" + join + " WHERE " + where.join(" AND ") + " ORDER BY " + order + " LIMIT ?", [REVIEW_PAGE + skips.length]),
    dbFirst(db, "SELECT COUNT(*) AS n FROM transactions t WHERE " + where.join(" AND ")),
    loadCategories(db, warnings, gate.stamp),
  ]);
  const visible = rows.filter((r) => !skipSet.has(r.transaction_id));
  const skippedInQueue = rows.length - visible.length;
  const total = Math.max(0, Number(countRow && countRow.n || 0) - skippedInQueue);
  return booksJson({
    transactions: visible.slice(0, REVIEW_PAGE).map(publicTxn),
    total,
    skipped: skippedInQueue,
    categories,
    warnings,
  }, gate.etag);
}

async function postCategorize(req, env) {
  return postTxnUpdate(req, env, true);
}

async function rememberTransactionCategory(env, tCols, id, category, warnings, applyExisting) {
  const db = env.DB;
  let ruleId = null;
  const row = await dbFirst(db, "SELECT " + (tCols.has("merchant_name") ? "merchant_name" : "NULL AS merchant_name") + ", " + (tCols.has("name") ? "name" : "NULL AS name") + ", " + (tCols.has("income_source") ? "income_source" : "NULL AS income_source") + " FROM transactions WHERE transaction_id = ?", [id]);
  const merchant = merchantOf(row || {});
  const field = row && row.merchant_name ? "merchant_name" : "name";
  if (!merchant) warn(warnings, "no-merchant");
  else {
    const rCols = await tableInfo(db, "rules");
    let existing = null;
    if (rCols.has("id") && rCols.has("pattern") && rCols.has("category")) {
      const where = ["pattern = ?", "category = ?"];
      const binds = [merchant, category];
      if (rCols.has("match_type")) { where.push("match_type = 'exact'"); }
      if (rCols.has("field")) { where.push("field = ?"); binds.push(field); }
      existing = await dbFirst(db, "SELECT id FROM rules WHERE " + where.join(" AND ") + " LIMIT 1", binds);
    }
    if (existing && existing.id != null) ruleId = existing.id;
    else {
      const made = await insertRule(db, warnings, {
        field, match_type: "exact", pattern: merchant, category, amount_min: null, amount_max: null, account_mask: "",
        created_from_transaction_id: id, income_source: category === "Income" && row ? row.income_source || null : null,
      });
      if (made.error) warn(warnings, made.error);
      else ruleId = made.id;
    }
  }
  // "Always for this merchant" also files older charges from the same merchant still in Review.
  let applied = null;
  if (applyExisting && ruleId != null) {
    try { applied = await runBotRules(env); } catch (e) { warn(warnings, "apply-failed"); }
  }
  return { rule_id: ruleId, applied };
}

async function postSkip(req, env, email) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const id = asId(body.value.transaction_id);
  if (!id) return jsonRes({ error: "bad-input" }, 400);
  if (!env.BX_PREFS) return jsonRes({ error: "prefs-unbound" }, 503);
  const cur = await loadSkips(env, email);
  if (cur.indexOf(id) < 0) cur.push(id);
  const saved = await saveSkips(env, email, cur);
  if (!saved) return jsonRes({ error: "prefs-unbound" }, 503);
  return jsonRes({ ok: true, transaction_id: id, skipped: true });
}

async function postUnskip(req, env, email) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  if (!env.BX_PREFS) return jsonRes({ error: "prefs-unbound" }, 503);
  const all = body.value.all === true;
  const id = all ? null : asId(body.value.transaction_id);
  if (!all && !id) return jsonRes({ error: "bad-input" }, 400);
  const cur = await loadSkips(env, email);
  const next = all ? [] : cur.filter((x) => x !== id);
  const saved = await saveSkips(env, email, next);
  if (!saved) return jsonRes({ error: "prefs-unbound" }, 503);
  return jsonRes({ ok: true, restored: cur.length - next.length });
}

// Internal account movements are bookkeeping, not income or spending.
// Classify by explicit category only: merchant text is not reliable enough to hide money.
// If categories.is_internal exists, that column decides. Otherwise these names do.
// Names are compared after folding case and dash style, so "To savings - outside budget"
// and "To savings – outside budget" are the same category.
const INTERNAL_CATEGORIES = ["Transfer", "Card Payment", "Savings (X Money)", "To savings – outside budget"];
function normCat(s) {
  return String(s || "").trim().toLowerCase().replace(/[‐-―−]/g, "-").replace(/\s+/g, " ");
}
const INTERNAL_NORM = new Set(INTERNAL_CATEGORIES.map(normCat));
function isDefaultInternal(name) {
  return INTERNAL_NORM.has(normCat(name));
}
// Exact spellings to exclude in SQL, given the categories loaded from D1.
// Default names always apply (both dash styles) unless a D1 is_internal column
// explicitly marks that category as not internal.
function internalNames(categories) {
  const out = new Set();
  const notInternal = new Set();
  for (const c of categories || []) {
    if (c.internal) out.add(c.name);
    else if (c.internalFromColumn) notInternal.add(normCat(c.name));
  }
  for (const name of INTERNAL_CATEGORIES) {
    if (notInternal.has(normCat(name))) continue;
    out.add(name);
    out.add(name.replace(/[\u2010-\u2015\u2212]/g, "-"));
  }
  return [...out];
}
function isInternalName(name, names) {
  const n = normCat(name);
  return names.some((x) => normCat(x) === n);
}

// ---------------------------------------------------------------------------
// MONEY RULES. The one place that decides what each transaction is. Every page
// (Transactions, Stats, Budget, Snapshot, Trends, Income, Export) uses this.
// The rules in plain English are in MONEY_RULES.md at the repository root;
// change both together. Amounts use Plaid's sign: positive = money out.
//
// Kinds, checked in this order:
//   transfer  money moving between your own accounts. Never spending or income.
//             a) category is an internal one (Transfer, Card Payment, ...), or
//             b) no category yet, and Plaid says it is a credit card payment,
//                a savings or investment transfer, or money arriving on a credit
//                card that Plaid calls a transfer (the card side of a payment).
//   income    category is an income category. Money out here reduces income.
//   unfiled   money in with no category. Not counted until you file it.
//   refund    money in with a spending category. Reduces that category's spending.
//   spend     everything else that is money out, including uncategorized charges.
//
// Spending = spend + refund (net). Income = income (sign flipped). Transfers and
// unfiled money in are never in either total.
const PLAID_TRANSFER_LABELS = [
  "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
  "TRANSFER_IN_SAVINGS", "TRANSFER_OUT_SAVINGS",
  "TRANSFER_IN_INVESTMENT_AND_RETIREMENT_FUNDS", "TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS",
];
const MONEY_KINDS = ["spend", "refund", "income", "unfiled", "transfer"];

function incomeNames(categories) {
  return (categories || []).filter((c) => c.income).map((c) => normCat(c.name));
}

// SQL for the kind of row alias t. Pass the transactions columns so a missing
// plaid_category column only switches off rule (b), and the loaded categories.
function moneyKindSql(categories, tCols) {
  const cat = "lower(TRIM(COALESCE(t.category, '')))";
  const internal = [...new Set(internalNames(categories).map((n) => n.toLowerCase().trim()))];
  const income = [...new Set(incomeNames(categories))];
  const binds = [];
  const inList = (list) => { binds.push(...list); return "(" + list.map(() => "?").join(", ") + ")"; };
  const parts = ["CASE"];
  if (internal.length) parts.push("WHEN " + cat + " IN " + inList(internal) + " THEN 'transfer'");
  if (!tCols || tCols.has("plaid_category")) {
    const labels = PLAID_TRANSFER_LABELS.map(() => "COALESCE(t.plaid_category, '') LIKE ?");
    binds.push(...PLAID_TRANSFER_LABELS.map((l) => "%" + l + "%"));
    const cardSide = "(t.amount < 0 AND COALESCE(t.plaid_category, '') LIKE 'TRANSFER_IN%' AND (SELECT lower(COALESCE(x.type, '')) FROM accounts x WHERE x.account_id = t.account_id) = 'credit')";
    parts.push("WHEN " + cat + " = '' AND (" + labels.join(" OR ") + " OR " + cardSide + ") THEN 'transfer'");
  }
  const incomeName = "(" + cat + " = 'income' OR " + cat + " LIKE 'income %' OR " + cat + " LIKE 'income–%' OR " + cat + " LIKE 'income-%' OR " + cat + " LIKE 'inflow%')";
  parts.push("WHEN " + (income.length ? cat + " IN " + inList(income) + " OR " : "") + incomeName + " THEN 'income'");
  parts.push("WHEN " + cat + " = '' AND t.amount < 0 THEN 'unfiled'");
  parts.push("WHEN t.amount < 0 THEN 'refund'");
  parts.push("ELSE 'spend' END");
  return { sql: "(" + parts.join(" ") + ")", binds };
}

// Totals by kind over "FROM ... WHERE ..." (from clauseFor), in the shape every page shows.
// Every row gets a kind, so the sum of the counts is the filtered row count. Callers that
// already need the totals use that instead of a second full scan.
// Trip categories (Settings -> Trips) are kept out of the summary's spending and net, the same
// way Stats and Snapshot leave them out of monthly spending (cf/src/live/monthly.ts). Matched by
// category name, trimmed and case-insensitive. The rows stay in the list.
function tripCategoryNames() {
  const list = AI_HOUSE && Array.isArray(AI_HOUSE.trips) ? AI_HOUSE.trips : [];
  return [...new Set(list.map((t) => String((t && t.category) || "").trim().toLowerCase()).filter(Boolean))];
}

function moneyTotalsQuery(kind, clause, tCols) {
  const trips = tCols && !tCols.has("category") ? [] : tripCategoryNames();
  const trip = trips.length ? "CASE WHEN lower(trim(COALESCE(t.category, ''))) IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END" : "0";
  return {
    sql: "SELECT k.kind AS kind, k.trip AS trip, COUNT(*) AS n, COALESCE(SUM(k.amount), 0) AS total FROM (SELECT t.amount AS amount, " + kind.sql + " AS kind, " + trip + " AS trip" + clause.sql + ") k GROUP BY k.kind, k.trip",
    binds: [...kind.binds, ...(trips.length ? [JSON.stringify(trips)] : []), ...clause.binds],
  };
}

function moneyTotalsFrom(rows) {
  const by = Object.fromEntries(MONEY_KINDS.map((k) => [k, { n: 0, total: 0 }]));
  let tripSpend = 0, tripN = 0;
  for (const r of rows) {
    if (!by[r.kind]) continue;
    const n = Number(r.n) || 0, total = Number(r.total) || 0;
    // Trip charges and their refunds leave spent, refunds and net (shown apart as "trips").
    if (Number(r.trip) === 1 && (r.kind === "spend" || r.kind === "refund")) { tripSpend += total; tripN += n; continue; }
    by[r.kind] = { n: by[r.kind].n + n, total: by[r.kind].total + total };
  }
  const cents = (n) => Math.round(n * 100) / 100;
  const spent = cents(by.spend.total + by.refund.total);
  const income = cents(-by.income.total);
  return {
    spent,                                   // net spending (charges minus refunds), trips left out
    refunds: cents(-by.refund.total),
    income,
    received: income,                        // older name for income, kept for the page
    unfiled_in: cents(-by.unfiled.total),    // money in waiting for a category
    transfers: by.transfer.n,                // how many rows were left out as transfers
    net: cents(income - spent),
    trips: cents(tripSpend),                 // trip spending (net of refunds) not counted above
    trip_rows: tripN,
  };
}

function emptyMoneyTotals() {
  return moneyTotalsFrom([]);
}

// Transactions page type filter: s = spending, r = refunds, i = money in (income or unfiled), t = transfers.
function typeSql(kind) {
  return { sql: "(CASE " + kind.sql + " WHEN 'spend' THEN 's' WHEN 'refund' THEN 'r' WHEN 'transfer' THEN 't' ELSE 'i' END)", binds: kind.binds };
}

const HIDE_FOR_NOW_MAX = 300;

async function getTransactions(req, url, env, email) {
  const q = url.searchParams;
  const attention = q.get("attention") === "1";
  const skips = attention ? await loadSkips(env, email) : [];
  const canReorder = !!env.DB && hasDayOrder((await dayOrderSchema(env.DB)).get("transactions"));
  const gate = await etagGate(req, env, "transactions-hidden-v1|" + canReorder + "|" + url.search + (attention ? "|" + etagOf(JSON.stringify(skips)) : ""));
  if (gate.error) return gate.error;
  const warnings = [];
  const db = env.DB;
  const tCols = gate.schema.get("transactions") || new Map();
  const aCols = gate.schema.get("accounts") || new Map();
  if (!tCols.has("transaction_id")) return jsonRes({ error: "missing-column", column: "transactions.transaction_id" }, 503);
  if (!tCols.has("removed")) warn(warnings, "transactions.removed");
  // Each filter has a key so a facet can leave its own filter out
  // (category counts ignore the category filter, and so on).
  const filters = [];
  const add = (key, sql, binds) => filters.push({ key, sql, binds: binds || [] });
  if (q.has("transaction_id")) {
    const id = asId(q.get("transaction_id"));
    if (!id) return jsonRes({ error: "bad-input" }, 400);
    add("", "t.transaction_id = ?", [id]);
  }
  const from = isoDate(q.get("from") || "");
  const to = isoDate(q.get("to") || "");
  if (q.get("from") && !from) return jsonRes({ error: "bad-date" }, 400);
  if (q.get("to") && !to) return jsonRes({ error: "bad-date" }, 400);
  if (from && tCols.has("date")) add("date", countDateSql(tCols) + " >= ?", [from]);
  if (to && tCols.has("date")) add("date", countDateSql(tCols) + " <= ?", [to]);
  // "Count in month": a charge that happened in this range but counts in another month
  // is still listed on the day it happened, marked moved_out, and left out of every
  // total and count. One that happened elsewhere but counts here is listed and counted.
  let shownRange = null;
  if ((from || to) && tCols.has("date") && hasCol(tCols, "budget_month")) {
    const range = (expr) => {
      const parts = [], binds = [];
      if (from) { parts.push(expr + " >= ?"); binds.push(from); }
      if (to) { parts.push(expr + " <= ?"); binds.push(to); }
      return { sql: "(" + parts.join(" AND ") + ")", binds };
    };
    const counts = range(countDateSql(tCols));
    const happened = range("t.date");
    shownRange = {
      where: { key: "date", sql: "(" + counts.sql + " OR " + happened.sql + ")", binds: [...counts.binds, ...happened.binds] },
      movedOut: { sql: "CASE WHEN " + counts.sql + " THEN 0 ELSE 1 END AS moved_out", binds: counts.binds },
    };
  }
  for (const [param, op] of [["min", ">="], ["max", "<="]]) {
    const raw = q.get(param);
    if (!raw || !tCols.has("amount")) continue;
    const n = asMoney(raw);
    if (n == null) return jsonRes({ error: "bad-amount" }, 400);
    add("", "ABS(t.amount) " + op + " ?", [n]);
  }
  const pending = q.get("pending");
  if ((pending === "0" || pending === "1") && tCols.has("pending")) add("", "COALESCE(t.pending, 0) = ?", [Number(pending)]);
  const rawLimit = Number(q.get("limit") || 100), rawOffset = Number(q.get("offset") || 0);
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100 || !Number.isSafeInteger(rawOffset) || rawOffset < 0) return jsonRes({ error: "bad-pagination" }, 400);
  if (gate.response) return gate.response;
  // summary=1 is counts and totals only: the filter sheet, and the refresh after a category edit.
  // rows=1 is the next page and a count: Load more. The full request is the first page.
  const summaryOnly = q.get("summary") === "1";
  const rowsOnly = !summaryOnly && q.get("rows") === "1";
  const counted = await countedParts(db, gate.schema, gate.stamp, tCols, aCols);
  for (let i = counted.length - 1; i >= 0; i--) filters.unshift({ key: "", sql: counted[i], binds: [] });
  if (attention) {
    const queue = attentionFilter(tCols, skips);
    add("", queue.sql, queue.binds);
  }
  const categories = await loadCategories(db, warnings, gate.stamp);
  const kind = moneyKindSql(categories, tCols);
  // Transfers are hidden unless asked for. Shown or not, they never count in the totals.
  const hideTransfers = !attention && q.get("include_internal") !== "1" && tCols.has("category");
  if (hideTransfers && !q.has("detail_day")) add("hideTransfers", kind.sql + " <> 'transfer'", kind.binds);
  // A date disclosure includes moved-out rows and any transfers hidden by default.
  if (q.has("detail_day") || q.has("moved_day")) {
    const day = isoDate(q.get("detail_day") || q.get("moved_day"));
    if (!day || q.get("rows") !== "1") return jsonRes({ error: "bad-input" }, 400);
    add("", "t.date = ?", [day]);
    const outside = [];
    const bounds = [];
    if (from) { outside.push(countDateSql(tCols) + " < ?"); bounds.push(from); }
    if (to) { outside.push(countDateSql(tCols) + " > ?"); bounds.push(to); }
    const clauses = shownRange ? outside : [];
    const values = shownRange ? bounds : [];
    if (q.has("detail_day") && hideTransfers) {
      clauses.push(kind.sql + " = 'transfer'");
      values.push(...kind.binds);
    }
    add("", clauses.length ? "(" + clauses.join(" OR ") + ")" : "0 = 1", values);
  }

  if (q.get("uncategorized") === "1" && tCols.has("category")) add("", "(t.category IS NULL OR TRIM(t.category) = '')");
  // "Hide for now" (owner's request 2026-12-20): ids the owner chose not to look at right now,
  // kept on his phone only. They leave the list and every total and count here, the same as
  // a filter; nothing is written. One bound value (a JSON list), so any number stays under
  // D1's limit. A lookup of one transaction by id ignores it.
  if (q.has("hide") && !q.has("transaction_id")) {
    const hideIds = String(q.get("hide") || "").split(",").map((x) => x.trim()).filter(Boolean);
    if (hideIds.length > HIDE_FOR_NOW_MAX || hideIds.some((x) => x.length > 200)) return jsonRes({ error: "bad-input" }, 400);
    if (hideIds.length) add("", "t.transaction_id NOT IN (SELECT value FROM json_each(?))", [JSON.stringify(hideIds)]);
  }
  // include_archived=1 adds archived rows to the list only. countedTxnFilters()
  // still drops them from Spent, Income, Net, and the facet queries.
  const includeArchived = q.get("include_archived") === "1" && hasCol(tCols, "archived");
  if (q.has("income_source")) {
    const source = asText(q.get("income_source"), 120);
    if (!source) return jsonRes({ error: "bad-income-source" }, 400);
    if (!tCols.has("income_source") || !tCols.has("category")) add("", "0 = 1");
    else add("", "t.category = 'Income' AND TRIM(t.income_source) = ? COLLATE NOCASE", [source]);
  }
  const cats = q.getAll("category").map((c) => (c || "").trim()).filter(Boolean).slice(0, 30);
  if (cats.length && tCols.has("category")) add("category", "t.category IN (" + cats.map(() => "?").join(", ") + ")", cats);
  const accts = q.getAll("account_id").map((c) => (c || "").trim()).filter(Boolean).slice(0, 30);
  if (accts.length && tCols.has("account_id")) add("account", "t.account_id IN (" + accts.map(() => "?").join(", ") + ")", accts);
  const joined = aCols.size && aCols.has("account_id") && tCols.has("account_id");
  const terms = String(q.get("q") || "").toLowerCase().replace(/[$,]/g, "").split(/\s+/).filter((t) => t.length > 0).slice(0, 8);
  if (terms.length) {
    const hay = [
      tCols.has("merchant_name") ? "COALESCE(t.merchant_name, '')" : "''",
      tCols.has("name") ? "COALESCE(t.name, '')" : "''",
      tCols.has("note") ? "COALESCE(t.note, '')" : "''",
      tCols.has("category") ? "COALESCE(t.category, '')" : "''",
      joined && aCols.has("name") ? "COALESCE(a.name, '')" : "''",
      joined && aCols.has("mask") ? "COALESCE(a.mask, '')" : "''",
      joined && aCols.has("nickname") ? "COALESCE(a.nickname, '')" : "''",
    ].join(" || ' ' || ");
    for (const term of terms) add("", "lower(" + hay + ") LIKE ? ESCAPE '\\'", [likeNeedle(term)]);
  }
  const types = [...new Set(q.getAll("type_filter").filter((v) => ["s", "i", "r", "t"].includes(v)))];
  const typeExpr = typeSql(kind);
  if (types.length && tCols.has("amount")) {
    add("type", typeExpr.sql + " IN (" + types.map(() => "?").join(", ") + ")", [...typeExpr.binds, ...types]);
  }
  const join = joined ? " LEFT JOIN accounts a ON a.account_id = t.account_id" : "";
  const clauseFor = (skip) => {
    const use = filters.filter((f) => !skip || f.key !== skip);
    return {
      sql: " FROM transactions t" + join + " WHERE " + (use.length ? use.map((f) => f.sql).join(" AND ") : "1 = 1"),
      binds: use.flatMap((f) => f.binds),
    };
  };
  const sortMap = {
    newest: "t.date DESC, " + (canReorder ? DAY_ORDER_SQL : "") + "t.transaction_id DESC",
    oldest: "t.date ASC, " + (canReorder ? DAY_ORDER_SQL : "") + "t.transaction_id ASC",
    largest: "ABS(t.amount) DESC, t.date DESC, t.transaction_id DESC",
    smallest: "ABS(t.amount) ASC, t.date DESC, t.transaction_id DESC",
    merchant: "lower(COALESCE(NULLIF(TRIM(t.merchant_name), ''), t.name, '')) ASC, t.date DESC, t.transaction_id DESC",
    category: "lower(COALESCE(t.category, '')) ASC, t.date DESC, t.transaction_id DESC",
  };
  const order = sortMap[q.get("sort") || "newest"] || sortMap.newest;
  const all = clauseFor("");
  // What the list shows: the counted rows plus the ones moved out of this range,
  // and, when asked, archived rows. Money totals stay on `all`.
  const listFilters = () => filters.filter((f) => !(includeArchived && f.sql === "COALESCE(t.archived, 0) = 0"));
  const shownFrom = (use) => ({
    sql: " FROM transactions t" + join + " WHERE " + (use.length ? use.map((f) => f.sql).join(" AND ") : "1 = 1"),
    binds: use.flatMap((f) => f.binds),
  });
  let shown = shownFrom(listFilters());
  if (shownRange) {
    const use = listFilters().filter((f) => f.key !== "date");
    use.push(shownRange.where);
    shown = shownFrom(use);
  }
  const movedSel = shownRange ? ", " + shownRange.movedOut.sql : "";
  const movedBinds = shownRange ? shownRange.movedOut.binds : [];
  const byCat = clauseFor("category");
  const byAcct = clauseFor("account");
  const byType = clauseFor("type");
  const jobs = [];
  const slot = {};
  const addJob = (name, sql, binds) => { slot[name] = jobs.length; jobs.push({ sql, binds: binds || [] }); };
  if (!summaryOnly) addJob("rows", "SELECT " + txnSelect(tCols, joined ? aCols : new Map()) + movedSel + shown.sql + " ORDER BY " + order + " LIMIT ? OFFSET ?", [...movedBinds, ...shown.binds, rawLimit, rawOffset]);
  if (rowsOnly || shownRange || includeArchived) addJob("count", "SELECT COUNT(*) AS total" + shown.sql, shown.binds);
  if (!rowsOnly) {
    const totals = moneyTotalsQuery(kind, all, tCols);
    addJob("kinds", totals.sql, totals.binds);
    if (tCols.has("category")) addJob("cats", "SELECT COALESCE(t.category, '') AS name, COUNT(*) AS count" + byCat.sql + " GROUP BY COALESCE(t.category, '')", byCat.binds);
    if (tCols.has("account_id")) addJob("accts", "SELECT COALESCE(t.account_id, '') AS name, COUNT(*) AS count" + byAcct.sql + " GROUP BY COALESCE(t.account_id, '')", byAcct.binds);
    if (tCols.has("amount")) addJob("types", "SELECT " + typeExpr.sql + " AS name, COUNT(*) AS count" + byType.sql + " GROUP BY 1", [...typeExpr.binds, ...byType.binds]);
  }
  let months = (!summaryOnly && !rowsOnly) ? cachedMonths(db, gate.stamp) : [];
  if (!summaryOnly && !rowsOnly && tCols.has("date") && months == null) addJob("months", monthListSql(counted, tCols), []);
  let accounts = (!summaryOnly && !rowsOnly) ? peekAccounts(db, gate.stamp) : [];
  const accountSql = accountListSql(aCols);
  if (!summaryOnly && !rowsOnly && accounts == null && accountSql) addJob("accounts", accountSql, []);
  const packed = await dbBatch(db, jobs);
  const at = (name) => (slot[name] == null ? [] : (packed[slot[name]] || []));
  const page = at("rows");
  // Check only dates on this page, in one bulk query; do not fetch hidden row details.
  let hiddenDays = [];
  const pageDays = [...new Set(page.map((row) => row.date).filter(Boolean))];
  if (pageDays.length && !q.has("detail_day") && !q.has("moved_day") && ["newest", "oldest"].includes(q.get("sort") || "newest")) {
    const use = filters.filter((f) => f.key !== "hideTransfers" && (!shownRange || f.key !== "date"));
    if (shownRange) use.push(shownRange.where);
    const hidden = [], binds = [];
    if (shownRange && from) { hidden.push(countDateSql(tCols) + " < ?"); binds.push(from); }
    if (shownRange && to) { hidden.push(countDateSql(tCols) + " > ?"); binds.push(to); }
    if (hideTransfers) { hidden.push(kind.sql + " = 'transfer'"); binds.push(...kind.binds); }
    const queries = [], values = [];
    const dates = "t.date IN (SELECT value FROM json_each(?))";
    if (hidden.length) {
      queries.push("SELECT DISTINCT t.date AS date FROM transactions t" + join + " WHERE " + dates + " AND " + [...use.map((f) => f.sql), "(" + hidden.join(" OR ") + ")"].join(" AND "));
      values.push(JSON.stringify(pageDays), ...use.flatMap((f) => f.binds), ...binds);
    }
    if (archiveReady(tCols)) {
      queries.push("SELECT DISTINCT t.date AS date FROM transactions t WHERE " + dates + " AND " + archiveConditions(tCols, true).join(" AND "));
      values.push(JSON.stringify(pageDays));
    }
    if (queries.length) hiddenDays = (await dbAll(db, queries.join(" UNION "), values)).map((row) => row.date);
  }
  let total = 0;
  let summary = emptyMoneyTotals();
  if (rowsOnly) total = Number((at("count")[0] || {}).total || 0);
  else {
    summary = moneyTotalsFrom(at("kinds"));
    for (const row of at("kinds")) total += Number(row.n) || 0;
    // total is how many rows the list holds (for "Load more"); the money stays counted-only.
    if (slot.count != null) total = Number((at("count")[0] || {}).total || 0);
  }
  if (slot.months != null) {
    months = monthListFrom(at("months"));
    storeMonths(db, gate.stamp, months);
  }
  if (slot.accounts != null) {
    accounts = mapAccountRows(at("accounts"), aCols);
    storeAccounts(db, gate.stamp, accounts);
  }
  const facet = (list) => list.map((r) => ({ name: r.name, count: Number(r.count) || 0 }));
  const published = summaryOnly ? [] : page.map(publicTxn);
  if (published.length) {
    const byTxn = await loadReceiptMatchesForTxns(db, published.map((r) => r.transaction_id));
    attachMatchesToTxns(published, byTxn);
  }
  return booksJson({
    transactions: published,
    hiddenDays,
    canReorder,
    total,
    ...(attention ? { dismissed: skips.length } : {}),
    categoryCounts: rowsOnly ? [] : facet(at("cats")),
    accountCounts: rowsOnly ? [] : facet(at("accts")),
    typeCounts: rowsOnly ? [] : facet(at("types")),
    months: months || [],
    summary: rowsOnly ? undefined : summary,
    offset: rawOffset,
    limit: rawLimit,
    hasMore: summaryOnly ? false : rawOffset + page.length < total,
    categories: rowsOnly ? [] : categories,
    accounts: accounts || [],
    warnings,
  }, gate.etag);
}

async function postDayOrder(req, env) {
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const { id: rawId, anchor: rawAnchor, date: rawDate, side, sort } = body.value || {};
  const id = asId(rawId);
  const anchor = asId(rawAnchor);
  const date = isoDate(rawDate);
  if (!id || !anchor || id === anchor || !date || !["before", "after"].includes(side) || !["newest", "oldest"].includes(sort)) {
    return jsonRes({ error: "bad-input" }, 400);
  }
  const db = env.DB;
  const schema = await dayOrderSchema(db);
  const tCols = schema.get("transactions");
  if (!hasDayOrder(tCols)) return jsonRes({ error: "day-order-unavailable" }, 503);
  const parts = await countedParts(db, schema, await dataStamp(db, schema), tCols, schema.get("accounts"));
  // Validate both ids and rank the complete bank date in one write, even on a filtered page.
  const direction = sort === "oldest" ? "ASC" : "DESC";
  const touch = hasCol(tCols, "updated_at") ? ", updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')" : "";
  const result = await dbRun(db, `
    WITH ranked AS MATERIALIZED (
      SELECT t.transaction_id AS id,
        ROW_NUMBER() OVER (ORDER BY ${DAY_ORDER_SQL}t.transaction_id ${direction}) AS pos
      FROM transactions t
      WHERE t.date = ?${parts.length ? " AND " + parts.join(" AND ") : ""}
    ), anchor AS (
      SELECT pos FROM ranked WHERE id = ?
    ), reordered AS MATERIALIZED (
      SELECT id, ROW_NUMBER() OVER (ORDER BY CASE WHEN id = ? THEN anchor.pos * 2 + ? ELSE ranked.pos * 2 END) AS pos
      FROM ranked CROSS JOIN anchor
      WHERE EXISTS (SELECT 1 FROM ranked WHERE id = ?)
    )
    UPDATE transactions
    SET day_order = reordered.pos, day_order_date = transactions.date${touch}
    FROM reordered
    WHERE transactions.transaction_id = reordered.id
      AND (transactions.day_order IS NOT reordered.pos OR transactions.day_order_date IS NOT transactions.date OR transactions.transaction_id = ?)
  `, [date, anchor, id, side === "before" ? -1 : 1, id, id]);
  if (!dbChanges(result)) return jsonRes({ error: "day-order-changed" }, 409);
  return jsonRes({ ok: true });
}

async function getStats(req, url, env) {
  const gate = await etagGate(req, env, "stats|" + url.search);
  if (gate.error) return gate.error;
  const tCols = gate.schema.get("transactions") || new Map();
  const aCols = gate.schema.get("accounts") || new Map();
  if (!tCols.has("amount") || !tCols.has("date") || !tCols.has("category")) return jsonRes({ error: "missing-stats-columns" }, 503);
  const q = url.searchParams;
  const month = q.get("month") || "all";
  if (month !== "all" && !monthBounds(month)) return jsonRes({ error: "bad-month" }, 400);
  const type = q.get("type") || "expenses";
  // Spending and money in are separate totals. Adding them together is not a meaningful number.
  if (!["expenses", "income"].includes(type)) return jsonRes({ error: "bad-type" }, 400);
  const chart = q.get("chart") || "categories";
  if (!["categories", "accounts", "months"].includes(chart)) return jsonRes({ error: "bad-chart" }, 400);
  const account = q.get("account") || "all";
  if (gate.response) return gate.response;
  const warnings = [];
  const from = isoDate(q.get("from") || "");
  if (q.get("from") && !from) return jsonRes({ error: "bad-date" }, 400);
  const counted = await countedParts(env.DB, gate.schema, gate.stamp, tCols, aCols);
  const categories = await loadCategories(env.DB, warnings, gate.stamp);
  const where = ["1 = 1", ...counted], binds = [];
  if (month !== "all") {
    const b = monthBounds(month);
    where.push(countDateSql(tCols) + " >= ? AND " + countDateSql(tCols) + " <= ?");
    binds.push(b.from, b.to);
  }
  if (account !== "all" && tCols.has("account_id")) { where.push("t.account_id = ?"); binds.push(account); }
  if (from) { where.push(countDateSql(tCols) + " >= ?"); binds.push(from); }
  // Money rules: spending is spend + refund rows (net of refunds); money in is income rows.
  // Transfers and unfiled money in are never counted (see MONEY_RULES.md).
  const kind = moneyKindSql(categories, tCols);
  where.push(kind.sql + (type === "expenses" ? " IN ('spend', 'refund')" : " = 'income'"));
  binds.push(...kind.binds);
  // Accounts are grouped by id; the page turns the id into the account's display name.
  const group = chart === "months" ? "substr(" + countDateSql(tCols) + ", 1, 7)"
    : chart === "accounts" ? (tCols.has("account_id") ? "COALESCE(t.account_id, '')" : "''")
    : "COALESCE(NULLIF(TRIM(t.category), ''), 'Uncategorized')";
  const clause = " FROM transactions t WHERE " + where.join(" AND ");
  const orderBy = chart === "months" ? "name DESC" : "value DESC";
  const sign = type === "expenses" ? "" : "-";
  const jobs = [{ sql: "SELECT " + group + " AS name, ROUND(" + sign + "SUM(t.amount), 2) AS value, COUNT(*) AS count" + clause + " GROUP BY " + group + " ORDER BY " + orderBy, binds }];
  let months = cachedMonths(env.DB, gate.stamp);
  if (months == null) jobs.push({ sql: monthListSql(counted, tCols), binds: [] });
  let accounts = peekAccounts(env.DB, gate.stamp);
  const accountSql = accountListSql(aCols);
  if (accounts == null && accountSql) jobs.push({ sql: accountSql, binds: [] });
  const packed = await dbBatch(env.DB, jobs);
  let next = 1;
  if (months == null) {
    months = monthListFrom(packed[next] || []);
    storeMonths(env.DB, gate.stamp, months);
    next += 1;
  }
  if (accounts == null) {
    accounts = accountSql ? mapAccountRows(packed[next] || [], aCols) : [];
    storeAccounts(env.DB, gate.stamp, accounts);
  }
  const out = (packed[0] || []).map((r) => ({ name: r.name, value: Number(r.value) || 0, count: Number(r.count) || 0 }));
  return booksJson({ rows: out, months, accounts, total: out.reduce((n, r) => n + r.value, 0), warnings }, gate.etag);
}

// "Count in month" lives in transactions.budget_month (YYYY-MM, null = the bank's month).
// budget-bot's sync never writes it, so adding it here is additive and safe; the owner
// can't run Wrangler from his phone, so the first save creates it.
async function ensureBudgetMonthColumn(db) {
  try {
    await dbRun(db, "ALTER TABLE transactions ADD COLUMN budget_month TEXT");
  } catch (e) {
    // Another request may have added it a moment ago; the re-read below decides.
    if (!/duplicate column/i.test(String((e && e.message) || e))) booksLog({ op: "budget_month_column", ok: false });
  }
  schemaCache.delete(db);
  return tableInfo(db, "transactions");
}

async function postTxnUpdate(req, env, legacyReview = false) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const id = asId(body.value.transaction_id);
  if (!id) return jsonRes({ error: "bad-input" }, 400);
  const hasCategory = Object.prototype.hasOwnProperty.call(body.value, "category");
  const hasNote = Object.prototype.hasOwnProperty.call(body.value, "note");
  const hasIncomeSource = !legacyReview && Object.prototype.hasOwnProperty.call(body.value, "income_source");
  const hasMonth = !legacyReview && Object.prototype.hasOwnProperty.call(body.value, "budget_month");
  if ((!hasCategory && !hasNote && !hasMonth && !hasIncomeSource) || (legacyReview && !hasCategory)) return jsonRes({ error: "bad-input" }, 400);
  // "Count in month": YYYY-MM, or null / "" to count it in the month the bank posted it.
  let budgetMonth = null;
  if (hasMonth) {
    const raw = body.value.budget_month;
    if (raw != null && raw !== "") {
      if (typeof raw !== "string" || !monthBounds(raw)) return jsonRes({ error: "bad-month" }, 400);
      budgetMonth = raw;
    }
  }
  let category = null;
  if (hasCategory) {
    category = asText(body.value.category, 120);
    if (!category) return jsonRes({ error: legacyReview ? "bad-input" : "bad-category" }, 400);
  }
  let note = null;
  if (hasNote) {
    note = asOptionalText(body.value.note, 500);
    if (note == null) return jsonRes({ error: "bad-note" }, 400);
  }
  const warnings = [];
  const db = env.DB;
  let tCols = await tableInfo(db, "transactions");
  if (!tCols.has("transaction_id")) return jsonRes({ error: "missing-column", column: "transactions.transaction_id" }, 503);
  if (hasMonth && budgetMonth && !tCols.has("budget_month")) {
    tCols = await ensureBudgetMonthColumn(db);
    if (!tCols.has("budget_month")) return jsonRes({ error: "missing-column", column: "transactions.budget_month" }, 503);
  }
  if (hasMonth && budgetMonth && tCols.has("date")) {
    // Keep it to a year either side of the bank date, so a slip of the finger can't
    // move a charge years away.
    const row = await dbFirst(db, "SELECT date FROM transactions WHERE transaction_id = ?", [id]);
    if (row && row.date) {
      const posted = String(row.date).slice(0, 7);
      const gap = (Number(budgetMonth.slice(0, 4)) - Number(posted.slice(0, 4))) * 12 + Number(budgetMonth.slice(5, 7)) - Number(posted.slice(5, 7));
      if (Math.abs(gap) > 12) return jsonRes({ error: "bad-month" }, 400);
      if (gap === 0) budgetMonth = null; // the bank's own month: nothing to remember
    }
  }
  const sets = [];
  const binds = [];
  if (hasMonth && tCols.has("budget_month")) {
    sets.push("budget_month = ?");
    binds.push(budgetMonth);
  }
  if (hasCategory) {
    if (!tCols.has("category")) return jsonRes({ error: "missing-column", column: "transactions.category" }, 503);
    sets.push("category = ?");
    binds.push(category);
    if (tCols.has("category_source")) sets.push("category_source = 'user'");
    else warn(warnings, "transactions.category_source");
    if (tCols.has("flagged")) sets.push("flagged = 0");
  }
  if (hasIncomeSource) {
    // Migration 0010 may have been applied while this Worker was warm: look again once.
    if (!tCols.has("income_source")) { schemaCache.delete(db); tCols = await tableInfo(db, "transactions"); }
    if (!tCols.has("income_source")) return jsonRes({ error: "missing-column", column: "transactions.income_source" }, 503);
    const source = asOptionalText(body.value.income_source, 120);
    if (source == null) return jsonRes({ error: "bad-income-source" }, 400);
    if (source.trim()) {
      // An income source belongs to Income only (MONEY_RULES): check the category this row
      // will have after the save.
      let finalCategory = hasCategory ? category : null;
      if (!hasCategory) {
        const stored = await dbFirst(db, "SELECT category FROM transactions WHERE transaction_id = ?", [id]);
        finalCategory = stored ? stored.category : null;
      }
      if (finalCategory !== "Income") return jsonRes({ error: "income-source-not-income" }, 400);
    }
    sets.push("income_source = ?");
    binds.push(source.trim() || null);
  } else if (hasCategory && category !== "Income" && tCols.has("income_source")) {
    sets.push("income_source = NULL");
  }
  if (hasNote) {
    if (!tCols.has("note")) return jsonRes({ error: "missing-column", column: "transactions.note", warnings }, 503);
    sets.push("note = ?");
    binds.push(note);
  }
  if (!sets.length) return jsonRes({ ok: true, transaction_id: id, budget_month: "", warnings });
  if (tCols.has("updated_at")) { sets.push("updated_at = ?"); binds.push(isoNow()); }
  binds.push(id);
  let where = "transaction_id = ?";
  if (tCols.has("removed")) where += " AND COALESCE(removed, 0) = 0";
  if (hasCategory && body.value.expected) {
    const expected = body.value.expected;
    if (typeof expected.category !== "string" || expected.category.length > 120 || typeof expected.flagged !== "boolean") {
      return jsonRes({ error: "bad-input" }, 400);
    }
    where += " AND COALESCE(category, '') = ?";
    binds.push(expected.category);
    if (tCols.has("flagged")) {
      where += " AND COALESCE(flagged, 0) = ?";
      binds.push(expected.flagged ? 1 : 0);
    }
  }
  const updated = await dbRun(db, "UPDATE transactions SET " + sets.join(", ") + " WHERE " + where, binds);
  if (!dbChanges(updated)) {
    const row = await dbFirst(db, "SELECT transaction_id FROM transactions WHERE transaction_id = ?" + (tCols.has("removed") ? " AND COALESCE(removed, 0) = 0" : ""), [id]);
    if (!row) return jsonRes({ error: "not-found", warnings }, 404);
    if (body.value.expected) return jsonRes({ error: "txn-changed" }, 409);
  }
  const rule = hasCategory && body.value.always === true
    ? await rememberTransactionCategory(env, tCols, id, category, warnings, legacyReview)
    : { rule_id: null, applied: null };
  // Two or more charges from this merchant filed the same way and no rule yet: offer one.
  let ruleOffer = null;
  if (hasCategory && body.value.always !== true) {
    try { ruleOffer = await aiRuleOffer(db, tCols, id, category); } catch (e) { ruleOffer = null; }
  }
  let incomeOffer = null;
  if (hasIncomeSource && String(body.value.income_source || "").trim()) {
    try { incomeOffer = await depositRuleOffer(db, tCols, id); } catch (e) { incomeOffer = null; }
  }
  // Moving a charge to another month changes every month total, so make sure the
  // cached pages refresh even if the database triggers skip this column.
  if (hasMonth || hasIncomeSource) await bumpDataVersion(db);
  return jsonRes({ ok: true, transaction_id: id, category, note, ...(hasMonth ? { budget_month: budgetMonth || "" } : {}), ...(hasCategory ? { category_source: "user", flagged: 0 } : {}), ...rule, ...(ruleOffer ? { rule_offer: ruleOffer } : {}), ...(incomeOffer ? { income_offer: incomeOffer } : {}), warnings });
}

function publicRule(row) {
  return {
    id: row.id,
    priority: row.priority == null ? null : Number(row.priority),
    field: row.field || "",
    match_type: row.match_type || "contains",
    pattern: row.pattern || "",
    amount_min: row.amount_min == null ? null : Number(row.amount_min),
    amount_max: row.amount_max == null ? null : Number(row.amount_max),
    account_mask: row.account_mask || "",
    category: row.category || "",
    income_source: row.income_source || "",
    created_from_transaction_id: row.created_from_transaction_id || "",
  };
}

function isProtectedCategory(name) {
  const n = normCat(name);
  return n === "income" || n === "everything else" || isDefaultInternal(name);
}

async function getCategoryLedger(req, env) {
  const gate = await etagGate(req, env, "categories/all");
  if (gate.error || gate.response) return gate.error || gate.response;
  const parts = await countedParts(env.DB, gate.schema, gate.stamp,
    gate.schema.get("transactions"), gate.schema.get("accounts"));
  const totals = await dbAll(env.DB, `SELECT c.name, COALESCE(s.n, 0) AS count, COALESCE(s.amount, 0) AS total
    FROM categories c LEFT JOIN (
      SELECT t.category, COUNT(*) AS n, ROUND(SUM(t.amount), 2) AS amount
      FROM transactions t WHERE ${parts.join(" AND ") || "1"} GROUP BY t.category
    ) s ON s.category = c.name ORDER BY c.name COLLATE NOCASE`);
  // Income, Everything Else and the internal bookkeeping categories (Transfer, Card
  // Payment, ...) are matched by name all over the money rules, so they stay as they are.
  const categories = totals.map((c) => ({ ...c, protected: isProtectedCategory(c.name), internal: isDefaultInternal(c.name) }));
  return booksJson({ categories }, gate.etag);
}

// Owner's decision (2026-11-29): "To savings – outside budget" goes away and the money in it
// becomes Income (he picks each source on the Income tab). Money out in it loses its category
// and waits in Needs attention for him (category_source 'user' so no rule or AI fills it).
// Rules filing to it now file to Income. Budget rows are left as they are.
const RETIRE_TO_INCOME = ["To savings – outside budget"];
async function retireToIncome(db, source, confirm) {
  const name = asText(source, 120);
  if (!name || !RETIRE_TO_INCOME.some((n) => normCat(n) === normCat(name))) return jsonRes({ error: "bad-input" }, 400);
  if (confirm !== true) return jsonRes({ error: "category-confirm" }, 400);
  const src = await dbFirst(db, "SELECT id, name FROM categories WHERE name = ?", [name]);
  if (!src) return jsonRes({ error: "category-changed" }, 409);
  const t = await tableInfo(db, "transactions");
  for (const c of ["category", "amount", "category_source", "flagged"]) if (!t.has(c)) return jsonRes({ error: "missing-column", column: "transactions." + c }, 503);
  const counts = await dbFirst(db, "SELECT SUM(CASE WHEN amount < 0 THEN 1 ELSE 0 END) AS inn, SUM(CASE WHEN amount >= 0 THEN 1 ELSE 0 END) AS outt FROM transactions WHERE category = ?", [src.name]);
  const stamp = t.has("updated_at") ? ", updated_at = ?" : "";
  const now = t.has("updated_at") ? [isoNow()] : [];
  const statements = [
    db.prepare("INSERT INTO categories(name, created_at) SELECT 'Income', ? WHERE NOT EXISTS (SELECT 1 FROM categories WHERE name = 'Income')").bind(isoNow()),
    db.prepare("UPDATE transactions SET category = 'Income', category_source = 'user', flagged = 0" + stamp + " WHERE category = ? AND amount < 0").bind(...now, src.name),
    db.prepare("UPDATE transactions SET category = NULL, category_source = 'user', flagged = 1" + stamp + " WHERE category = ? AND amount >= 0").bind(...now, src.name),
  ];
  const rCols = await tableInfo(db, "rules");
  if (rCols.has("category")) statements.push(db.prepare("UPDATE rules SET category = 'Income'" + (rCols.has("updated_at") ? ", updated_at = CURRENT_TIMESTAMP" : "") + " WHERE category = ?").bind(src.name));
  statements.push(db.prepare("DELETE FROM categories WHERE id = ? AND name = ?").bind(src.id, src.name));
  await db.batch(statements);
  await bumpDataVersion(db);
  return jsonRes({ ok: true, to_income: Number(counts && counts.inn) || 0, to_you: Number(counts && counts.outt) || 0 });
}

async function postCategoryChange(req, env) {
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, 400);
  const { action, source, target, confirm } = body.value || {};
  const db = env.DB;
  if (action === "retire-to-income") return retireToIncome(db, source, confirm);
  const name = asText(target, 120);
  if (!name || !["add", "rename", "delete", "merge"].includes(action)) return jsonRes({ error: "bad-input" }, 400);
  const duplicate = () => jsonRes({ error: "category-exists" }, 409);
  if (action === "add") {
    const added = await dbAll(db, `INSERT INTO categories(name, created_at)
      SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM categories WHERE name = ? COLLATE NOCASE) RETURNING id`, [name, isoNow(), name]);
    return added.length ? jsonRes({ ok: true }) : duplicate();
  }
  if (!asText(source, 120)) return jsonRes({ error: "bad-input" }, 400);
  if (isProtectedCategory(source)) return jsonRes({ error: "category-protected" }, 400);
  const src = await dbFirst(db, "SELECT id, name FROM categories WHERE name = ?", [source]);
  if (!src) return jsonRes({ error: "category-changed" }, 409);
  const dst = await dbFirst(db, "SELECT id, name FROM categories WHERE name = ? COLLATE NOCASE ORDER BY name = ? DESC LIMIT 1", [name, name]);
  const reassign = action !== "rename";
  if (reassign && (!dst || dst.id === src.id)) return jsonRes({ error: "category-target" }, 400);
  // Nothing may be renamed or moved INTO Income or an internal category: that would turn spending into income or hide it from every total.
  const into = reassign ? dst.name : name;
  if (normCat(into) === "income" || isDefaultInternal(into)) return jsonRes({ error: "category-protected" }, 400);
  if (action === "merge" && confirm !== true) return jsonRes({ error: "category-confirm" }, 400);
  if (!reassign && dst && dst.id !== src.id) return duplicate();
  if (!reassign && src.name === name) return jsonRes({ ok: true });
  const destination = reassign ? dst.name : name;
  // Recheck both identities inside the D1 write transaction. If either changed
  // since the form was opened/read, every statement skips the stale operation.
  const guard = "EXISTS (SELECT 1 FROM categories WHERE id = ? AND name = ?) AND " + (reassign
    ? "EXISTS (SELECT 1 FROM categories WHERE id = ? AND name = ?)"
    : "NOT EXISTS (SELECT 1 FROM categories WHERE id <> ? AND name = ? COLLATE NOCASE)");
  const expected = [src.id, src.name, reassign ? dst.id : src.id, destination];
  const schema = await schemaOf(db);
  const statements = [];
  const add = (sql, ...args) => statements.push(db.prepare(sql).bind(...args, ...expected));
  for (const table of ["transactions", "rules"]) {
    const timestamp = hasCol(schema.get(table), "updated_at") ? ", updated_at = CURRENT_TIMESTAMP" : "";
    add(`UPDATE ${table} SET category = ?${timestamp} WHERE category = ? AND ${guard}`, destination, src.name);
  }
  if (hasCol(schema.get("budgets"), "assigned")) {
    add(`INSERT INTO budgets(month, category, assigned) SELECT month, ?, assigned FROM budgets
      WHERE category = ? AND ${guard} ON CONFLICT(month, category) DO UPDATE SET assigned = budgets.assigned + excluded.assigned`, destination, src.name);
    add("DELETE FROM budgets WHERE category = ? AND " + guard, src.name);
  }
  if (reassign) add("DELETE FROM categories WHERE id = ? AND " + guard + " RETURNING id", src.id);
  else add("UPDATE categories SET name = ? WHERE id = ? AND " + guard + " RETURNING id", destination, src.id);
  const result = await db.batch(statements);
  return result[result.length - 1].results?.length ? jsonRes({ ok: true }) : jsonRes({ error: "category-changed" }, 409);
}

async function getRules(req, env) {
  const gate = await etagGate(req, env, "rules");
  if (gate.error) return gate.error;
  if (gate.response) return gate.response;
  const warnings = [];
  const cols = gate.schema.get("rules") || new Map();
  if (!cols.size) return booksJson({ rules: [], warnings: ["rules"], categories: [] }, gate.etag);
  for (const name of ["priority", "amount_min", "amount_max", "account_mask", "field"]) {
    if (!cols.has(name)) warn(warnings, "rules." + name);
  }
  const parts = [];
  for (const name of ["id", "priority", "field", "match_type", "pattern", "amount_min", "amount_max", "account_mask", "category", "income_source", "created_from_transaction_id"]) {
    if (cols.has(name)) parts.push(name);
  }
  if (!parts.length) return jsonRes({ error: "missing-column", column: "rules.id", warnings }, 503);
  // Larger priority is tried first (budget-bot migration 0002). Same priority keeps the smaller id.
  const order = cols.has("priority") && cols.has("id") ? "priority DESC, id ASC" : (cols.has("id") ? "id ASC" : parts[0]);
  const [rows, categories] = await Promise.all([
    dbAll(env.DB, "SELECT " + parts.join(", ") + " FROM rules ORDER BY " + order),
    loadCategories(env.DB, warnings, gate.stamp),
  ]);
  return booksJson({ rules: rows.map(publicRule), categories, warnings }, gate.etag);
}

function ruleInput(value, partial) {
  const out = {};
  if (!partial || Object.prototype.hasOwnProperty.call(value, "match_type")) {
    const mt = asText(value.match_type || "contains", 20);
    if (!mt || !MATCH_TYPES.has(mt)) return { error: "bad-match" };
    out.match_type = mt;
  }
  if (!partial || Object.prototype.hasOwnProperty.call(value, "pattern")) {
    const pattern = asText(value.pattern, 200);
    if (!pattern) return { error: "bad-pattern" };
    out.pattern = pattern;
  }
  if (!partial || Object.prototype.hasOwnProperty.call(value, "category")) {
    const category = asText(value.category, 120);
    if (!category) return { error: "bad-category" };
    out.category = category;
  }
  if (!partial || Object.prototype.hasOwnProperty.call(value, "field")) {
    // No field (null, "" or "any") means budget-bot checks the merchant name and the bank text.
    // That is the default: Plaid often leaves merchant_name empty.
    if (value.field == null || value.field === "" || value.field === "any") out.field = null;
    else {
      const field = asText(value.field, 40);
      if (!field || !RULE_FIELDS.has(field)) return { error: "bad-field" };
      out.field = field;
    }
  }
  if (!partial || Object.prototype.hasOwnProperty.call(value, "amount_min") || Object.prototype.hasOwnProperty.call(value, "amount_max")) {
    if (Object.prototype.hasOwnProperty.call(value, "amount_min") || !partial) {
      if (value.amount_min != null && value.amount_min !== "") {
        const n = asOptionalMoney(value.amount_min);
        if (n == null) return { error: "bad-amount" };
        out.amount_min = n;
      } else out.amount_min = null;
    }
    if (Object.prototype.hasOwnProperty.call(value, "amount_max") || !partial) {
      if (value.amount_max != null && value.amount_max !== "") {
        const n = asOptionalMoney(value.amount_max);
        if (n == null) return { error: "bad-amount" };
        out.amount_max = n;
      } else out.amount_max = null;
    }
  }
  if (out.amount_min != null && out.amount_max != null && out.amount_min > out.amount_max) return { error: "bad-amount" };
  // Income source a rule stamps on the charges it files (migration 0010). Only kept for Income.
  if (!partial || Object.prototype.hasOwnProperty.call(value, "income_source")) {
    const source = asOptionalText(value.income_source == null ? "" : value.income_source, 120);
    if (source == null) return { error: "bad-income-source" };
    out.income_source = source || null;
  }
  if (Object.prototype.hasOwnProperty.call(out, "category") && out.category !== "Income") out.income_source = null;
  if (!partial || Object.prototype.hasOwnProperty.call(value, "account_mask")) {
    const mask = value.account_mask == null ? "" : asOptionalText(String(value.account_mask), 8);
    if (mask == null) return { error: "bad-mask" };
    if (mask && !/^[A-Za-z0-9]{2,8}$/.test(mask)) return { error: "bad-mask" };
    // Plaid masks are upper case ("7Q21"); store the same so the match is exact.
    out.account_mask = mask.toUpperCase();
  }
  return { value: out };
}

async function insertRule(db, warnings, input) {
  const cols = await tableInfo(db, "rules");
  if (!cols.size) return { error: "rules" };
  for (const name of ["priority", "amount_min", "amount_max", "account_mask"]) {
    if (!cols.has(name)) warn(warnings, "rules." + name);
  }
  if (!cols.has("pattern") || !cols.has("category")) return { error: "rules.pattern" };
  const fields = [];
  const vals = [];
  const binds = [];
  const put = (name, value) => {
    if (!cols.has(name)) return;
    fields.push(name);
    vals.push("?");
    binds.push(value);
  };
  const fieldInfo = cols.get("field");
  // A NOT NULL field column (budget-bot migration 0001) cannot store "either"; fall back to merchant.
  put("field", input.field || (fieldInfo && fieldInfo.notnull ? "merchant_name" : null));
  put("match_type", input.match_type || "contains");
  put("pattern", input.pattern);
  put("category", input.category);
  if (cols.has("amount_min")) put("amount_min", input.amount_min == null ? null : input.amount_min);
  if (cols.has("amount_max")) put("amount_max", input.amount_max == null ? null : input.amount_max);
  if (cols.has("account_mask"))   put("account_mask", input.account_mask || "");
  if (cols.has("income_source")) put("income_source", input.category === "Income" ? (input.income_source || null) : null);
  if (input.created_from_transaction_id) {
    if (cols.has("created_from_transaction_id")) put("created_from_transaction_id", input.created_from_transaction_id);
    else warn(warnings, "rules.created_from_transaction_id");
  }
  if (cols.has("priority")) {
    // Larger priority is tried first. "top" (the default, used by Always for this
    // merchant) puts the rule ahead of every other; "bottom" makes it the fallback.
    const bottom = input.position === "bottom";
    const row = await dbFirst(db, bottom ? "SELECT COALESCE(MIN(priority), 0) AS n FROM rules" : "SELECT COALESCE(MAX(priority), 0) AS n FROM rules");
    const n = row && row.n != null ? Number(row.n) : 0;
    put("priority", bottom ? n - 1 : n + 1);
  }
  const now = isoNow();
  if (cols.has("created_at")) put("created_at", now);
  if (cols.has("updated_at")) put("updated_at", now);
  const result = await dbRun(db, "INSERT INTO rules (" + fields.join(", ") + ") VALUES (" + vals.join(", ") + ")", binds);
  return { id: dbLastId(result) };
}

async function postRuleCreate(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const parsed = ruleInput(body.value, false);
  if (parsed.error) return jsonRes({ error: parsed.error }, 400);
  const position = body.value.position == null ? "top" : body.value.position;
  if (position !== "top" && position !== "bottom") return jsonRes({ error: "bad-position" }, 400);
  const warnings = [];
  const made = await insertRule(env.DB, warnings, { ...parsed.value, position });
  if (made.error) return jsonRes({ error: "missing-column", column: made.error, warnings }, 503);
  // Optionally file the charges already waiting in Review with the new rule.
  let applied = null;
  if (body.value.apply_existing === true) {
    try { applied = await runBotRules(env); } catch (e) { warn(warnings, "apply-failed"); applied = { error: e instanceof BotError ? e.detail || e.message : "apply-failed" }; }
    if (applied === null) warn(warnings, "apply-unavailable");
  }
  return jsonRes({ ok: true, id: made.id, applied, warnings });
}

async function postRuleUpdate(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const id = Number(body.value.id);
  if (!Number.isInteger(id) || id <= 0) return jsonRes({ error: "bad-input" }, 400);
  const parsed = ruleInput(body.value, true);
  if (parsed.error) return jsonRes({ error: parsed.error }, 400);
  const warnings = [];
  const cols = await tableInfo(env.DB, "rules");
  if (!cols.size || !cols.has("id")) return jsonRes({ error: "missing-column", column: "rules.id", warnings }, 503);
  const sets = [];
  const binds = [];
  const put = (name, value) => {
    if (!Object.prototype.hasOwnProperty.call(parsed.value, name)) return;
    if (!cols.has(name)) { warn(warnings, "rules." + name); return; }
    sets.push(name + " = ?");
    binds.push(value);
  };
  const fieldInfo = cols.get("field");
  put("field", parsed.value.field == null && fieldInfo && fieldInfo.notnull ? "merchant_name" : parsed.value.field);
  put("match_type", parsed.value.match_type);
  put("pattern", parsed.value.pattern);
  put("category", parsed.value.category);
  put("amount_min", parsed.value.amount_min);
  put("amount_max", parsed.value.amount_max);
  put("account_mask", parsed.value.account_mask);
  if (cols.has("income_source")) put("income_source", parsed.value.income_source);
  if (!sets.length) return jsonRes({ error: "bad-input", warnings }, 400);
  if (cols.has("updated_at")) { sets.push("updated_at = ?"); binds.push(isoNow()); }
  binds.push(id);
  const updated = await dbRun(env.DB, "UPDATE rules SET " + sets.join(", ") + " WHERE id = ?", binds);
  if (!dbChanges(updated)) return jsonRes({ error: "not-found", warnings }, 404);
  return jsonRes({ ok: true, id, warnings });
}

async function postRuleDelete(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const id = Number(body.value.id);
  if (!Number.isInteger(id) || id <= 0) return jsonRes({ error: "bad-input" }, 400);
  const cols = await tableInfo(env.DB, "rules");
  if (!cols.has("id")) return jsonRes({ error: "missing-column", column: "rules.id" }, 503);
  const updated = await dbRun(env.DB, "DELETE FROM rules WHERE id = ?", [id]);
  if (!dbChanges(updated)) return jsonRes({ error: "not-found" }, 404);
  return jsonRes({ ok: true, id });
}

async function postRuleReorder(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const ids = Array.isArray(body.value.ids) ? body.value.ids.map((n) => Number(n)) : null;
  if (!ids || !ids.length || ids.length > 200 || ids.some((n) => !Number.isInteger(n) || n <= 0)) return jsonRes({ error: "bad-input" }, 400);
  const cols = await tableInfo(env.DB, "rules");
  if (!cols.has("priority")) return jsonRes({ error: "missing-column", column: "rules.priority", warnings: ["rules.priority"] }, 503);
  if (new Set(ids).size !== ids.length) return jsonRes({ error: "bad-input" }, 400);
  const now = isoNow();
  const stmts = ids.map((id, i) => {
    const priority = ids.length - i;
    return cols.has("updated_at")
      ? env.DB.prepare("UPDATE rules SET priority = ?, updated_at = ? WHERE id = ?").bind(priority, now, id)
      : env.DB.prepare("UPDATE rules SET priority = ? WHERE id = ?").bind(priority, id);
  });
  // One batch is one transaction in D1: either every priority changes or none does.
  if (typeof env.DB.batch === "function") await env.DB.batch(stmts);
  else for (const stmt of stmts) await stmt.run();
  return jsonRes({ ok: true });
}

async function getBudget(req, url, env) {
  const requested = url.searchParams.get("month") || todayET().slice(0, 7);
  const bounds = monthBounds(requested);
  if (!bounds) return jsonRes({ error: "bad-month" }, 400);
  const gate = await etagGate(req, env, "budget|" + requested);
  if (gate.error) return gate.error;
  if (gate.response) return gate.response;
  const warnings = [];
  const db = env.DB;
  const tCols = gate.schema.get("transactions") || new Map();
  const aCols = gate.schema.get("accounts") || new Map();
  const bCols = gate.schema.get("budgets") || new Map();
  const categories = await loadCategories(db, warnings, gate.stamp);
  const internal = internalNames(categories);
  const spentByCat = new Map();
  const assigned = new Map();
  let spentSql = null;
  let spentBinds = null;
  if (tCols.has("category") && tCols.has("amount") && tCols.has("date")) {
    // Money rules (MONEY_RULES.md): spending per category is spend + refund rows;
    // income categories hold income rows. Transfers and unfiled money in are left out,
    // so an uncategorized paycheck can never make spending negative.
    // Uncategorized charges are kept (as "") so their spending is visible instead of vanishing.
    const kind = moneyKindSql(categories, tCols);
    const where = [countDateSql(tCols) + " >= ?", countDateSql(tCols) + " <= ?", kind.sql + " IN ('spend', 'refund', 'income')", ...await countedParts(db, gate.schema, gate.stamp, tCols, aCols)];
    spentBinds = [bounds.from, bounds.to, ...kind.binds];
    if (!tCols.has("removed")) warn(warnings, "transactions.removed");
    spentSql = "SELECT TRIM(COALESCE(t.category, '')) AS category, SUM(t.amount) AS total FROM transactions t WHERE " + where.join(" AND ") + " GROUP BY TRIM(COALESCE(t.category, ''))";
  }
  const budgetsOk = bCols.size && bCols.has("month") && bCols.has("category") && bCols.has("assigned");
  if (!budgetsOk) warn(warnings, "budgets");
  const [spentRows, assignedRows] = await Promise.all([
    spentSql ? dbAll(db, spentSql, spentBinds) : Promise.resolve([]),
    budgetsOk ? dbAll(db, "SELECT category, assigned FROM budgets WHERE month = ?", [requested]) : Promise.resolve([]),
  ]);
  let uncategorizedSpent = 0;
  for (const row of spentRows) {
    if (!row.category) uncategorizedSpent = Number(row.total) || 0;
    else spentByCat.set(row.category, Number(row.total) || 0);
  }
  for (const row of assignedRows) assigned.set(row.category, Number(row.assigned) || 0);
  const flags = new Map(categories.map((c) => [c.name, c]));
  const seen = new Set();
  const rows = [];
  const push = (name, group, sort) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    const known = flags.get(name);
    if (known ? known.internal : isInternalName(name, internal)) return;
    const income = known ? !!known.income : isIncomeCat(name, group);
    const spent = spentByCat.has(name) ? spentByCat.get(name) : 0;
    const assign = assigned.has(name) ? assigned.get(name) : 0;
    rows.push({
      category: name,
      group: group || "",
      sort: sort == null ? null : sort,
      income,
      assigned: assign,
      spent,
      received: income ? -spent : null,
      remaining: assign - spent,
    });
  };
  for (const c of categories) push(c.name, c.group, c.sort);
  for (const name of spentByCat.keys()) if (!seen.has(name)) push(name, "", null);
  for (const name of assigned.keys()) if (!seen.has(name)) push(name, "", null);
  rows.sort((a, b) => {
    if (a.income !== b.income) return a.income ? -1 : 1;
    const as = a.sort == null ? 9999 : a.sort;
    const bs = b.sort == null ? 9999 : b.sort;
    if (as !== bs) return as - bs;
    return a.category.localeCompare(b.category);
  });
  const incomeRows = rows.filter((r) => r.income);
  const hasIncome = incomeRows.length > 0;
  let incomeTotal = 0;
  for (const r of incomeRows) incomeTotal += -r.spent;
  let assignedTotal = 0;
  let spentTotal = uncategorizedSpent;
  for (const r of rows) if (!r.income) { assignedTotal += r.assigned; spentTotal += r.spent; }
  return booksJson({
    month: requested,
    from: bounds.from,
    to: bounds.to,
    has_income: hasIncome,
    income_total: hasIncome ? incomeTotal : null,
    assigned_total: assignedTotal,
    spent_total: spentTotal,
    uncategorized_spent: uncategorizedSpent,
    to_be_assigned: hasIncome ? incomeTotal - assignedTotal : null,
    rows,
    warnings,
  }, gate.etag);
}

async function postBudgetAssign(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const month = monthKey(body.value.month);
  const category = asText(body.value.category, 120);
  const assigned = asMoney(body.value.assigned);
  if (!month || !monthBounds(month) || !category || assigned == null || Math.abs(assigned) > 1e9) return jsonRes({ error: "bad-input" }, 400);
  const cols = await tableInfo(env.DB, "budgets");
  if (!cols.has("month") || !cols.has("category") || !cols.has("assigned")) {
    return jsonRes({ error: "missing-column", column: "budgets", warnings: ["budgets"] }, 503);
  }
  const existing = await dbFirst(env.DB, "SELECT category FROM budgets WHERE month = ? AND category = ?", [month, category]);
  if (existing) await dbRun(env.DB, "UPDATE budgets SET assigned = ? WHERE month = ? AND category = ?", [assigned, month, category]);
  else await dbRun(env.DB, "INSERT INTO budgets (month, category, assigned) VALUES (?, ?, ?)", [month, category, assigned]);
  // Budget edits are not in budget-bot's data_version triggers, so bump it here
  // or the budget page would keep serving the previous ETag.
  await bumpDataVersion(env.DB);
  return jsonRes({ ok: true, month, category, assigned });
}

async function bumpDataVersion(db) {
  const cols = await tableInfo(db, "data_version");
  if (!cols.has("version")) return;
  const row = await dbFirst(db, "SELECT version FROM data_version WHERE id = 1");
  if (!row) await dbRun(db, "INSERT INTO data_version (id, version) VALUES (1, 1)");
  else await dbRun(db, "UPDATE data_version SET version = COALESCE(version, 0) + 1 WHERE id = 1");
}

function botBinding(env) {
  const bot = env && env.BUDGET_BOT;
  if (!bot) return null;
  return bot;
}

// budget-bot throws Errors whose message names the real cause (already stripped of
// tokens). Pass that message to the page instead of a generic "server error", so the
// owner sees, for example, "The bank login is saved (...)" and does not link again.
class BotError extends Error {}
async function callBot(env, method, ...args) {
  const bot = botBinding(env);
  if (!bot || typeof bot[method] !== "function") throw new BotError("bot-unbound");
  try {
    return await bot[method](...args);
  } catch (e) {
    const raw = String(e && e.message || e || "").replace(/[\u0000-\u001f]/g, " ").trim();
    const clean = raw.replace(/access[_-]?tokens?\s*[:=]\s*\S+/gi, "access_token=[redacted]").replace(/public[_-]?tokens?\s*[:=]\s*\S+/gi, "public_token=[redacted]").slice(0, 400);
    const err = new BotError("bot-error");
    err.detail = clean || "The bank service failed without saying why.";
    throw err;
  }
}
function botErrorResponse(e) {
  if (e instanceof BotError) {
    if (e.message === "bot-unbound") return jsonRes({ error: "bot-unbound" }, 503);
    booksLog({ op: "bot", ok: false, why: String(e.detail || "").slice(0, 180) });
    return jsonRes({ error: "bot-error", message: e.detail }, 502);
  }
  throw e;
}

const BANK_STATUSES = new Set(["active", "login_required", "expiring", "removed"]);

function clipText(v, max) {
  return typeof v === "string" ? v.slice(0, max) : "";
}

// A short account description safe to send to the browser. Accepts a string or an object.
function normalizeAccountRefs(value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const raw of list) {
    if (typeof raw === "string") {
      const name = raw.trim().slice(0, 120);
      if (name) out.push({ account_id: "", name, mask: "", institution: "", status: "" });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const account_id = clipText(raw.account_id, 200);
    const name = clipText(raw.name, 120);
    const mask = clipText(raw.mask, 8);
    const institution = clipText(raw.institution, 120);
    const status = accountStatusValue(raw.status);
    const merged_into = clipText(raw.merged_into, 200);
    if (!account_id && !name && !mask) continue;
    const row = { account_id, name, mask, institution, status };
    if (merged_into) row.merged_into = merged_into;
    out.push(row);
  }
  return out.slice(0, 100);
}

async function d1AccountRows(db) {
  if (!db || typeof db.prepare !== "function") return [];
  const cols = await tableInfo(db, "accounts");
  if (!cols.has("account_id")) return [];
  const parts = ["account_id"];
  for (const c of ["item_id", "name", "mask", "type", "institution", "status", "nickname"]) if (cols.has(c)) parts.push(c);
  const rows = await dbAll(db, "SELECT " + parts.join(", ") + " FROM accounts");
  return rows.map((r) => ({
    account_id: r.account_id || "",
    item_id: r.item_id || "",
    name: r.name || "",
    mask: r.mask || "",
    type: r.type || "",
    institution: r.institution || "",
    status: cols.has("status") ? (accountStatusValue(r.status) || "active") : "",
    nickname: r.nickname || "",
  }));
}

function sameAccount(row, itemId, account) {
  const id = clipText(account && account.account_id, 200);
  if (id) return row.account_id === id;
  if (row.item_id && itemId && row.item_id !== itemId) return false;
  const mask = String(account && account.mask || "").trim().toUpperCase();
  const name = String(account && account.name || "").trim().toLowerCase();
  if (!mask && !name) return false;
  if (mask && String(row.mask || "").trim().toUpperCase() !== mask) return false;
  if (name && String(row.name || "").trim().toLowerCase() !== name) return false;
  return true;
}

// listItems may not know account ids or the new status column yet. Fill both from D1
// when they are there, and keep hidden or missing accounts the bot list left out so
// the page can still unhide them.
function enrichBankAccounts(item, d1) {
  const itemId = item && item.item_id || "";
  const used = new Set();
  const botAccounts = Array.isArray(item && item.accounts) ? item.accounts : [];
  const fromBot = botAccounts.map((a) => {
    const row = d1.find((r) => !used.has(r.account_id) && sameAccount(r, itemId, a)) || null;
    if (row) used.add(row.account_id);
    const status = accountStatusValue(a && a.status) || (row && row.status) || "active";
    return {
      account_id: clipText(a && a.account_id, 200) || (row && row.account_id) || "",
      name: (a && a.name) || (row && row.name) || "",
      mask: (a && a.mask) || (row && row.mask) || "",
      type: (a && a.type) || (row && row.type) || "",
      institution: (a && a.institution) || (row && row.institution) || (item && item.institution) || "",
      status,
      nickname: row && row.nickname || "",
      current_balance: typeof a?.current_balance === "number" ? a.current_balance : null,
      available_balance: typeof a?.available_balance === "number" ? a.available_balance : null,
      currency: a && a.currency || null,
      balance_fetched_at: a && a.balance_fetched_at || null,
    };
  });
  const extra = d1.filter((r) => r.item_id && r.item_id === itemId && !used.has(r.account_id) && (r.status === "hidden" || r.status === "missing" || r.status === "active")).map((r) => ({
    account_id: r.account_id,
    name: r.name,
    mask: r.mask,
    type: r.type,
    institution: r.institution || (item && item.institution) || "",
    status: r.status || "active",
    nickname: r.nickname || "",
    current_balance: null,
    available_balance: null,
    currency: null,
    balance_fetched_at: null,
  }));
  return fromBot.concat(extra).filter((a) => a.status !== "merged" && a.status !== "deleted");
}

async function getBanks(req, env) {
  let items;
  try { items = await callBot(env, "listItems"); } catch (e) { return botErrorResponse(e); }
  if (!Array.isArray(items)) return jsonRes({ error: "bot-bad-response" }, 502);
  let d1 = [];
  try { d1 = await d1AccountRows(env.DB); } catch (e) { d1 = []; }
  const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : null);
  const safe = items.map((item) => ({
    item_id: item && item.item_id || "",
    institution: item && item.institution || "",
    status: BANK_STATUSES.has(item && item.status) ? item.status : (item && item.status ? String(item.status).slice(0, 40) : "active"),
    last_synced_at: item && item.last_synced_at || null,
    last_error: text(item && item.last_error, 400),
    last_error_code: text(item && item.last_error_code, 80),
    last_error_at: text(item && item.last_error_at, 40),
    accounts: enrichBankAccounts(item, d1),
  }));
  const body = { items: safe };
  const etag = etagOf(JSON.stringify(body));
  if (booksIfNoneMatch(req, etag)) return notModified(etag);
  return booksJson(body, etag);
}

async function postLinkToken(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  // With item_id: Reconnect (Plaid update mode) for a bank that is already linked.
  const itemId = body.value.item_id == null ? null : asId(body.value.item_id);
  if (body.value.item_id != null && !itemId) return jsonRes({ error: "bad-input" }, 400);
  // An older budget-bot ignores the item id and returns a NEW-bank link, which would
  // use up a Plaid connection slot. Only allow Reconnect when budget-bot supports it
  // and confirms the token is in update mode.
  if (itemId && (!botBinding(env) || typeof botBinding(env).finishReconnect !== "function")) {
    return jsonRes({ error: "bot-error", message: "Reconnect needs the newer budget-bot. Merge and deploy budget-bot first; nothing was changed." }, 503);
  }
  let result;
  try { result = itemId ? await callBot(env, "createLinkToken", itemId) : await callBot(env, "createLinkToken"); } catch (e) { return botErrorResponse(e); }
  const token = result && typeof result.link_token === "string" ? result.link_token : "";
  if (!token) return jsonRes({ error: "bot-bad-response" }, 502);
  if (itemId && result.mode !== "update") return jsonRes({ error: "bot-error", message: "budget-bot did not return a Reconnect link, so it was not opened. Nothing was changed." }, 502);
  return jsonRes({ link_token: token, mode: itemId ? "update" : "new", item_id: itemId || undefined });
}

async function postReconnected(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const itemId = asId(body.value.item_id);
  if (!itemId) return jsonRes({ error: "bad-input" }, 400);
  let result;
  try { result = await callBot(env, "finishReconnect", itemId); } catch (e) { return botErrorResponse(e); }
  // Older budget-bot returns transaction counts. The newer one returns the accounts
  // that were added, went missing, or were merged. Both shapes are accepted.
  const addedRefs = Array.isArray(result && result.added) ? normalizeAccountRefs(result.added) : [];
  const missingRefs = normalizeAccountRefs(result && result.missing);
  const mergedRefs = normalizeAccountRefs(result && result.merged);
  return jsonRes({
    ok: true,
    item_id: itemId,
    institution: result && result.institution || "",
    added: typeof (result && result.added) === "number" ? result.added : addedRefs.length,
    modified: result && typeof result.modified === "number" ? result.modified : 0,
    removed: result && typeof result.removed === "number" ? result.removed : 0,
    accounts_added: addedRefs,
    accounts_missing: missingRefs,
    accounts_merged: mergedRefs,
  });
}

async function keepAccountsFromDb(env, itemId) {
  let rows = [];
  try { rows = await d1AccountRows(env.DB); } catch (e) { rows = []; }
  return rows.filter((r) => r.item_id === itemId && (r.status === "active" || r.status === "missing" || r.status === "")).map((r) => ({
    account_id: r.account_id,
    name: r.name,
    mask: r.mask,
    institution: r.institution,
    status: r.status || "active",
  }));
}

async function getAccountsToKeep(url, env) {
  const itemId = asId(url.searchParams.get("item_id") || "");
  if (!itemId) return jsonRes({ error: "bad-input" }, 400);
  const bot = botBinding(env);
  if (bot && typeof bot.accountsToKeep === "function") {
    let result;
    try { result = await callBot(env, "accountsToKeep", itemId); } catch (e) { return botErrorResponse(e); }
    const accounts = normalizeAccountRefs(result && Array.isArray(result.accounts) ? result.accounts : result);
    return jsonRes({ item_id: itemId, accounts });
  }
  return jsonRes({ item_id: itemId, accounts: await keepAccountsFromDb(env, itemId) });
}

function botMethodMissing(label) {
  return jsonRes({ error: "bot-error", message: label + " needs the newer budget-bot. Nothing was changed." }, 503);
}

async function postAccountVisibility(req, env, action) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const accountId = asId(body.value.account_id);
  if (!accountId) return jsonRes({ error: "bad-input" }, 400);
  const method = action === "hide" ? "hideAccount" : "unhideAccount";
  const bot = botBinding(env);
  if (!bot || typeof bot[method] !== "function") return botMethodMissing(action === "hide" ? "Hiding an account" : "Showing an account again");
  try { await callBot(env, method, accountId); } catch (e) { return botErrorResponse(e); }
  return jsonRes({ ok: true, account_id: accountId, status: action === "hide" ? "hidden" : "active" });
}

async function postDeleteAccount(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const accountId = asId(body.value.account_id);
  if (!accountId) return jsonRes({ error: "bad-input" }, 400);
  if (body.value.confirm !== true) return jsonRes({ error: "needs-confirm" }, 400);
  const bot = botBinding(env);
  if (!bot || typeof bot.deleteAccount !== "function") return botMethodMissing("Deleting an account");
  try { await callBot(env, "deleteAccount", accountId, { confirm: true }); } catch (e) { return botErrorResponse(e); }
  return jsonRes({ ok: true, account_id: accountId, status: "deleted" });
}

async function postExchange(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const publicToken = asText(body.value.public_token, 500);
  if (!publicToken) return jsonRes({ error: "bad-input" }, 400);
  // budget-bot takes { id, name }. Forward only those two fields, never arbitrary browser data.
  const raw = body.value.institution;
  if (raw != null && (typeof raw !== "object" || Array.isArray(raw))) return jsonRes({ error: "bad-input" }, 400);
  let institution;
  if (raw) {
    const name = asOptionalText(typeof raw.name === "string" ? raw.name : "", 120) || "";
    const idRaw = typeof raw.id === "string" ? raw.id : typeof raw.institution_id === "string" ? raw.institution_id : "";
    const id = asOptionalText(idRaw, 80) || "";
    if (name || id) institution = { id, name };
  }
  let result;
  try { result = await callBot(env, "exchangePublicToken", publicToken, institution); } catch (e) { return botErrorResponse(e); }
  return jsonRes({
    ok: true,
    item_id: result && result.item_id || "",
    institution: result && result.institution || "",
  });
}

async function postSync(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  let result;
  try { result = await callBot(env, "syncNow"); } catch (e) { return botErrorResponse(e); }
  const items = Array.isArray(result && result.items) ? result.items.map((it) => ({
    item_id: it && it.item_id || "",
    institution: it && it.institution || "",
    added: it && it.added || 0,
    modified: it && it.modified || 0,
    removed: it && it.removed || 0,
    error: it && typeof it.error === "string" ? it.error.slice(0, 400) : null,
    login_required: !!(it && it.login_required),
    skipped: !!(it && it.skipped),
  })) : [];
  return jsonRes({
    ok: true,
    added: result && result.added || 0,
    modified: result && result.modified || 0,
    removed: result && result.removed || 0,
    items,
  });
}

async function postRemove(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  if (!botBinding(env) || typeof botBinding(env).removeItem !== "function") return jsonRes({ error: "bot-unbound" }, 503);
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const itemId = asId(body.value.item_id);
  if (!itemId) return jsonRes({ error: "bad-input" }, 400);
  try { await callBot(env, "removeItem", itemId); } catch (e) { return botErrorResponse(e); }
  return jsonRes({ ok: true, item_id: itemId });
}

// Runs budget-bot's rules over the Review list (posted, uncategorized charges).
// Returns null when budget-bot has no applyRules yet, so callers can say so.
async function runBotRules(env) {
  const bot = botBinding(env);
  if (!bot || typeof bot.applyRules !== "function") return null;
  const r = await callBot(env, "applyRules");
  return { checked: Number(r && r.checked) || 0, labeled: Number(r && r.labeled) || 0 };
}

// Income that arrives the same way every time (a paycheck, to the cent): one rule files every
// future deposit of exactly that amount from that payer as Income with its source. The rule is
// an ordinary rule (amount_min = amount_max = the deposit, in Plaid's sign, so negative), which
// budget-bot already applies to new posted rows with no category.
function depositRuleSpec(row) {
  const text = merchantOf(row || {});
  if (!text) return null;
  const field = row.merchant_name ? "merchant_name" : "name";
  // Bank text often ends in a check or reference number that changes every time
  // ("MOBILE DEPOSIT REF 81234"). Keep the words before the first one with a digit.
  const keep = [];
  for (const w of text.split(/\s+/)) { if (/\d/.test(w)) break; keep.push(w); }
  const head = keep.join(" ").replace(/[^A-Za-z0-9)]+$/, "").trim();
  if (head.length >= 4 && head !== text) return { field, match_type: "prefix", pattern: head };
  return { field, match_type: "exact", pattern: text };
}

async function depositRuleState(db, tCols, id) {
  const pick = (c) => (tCols.has(c) ? c : "NULL AS " + c);
  const row = await dbFirst(db, "SELECT " + ["merchant_name", "name", "amount", "category", "income_source", "pending"].map(pick).join(", ") + " FROM transactions WHERE transaction_id = ?" + (tCols.has("removed") ? " AND COALESCE(removed, 0) = 0" : ""), [id]);
  if (!row) return { error: "not-found" };
  const amount = asMoney(row.amount);
  if (amount == null || !(amount < 0)) return { error: "deposit-not-money-in" };
  if (row.category !== "Income" || !String(row.income_source || "").trim()) return { error: "deposit-needs-source" };
  const spec = depositRuleSpec(row);
  if (!spec) return { error: "no-merchant" };
  const rCols = await tableInfo(db, "rules");
  if (!rCols.has("pattern") || !rCols.has("category") || !rCols.has("amount_min") || !rCols.has("amount_max")) return { error: "rules-columns" };
  const existing = await dbFirst(db,
    "SELECT id" + (rCols.has("income_source") ? ", income_source" : "") + " FROM rules WHERE lower(pattern) = lower(?) AND category = 'Income' AND amount_min IS NOT NULL AND amount_max IS NOT NULL AND ABS(amount_min - ?) < 0.005 AND ABS(amount_max - ?) < 0.005 LIMIT 1",
    [spec.pattern, amount, amount]);
  return { row, amount, spec, source: String(row.income_source).trim(), existing, rCols };
}

// After a source is picked: two or more deposits of exactly this amount carry this source and
// no rule covers them yet, so offer one.
async function depositRuleOffer(db, tCols, id) {
  if (!tCols.has("income_source") || !tCols.has("amount")) return null;
  const st = await depositRuleState(db, tCols, id);
  if (st.error || st.existing) return null;
  const same = await dbFirst(db,
    "SELECT COUNT(*) AS n FROM transactions WHERE category = 'Income' AND income_source = ? AND ABS(amount - ?) < 0.005" + (tCols.has("removed") ? " AND COALESCE(removed, 0) = 0" : ""),
    [st.source, st.amount]);
  if (!same || Number(same.n) < 2) return null;
  return { transaction_id: id, payer: st.spec.pattern, amount: Math.abs(st.amount), source: st.source, count: Number(same.n) };
}

async function postDepositRule(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const id = asId(body.value.transaction_id);
  if (!id) return jsonRes({ error: "bad-input" }, 400);
  const db = env.DB;
  const tCols = await tableInfo(db, "transactions");
  if (!tCols.has("income_source")) return jsonRes({ error: "missing-column", column: "transactions.income_source" }, 503);
  const st = await depositRuleState(db, tCols, id);
  if (st.error === "not-found") return jsonRes({ error: "not-found" }, 404);
  if (st.error === "rules-columns") return jsonRes({ error: "missing-column", column: "rules.amount_min" }, 503);
  if (st.error) return jsonRes({ error: st.error }, 400);
  const warnings = [];
  let ruleId;
  if (st.existing) {
    ruleId = st.existing.id;
    if (st.rCols.has("income_source") && st.existing.income_source !== st.source) {
      await dbRun(db, "UPDATE rules SET income_source = ?" + (st.rCols.has("updated_at") ? ", updated_at = ?" : "") + " WHERE id = ?",
        st.rCols.has("updated_at") ? [st.source, isoNow(), ruleId] : [st.source, ruleId]);
    }
  } else {
    const made = await insertRule(db, warnings, { ...st.spec, category: "Income", income_source: st.source, amount_min: st.amount, amount_max: st.amount, account_mask: "", created_from_transaction_id: id });
    if (made.error) return jsonRes({ error: "missing-column", column: made.error, warnings }, 503);
    ruleId = made.id;
  }
  // File any matching deposit still waiting with no category.
  let applied = null;
  try { applied = await runBotRules(env); } catch (e) { warn(warnings, "apply-failed"); }
  return jsonRes({ ok: true, rule_id: ruleId, existed: !!st.existing, payer: st.spec.pattern, amount: Math.abs(st.amount), source: st.source, applied, warnings });
}

async function postRulesApply(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  let result;
  try { result = await runBotRules(env); } catch (e) { return botErrorResponse(e); }
  if (!result) return jsonRes({ error: "bot-unbound" }, 503);
  return jsonRes({ ok: true, ...result });
}

const EXPORT_MAX = 50000;

function csvCell(value) {
  // Numbers (amounts, the pending flag) are written as-is. Only text can carry a
  // spreadsheet formula, so only text gets the leading apostrophe.
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  let s = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

async function getExport(req, url, env) {
  const from = isoDate(url.searchParams.get("from") || "") || "1900-01-01";
  const to = isoDate(url.searchParams.get("to") || "") || todayET();
  if (url.searchParams.get("from") && !isoDate(url.searchParams.get("from"))) return jsonRes({ error: "bad-date" }, 400);
  if (url.searchParams.get("to") && !isoDate(url.searchParams.get("to"))) return jsonRes({ error: "bad-date" }, 400);
  if (from > to) return jsonRes({ error: "bad-range" }, 400);
  const gate = await etagGate(req, env, "export|" + url.search);
  if (gate.error) return gate.error;
  if (gate.response) return gate.response;
  const db = env.DB;
  const tCols = gate.schema.get("transactions") || new Map();
  const aCols = gate.schema.get("accounts") || new Map();
  if (!tCols.has("transaction_id")) return jsonRes({ error: "missing-column", column: "transactions.transaction_id" }, 503);
  const where = ["1 = 1", ...await countedParts(db, gate.schema, gate.stamp, tCols, aCols)];
  const binds = [];
  if (tCols.has("date")) {
    where.push("t.date >= ?");
    where.push("t.date <= ?");
    binds.push(from, to);
  }
  const q = url.searchParams;
  const textFilter = (key, cols) => {
    const value = String(q.get(key) || "").trim().slice(0, 200);
    if (!value) return;
    const available = cols.filter((c) => tCols.has(c));
    if (available.length) {
      where.push("(" + available.map((c) => "LOWER(COALESCE(t." + c + ", '')) LIKE ? ESCAPE '\\'").join(" OR ") + ")");
      for (const _ of available) binds.push(likeNeedle(value.toLowerCase()));
    }
  };
  textFilter("name", ["merchant_name", "name"]);
  textFilter("note", ["note"]);
  const categoriesFilter = q.getAll("category").filter(Boolean).slice(0, 30);
  if (categoriesFilter.length && tCols.has("category")) {
    where.push("t.category IN (" + categoriesFilter.map(() => "?").join(",") + ")");
    binds.push(...categoriesFilter);
  }
  const accountsFilter = q.getAll("account_id").filter(Boolean).slice(0, 30);
  if (accountsFilter.length && tCols.has("account_id")) {
    where.push("t.account_id IN (" + accountsFilter.map(() => "?").join(",") + ")");
    binds.push(...accountsFilter);
  }
  for (const [key, op] of [["min", ">="], ["max", "<="]]) {
    const raw = q.get(key);
    if (!raw) continue;
    const amount = asMoney(raw);
    if (amount == null) return jsonRes({ error: "bad-amount" }, 400);
    if (tCols.has("amount")) { where.push("ABS(t.amount) " + op + " ?"); binds.push(amount); }
  }
  if (q.get("exact")) {
    const amount = asMoney(q.get("exact"));
    if (amount == null) return jsonRes({ error: "bad-amount" }, 400);
    if (tCols.has("amount")) { where.push("ROUND(ABS(t.amount), 2) = ?"); binds.push(amount); }
  }
  if (["0", "1"].includes(q.get("pending")) && tCols.has("pending")) {
    where.push("COALESCE(t.pending, 0) = ?");
    binds.push(Number(q.get("pending")));
  }
  const kindFilter = q.get("kind");
  if (kindFilter && !["spend", "refund", "income", "unfiled", "transfer"].includes(kindFilter)) return jsonRes({ error: "bad-kind" }, 400);
  const joinedExport = aCols.size && aCols.has("account_id") && tCols.has("account_id");
  const join = joinedExport ? " LEFT JOIN accounts a ON a.account_id = t.account_id" : "";
  const kind = moneyKindSql(await loadCategories(db, [], gate.stamp), tCols);
  if (kindFilter) { where.push("(" + kind.sql + ") = ?"); binds.push(...kind.binds, kindFilter); }
  const rows = await dbAll(db, "SELECT " + txnSelect(tCols, joinedExport ? aCols : new Map()) + ", " + kind.sql + " AS kind FROM transactions t" + join + " WHERE " + where.join(" AND ") + " ORDER BY " + (tCols.has("date") ? "t.date, t.transaction_id" : "t.transaction_id") + " LIMIT " + (EXPORT_MAX + 1), [...kind.binds, ...binds]);
  // Never hand back a silently cut-off file.
  if (rows.length > EXPORT_MAX) return jsonRes({ error: "range-too-large", limit: EXPORT_MAX }, 400);
  const header = ["date", "merchant_name", "name", "amount", "kind", "category", "category_source", "account_name", "account_mask", "note", "pending", "transaction_id", "counts_in_month"];
  const lines = [header.join(",")];
  for (const row of rows) {
    const pub = publicTxn(row);
    lines.push([
      pub.date, pub.merchant_name, pub.name, pub.amount == null ? "" : pub.amount, row.kind || "", pub.category, pub.category_source,
      pub.account_name, pub.account_mask, pub.note, pub.pending, pub.transaction_id, pub.budget_month,
    ].map(csvCell).join(","));
  }
  return csvResponse(lines, "budget-transactions-" + from + "-to-" + to + ".csv", gate.etag);
}

function csvResponse(lines, filename, etag) {
  return new Response(lines.join("\r\n") + "\r\n", {
    headers: booksCacheHeaders(etag, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": "attachment; filename=\"" + filename + "\"",
    }),
  });
}

const ARCHIVE_IDS_MAX = 200;
const ARCHIVE_REASON_MAX = 160;

function archiveReady(tCols) {
  return ["archived", "archived_at", "archive_reason", "updated_at"].every((key) => tCols.has(key));
}

function archiveUnavailable() {
  return jsonRes({ error: "archive-migration" }, 503);
}

function archiveConditions(tCols, archived, alias = "t.") {
  const where = [alias + "archived = " + (archived ? "1" : "0")];
  if (tCols.has("removed")) where.push("COALESCE(" + alias + "removed, 0) = 0");
  // Trip Mode Test entries are archived so nothing counts them; they are not real
  // archived spending, so the Archive page neither lists nor unarchives them.
  if (tCols.has("trip_test")) where.push("COALESCE(" + alias + "trip_test, 0) = 0");
  return where;
}

async function getArchive(req, url, env, exporting = false) {
  const gate = await etagGate(req, env, "archive|" + url.pathname + url.search);
  if (gate.error) return gate.error;
  const tCols = gate.schema.get("transactions");
  if (!archiveReady(tCols)) {
    return exporting ? archiveUnavailable() : jsonRes({ ready: false, transactions: [], total: 0 });
  }
  if (gate.response) return gate.response;
  const aCols = gate.schema.get("accounts");
  const joined = aCols.has("account_id") && tCols.has("account_id") ? aCols : new Map();
  const table = " FROM transactions t" + (joined.size ? " LEFT JOIN accounts a ON a.account_id = t.account_id" : "");
  const q = url.searchParams;
  const from = isoDate(q.get("from"));
  const to = isoDate(q.get("to"));
  if ((q.has("from") && !from) || (q.has("to") && !to)) return jsonRes({ error: "bad-date" }, 400);
  if (from && to && from > to) return jsonRes({ error: "bad-range" }, 400);
  const limit = Number(q.get("limit") || 50);
  const offset = Number(q.get("offset") || 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
    return jsonRes({ error: "bad-pagination" }, 400);
  }
  const base = archiveConditions(tCols, true).join(" AND ");
  const where = [base], binds = [];
  const add = (sql, value) => { where.push(sql); binds.push(value); };
  if (from) add("t.date >= ?", from);
  if (to) add("t.date <= ?", to);
  if (q.get("account_id") && tCols.has("account_id")) add("t.account_id = ?", q.get("account_id"));
  if (q.get("reason")) add("LOWER(COALESCE(t.archive_reason, '')) = LOWER(?)", q.get("reason").trim());
  const terms = String(q.get("q") || "").toLowerCase().slice(0, 200).trim().split(/\s+/).filter(Boolean).slice(0, 8);
  if (terms.length) {
    const search = ["merchant_name", "name", "note", "category", "archive_reason"].filter((c) => tCols.has(c))
      .map((c) => "COALESCE(t." + c + ", '')").join(" || ' ' || ");
    for (const term of terms) add("LOWER(" + search + ") LIKE ? ESCAPE '\\'", likeNeedle(term));
  }
  const clause = table + " WHERE " + where.join(" AND ");
  const rowsSql = "SELECT " + txnSelect(tCols, joined) + clause + " ORDER BY t.date DESC, t.transaction_id DESC LIMIT ?";
  const db = env.DB;
  if (exporting) {
    const rows = await dbAll(db, rowsSql, [...binds, EXPORT_MAX + 1]);
    if (rows.length > EXPORT_MAX) return jsonRes({ error: "range-too-large", limit: EXPORT_MAX }, 400);
    const columns = ["date", "merchant", "name", "amount", "category", "account_name", "note", "archived_at", "archive_reason", "transaction_id"];
    const lines = [columns.join(","), ...rows.map((row) => {
      const tx = publicTxn(row);
      return columns.map((key) => csvCell(tx[key])).join(",");
    })];
    return csvResponse(lines, "budget-archive.csv", gate.etag);
  }
  const jobs = [
    { sql: rowsSql + " OFFSET ?", binds: [...binds, limit, offset] },
    { sql: "SELECT COUNT(*) AS total" + clause, binds },
    { sql: "SELECT DISTINCT t.archive_reason AS reason FROM transactions t WHERE " + base +
      " AND COALESCE(t.archive_reason, '') <> '' ORDER BY reason" },
  ];
  if (joined.size) {
    const columns = ["name", "nickname", "mask"].filter((c) => joined.has(c));
    jobs.push({ sql: "SELECT DISTINCT a.account_id" + columns.map((c) => ", a." + c).join("") + table +
      " WHERE " + base + " AND a.account_id IS NOT NULL ORDER BY a.account_id" });
  }
  const [rows, counts, reasons, accounts = []] = await dbBatch(db, jobs);
  const total = Number(counts[0]?.total) || 0;
  return booksJson({ ready: true, transactions: rows.map(publicTxn), total, hasMore: offset + rows.length < total,
    reasons: reasons.map((r) => r.reason), accounts }, gate.etag);
}

async function writeArchive(db, archived, reason, where, binds) {
  // One SQLite statement is atomic, including for the two halves of a pair.
  // json_each in the ID filter keeps large selections under D1's parameter cap.
  const now = isoNow();
  const result = await dbRun(db,
    "UPDATE transactions SET archived = ?, archived_at = ?, archive_reason = ?, updated_at = ? WHERE " + where.join(" AND "),
    [archived ? 1 : 0, archived ? now : null, archived ? reason : null, now, ...binds]);
  return jsonRes({ ok: true, changed: dbChanges(result) });
}

async function postArchive(req, env, archived) {
  const auth = await requireBooksUser(req, env);
  if (!auth.ok) return auth.res;
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const ids = body.value?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > ARCHIVE_IDS_MAX || ids.some((id) => !asId(id))) {
    return jsonRes({ error: "archive-ids", limit: ARCHIVE_IDS_MAX }, 400);
  }
  const reason = archived ? asOptionalText(body.value.reason, ARCHIVE_REASON_MAX) : "";
  if (reason == null) return jsonRes({ error: "archive-reason" }, 400);
  const tCols = await tableInfo(env.DB, "transactions");
  if (!archiveReady(tCols)) return archiveUnavailable();
  const where = [...archiveConditions(tCols, !archived, ""), "transaction_id IN (SELECT value FROM json_each(?))"];
  return writeArchive(env.DB, archived, reason || "user", where, [JSON.stringify([...new Set(ids.map(asId))])]);
}

async function postArchiveBeforeStart(req, env) {
  const auth = await requireBooksUser(req, env);
  if (!auth.ok) return auth.res;
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const tCols = await tableInfo(env.DB, "transactions");
  if (!archiveReady(tCols)) return archiveUnavailable();
  // "Before the start" by the date it counts on, so a charge the owner moved into the
  // budget with Count in month (budget_month) is not archived away from that month.
  const counted = countDateSql(tCols).replace(/\bt\./g, "");
  const where = [...archiveConditions(tCols, false, ""), counted + " < ?"];
  const start = AI_HOUSE.start_date;
  if (body.value?.confirm === true) return writeArchive(env.DB, true, "pre-start", where, [start]);
  const row = await dbFirst(env.DB, "SELECT COUNT(*) AS total FROM transactions WHERE " + where.join(" AND "), [start]);
  return jsonRes({ total: Number(row?.total) || 0, before: start });
}

function similarArchiveMerchants(left, right) {
  const normalize = (text) => String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const a = normalize(left), b = normalize(right);
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const tokens = new Set(a.split(" ").filter((word) => word.length >= 4));
  return b.split(" ").some((word) => tokens.has(word));
}

async function getArchivePairs(req, env) {
  const gate = await etagGate(req, env, "archive-pairs");
  if (gate.error) return gate.error;
  const tCols = gate.schema.get("transactions");
  if (!archiveReady(tCols)) return archiveUnavailable();
  if (gate.response) return gate.response;
  const db = env.DB;
  const aCols = gate.schema.get("accounts");
  const quiet = await quietAccountIds(db, gate.schema, gate.stamp);
  const cond = (alias) => {
    const parts = countedTxnFilters(tCols, aCols, quiet, alias);
    if (tCols.has("pending")) parts.push("COALESCE(" + alias + ".pending, 0) = 0");
    return parts.join(" AND ");
  };
  const merchant = (alias) => {
    const values = ["merchant_name", "name"].filter((column) => tCols.has(column))
      .map((column) => "NULLIF(TRIM(" + alias + "." + column + "), '')");
    return values.length ? "COALESCE(" + [...values, "''"].join(", ") + ")" : "''";
  };
  const rows = await dbAll(db, `SELECT a.transaction_id AS charge_id, b.transaction_id AS credit_id,
    a.date AS charge_date, b.date AS credit_date, a.amount AS charge_amount, b.amount AS credit_amount,
    ${merchant("a")} AS charge_merchant, ${merchant("b")} AS credit_merchant,
    a.account_id, ABS(julianday(a.date) - julianday(b.date)) AS days
    FROM transactions a JOIN transactions b ON b.account_id = a.account_id
      AND b.date BETWEEN date(a.date, '-60 days') AND date(a.date, '+60 days')
      AND b.amount < 0 AND b.amount BETWEEN -a.amount - 0.005 AND -a.amount + 0.005
      AND ROUND(a.amount + b.amount, 2) = 0
    WHERE a.amount > 0 AND ${cond("a")} AND ${cond("b")}
    ORDER BY days, a.date DESC, a.transaction_id, b.transaction_id`);
  const used = new Set(), pairs = [];
  for (const row of rows) {
    if (used.has(row.charge_id) || used.has(row.credit_id) || !similarArchiveMerchants(row.charge_merchant, row.credit_merchant)) continue;
    used.add(row.charge_id);
    used.add(row.credit_id);
    pairs.push({
      account_id: row.account_id,
      charge: { transaction_id: row.charge_id, date: row.charge_date, amount: row.charge_amount, merchant: row.charge_merchant },
      credit: { transaction_id: row.credit_id, date: row.credit_date, amount: row.credit_amount, merchant: row.credit_merchant },
    });
  }
  return booksJson({ pairs }, gate.etag);
}

// Account nicknames: the built-in list, replaced on each request by the ones saved in Settings (site_settings.js).
const ACCOUNT_NICKNAMES_DEFAULT = __ACCOUNT_NICKNAMES_JSON__;
// Replaced on each request by the nicknames saved in Settings (site_settings.js).
let ACCOUNT_NICKNAMES = ACCOUNT_NICKNAMES_DEFAULT;

// Day arithmetic used by receipt matching (receipt_match.js). Was next to the removed
// Compare code; kept because it is shared.
function dayNumber(iso) {
  const t = Date.parse(iso + "T00:00:00Z");
  return Number.isFinite(t) ? Math.round(t / 86400000) : null;
}
function addDays(iso, n) {
  const d = dayNumber(iso);
  return d == null ? iso : new Date((d + n) * 86400000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Data for the pages ported from the old dashboard (Snapshot, Trends, Income).
// One compact list of every non-removed transaction; the pages do the arithmetic
// the same way the old dashboard did. created_at is when budget-bot first stored
// the row, which plays the part of the old sheet's "first seen" time.
const ACTIVITY_MAX = 25000;

async function getActivity(req, env) {
  const gate = await etagGate(req, env, "activity-income-source-v1");
  if (gate.error) return gate.error;
  if (gate.response) return gate.response;
  const tCols = gate.schema.get("transactions") || new Map();
  const aCols = gate.schema.get("accounts") || new Map();
  for (const c of ["transaction_id", "date", "amount"]) {
    if (!tCols.has(c)) return jsonRes({ error: "missing-column", column: "transactions." + c }, 503);
  }
  const col = (name, fallback) => (tCols.has(name) ? "t." + name : fallback);
  const warnings = [];
  const counted = await countedParts(env.DB, gate.schema, gate.stamp, tCols, aCols);
  const [categories, accounts] = await Promise.all([loadCategories(env.DB, warnings, gate.stamp), loadAccounts(env.DB, gate.stamp)]);
  // Every row carries its money-rules kind, so the pages never classify on their own.
  const kind = moneyKindSql(categories, tCols);
  const rows = await dbAll(env.DB, "SELECT t.transaction_id AS id, " + countDateSql(tCols) + " AS date, t.date AS posted, " + col("budget_month", "NULL") + " AS budget_month, t.amount AS amount, " +
      col("merchant_name", "NULL") + " AS merchant_name, " + col("name", "NULL") + " AS name, " +
      col("category", "NULL") + " AS category, " + col("account_id", "NULL") + " AS account_id, " +
      col("pending", "0") + " AS pending, " + col("created_at", "NULL") + " AS created_at, " + col("note", "NULL") + " AS note, " +
      col("income_source", "NULL") + " AS income_source, " + kind.sql + " AS kind" +
      " FROM transactions t WHERE t.date IS NOT NULL" + (counted.length ? " AND " + counted.join(" AND ") : "") +
      " ORDER BY t.date, t.transaction_id LIMIT " + (ACTIVITY_MAX + 1), kind.binds);
  if (rows.length > ACTIVITY_MAX) warn(warnings, "activity-truncated");
  // [id, counted date, amount (Plaid sign), merchant, category, account_id, pending, first stored, note, kind,
  //  bank posted date, count-in month or ""]. The counted date follows "Count in month".
  const out = rows.slice(0, ACTIVITY_MAX).map((r) => [
    r.id, r.date, r.amount == null ? 0 : Number(r.amount), merchantOf(r), r.category || "", r.account_id || "",
    r.pending ? 1 : 0, r.created_at || "", r.note || "", r.kind || "spend", r.posted || r.date, r.budget_month || "", r.income_source || "",
  ]);
  const receiptByTxn = out.length ? await loadReceiptMatchesForTxns(env.DB, out.map((r) => r[0])) : new Map();
  const receipt_matches = {};
  for (const [id, list] of receiptByTxn) receipt_matches[id] = list;
  return booksJson({ rows: out, categories, accounts, internal: internalNames(categories), today: todayET(), warnings, receipt_matches }, gate.etag);
}

// Per-person Snapshot memory: when the page was last opened and which alerts were
// dismissed or marked normal. Kept in BX_PREFS so it follows you across devices.
function livePrefsKey(email) {
  return "books-live-prefs:" + email;
}
function asLivePrefs(v) {
  const o = v && typeof v === "object" ? v : {};
  const strings = (xs, n) => (Array.isArray(xs) ? xs.filter((x) => typeof x === "string" && x.length <= 300).slice(-n) : []);
  return {
    lastVisit: typeof o.lastVisit === "string" && o.lastVisit.length <= 40 ? o.lastVisit : null,
    dismissed: strings(o.dismissed, 1000),
    normal: strings(o.normal, 500),
  };
}
async function handleLivePrefs(req, env, email) {
  if (!env.BX_PREFS) return jsonRes({ error: "prefs-unbound" }, 503);
  if (req.method === "GET") {
    const raw = await env.BX_PREFS.get(livePrefsKey(email), { type: "json" });
    return jsonRes(asLivePrefs(raw));
  }
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const prefs = asLivePrefs(body.value);
  await env.BX_PREFS.put(livePrefsKey(email), JSON.stringify(prefs));
  return jsonRes(prefs);
}

// Net worth from the balances budget-bot caches (account_balances, latest) and its
// daily account_balance_history (budget-bot migration 0004). Plaid's current balance
// is money you have for cash and investment accounts, and money you owe for credit
// cards and loans.
function netWorthGroup(type, subtype) {
  const t = String(type || "").toLowerCase();
  if (t === "depository") return "cash";
  if (t === "investment" || t === "brokerage") return "investment";
  if (t === "credit") return "credit";
  if (t === "loan") return "loan";
  return String(subtype || "").toLowerCase().includes("loan") ? "loan" : "cash";
}

const NETWORTH_HIDDEN_ACCOUNTS = new Set(["manual:trip-cash", "manual:free-cash", "manual:trip-card"]);

async function getNetWorth(req, url, env) {
  const gate = await etagGate(req, env, "networth");
  if (gate.error) return gate.error;
  const from = isoDate(url.searchParams.get("from") || "") || "";
  if (url.searchParams.get("from") && !from) return jsonRes({ error: "bad-date" }, 400);
  const db = env.DB;
  const aCols = gate.schema.get("accounts") || new Map();
  if (!aCols.has("account_id")) return jsonRes({ error: "missing-column", column: "accounts.account_id" }, 503);
  // Existence comes from the cached schema probe, not a fresh sqlite_master lookup.
  const hasLatest = tableReady(gate.schema, "account_balances");
  const hasHistory = tableReady(gate.schema, "account_balance_history");
  // Without data_version, balance tables are outside the stamp, so fold a fingerprint in.
  // With it, account_balances writes already bump the version (history is written in that same sync).
  let stamp = "";
  if (!hasDataVersion(gate.schema)) {
    if (hasLatest) { const r = await dbFirst(db, "SELECT MAX(fetched_at) AS m, COUNT(*) AS n FROM account_balances"); stamp += (r && r.m || "") + "/" + (r && r.n || 0); }
    if (hasHistory) { const r = await dbFirst(db, "SELECT MAX(fetched_at) AS m, COUNT(*) AS n FROM account_balance_history"); stamp += "|" + (r && r.m || "") + "/" + (r && r.n || 0); }
  }
  const etag = etagOf(gate.etag + "|" + stamp + "|" + from);
  if (req.method === "GET" && booksIfNoneMatch(req, etag)) return notModified(etag);
  const pick = ["account_id", "name", "mask", "type", "subtype", "institution", "item_id", "nickname", "status"].filter((c) => aCols.has(c));
  const accountRows = await dbAll(db, "SELECT " + pick.map((c) => "a." + c).join(", ") +
    (hasLatest ? ", b.current_balance AS current_balance, b.fetched_at AS fetched_at" : ", NULL AS current_balance, NULL AS fetched_at") +
    " FROM accounts a" + (hasLatest ? " LEFT JOIN account_balances b ON b.account_id = a.account_id" : ""));
  // A disconnected bank login is left out; budget-bot no longer updates it.
  // A merged, hidden or deleted account is left out too, so a second copy of the
  // same card (Venture X) is not added twice. A missing account still counts.
  let removedItems = new Set();
  const itemCols = gate.schema.get("items") || new Map();
  if (aCols.has("item_id") && itemCols.has("item_id") && itemCols.has("status")) {
    try {
      const rows = await dbAll(db, "SELECT item_id FROM items WHERE status = 'removed'");
      removedItems = new Set(rows.map((r) => r.item_id));
    } catch (e) {}
  }
  const accounts = accountRows.filter((a) => {
    // Trip Mode's own wallets (Cash (trip), Free cash, Card waiting for bank) are bookkeeping
    // accounts with no bank balance; they showed as "Closed · Unavailable" (owner, 2026-12-18).
    if (NETWORTH_HIDDEN_ACCOUNTS.has(a.account_id)) return false;
    if (a.item_id && removedItems.has(a.item_id)) return false;
    if (aCols.has("status") && accountIsQuiet(accountStatusValue(a.status) || "active")) return false;
    return true;
  }).map((a) => {
    const group = netWorthGroup(a.type, a.subtype);
    const status = aCols.has("status") ? (accountStatusValue(a.status) || "active") : "active";
    return {
      account_id: a.account_id,
      name: a.name || "",
      mask: a.mask || "",
      nickname: a.nickname || "",
      institution: a.institution || "",
      type: a.type || "",
      status,
      group,
      side: group === "credit" || group === "loan" ? "liability" : "asset",
      balance: typeof a.current_balance === "number" ? a.current_balance : (a.current_balance == null ? null : Number(a.current_balance)),
      fetched_at: a.fetched_at || null,
    };
  });
  const sideOf = new Map(accounts.map((a) => [a.account_id, a.side]));
  const signed = (a, bal) => (a === "liability" ? -bal : bal);
  let assets = 0, liabilities = 0, incomplete = false, asOf = "";
  for (const a of accounts) {
    if (a.balance == null) {
      if (a.status !== "closed") incomplete = true;
      continue;
    }
    if (a.side === "asset") assets += a.balance; else liabilities += a.balance;
    if (a.fetched_at && a.fetched_at > asOf) asOf = a.fetched_at;
  }
  // History: carry each account's last known balance forward so a day with a
  // missing snapshot does not look like that account was empty.
  const history = [];
  if (hasHistory) {
    const rows = await dbAll(db, "SELECT account_id, date, current_balance FROM account_balance_history WHERE current_balance IS NOT NULL" + (from ? " AND date >= ?" : "") + " ORDER BY date, account_id", from ? [from] : []);
    const last = new Map();
    let day = null;
    const flush = () => {
      if (!day) return;
      let net = 0, a = 0, l = 0;
      for (const [id, bal] of last) {
        const side = sideOf.get(id);
        if (!side) continue;
        if (side === "asset") a += bal; else l += bal;
        net += signed(side, bal);
      }
      history.push({ date: day, net: Math.round(net * 100) / 100, assets: Math.round(a * 100) / 100, liabilities: Math.round(l * 100) / 100, accounts: last.size });
    };
    for (const r of rows) {
      if (r.date !== day) { flush(); day = r.date; }
      last.set(r.account_id, Number(r.current_balance));
    }
    flush();
  }
  const body = {
    current: {
      assets: Math.round(assets * 100) / 100,
      liabilities: Math.round(liabilities * 100) / 100,
      net: Math.round((assets - liabilities) * 100) / 100,
      incomplete,
      as_of: asOf || null,
      accounts,
    },
    history,
    has_history_table: hasHistory,
    has_balances_table: hasLatest,
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { ...booksCacheHeaders(etag), "Content-Type": "application/json; charset=utf-8" } });
}

// Latest inbound receipt emails (extracted fields only). Ready is false until
// migration 0011 has created receipt_messages. Auth is already checked by handleBooks.
async function receiptMessageColumns(db) {
  try {
    const rows = await dbAll(db, "PRAGMA table_info(receipt_messages)");
    return new Set(rows.map((r) => r.name));
  } catch {
    return new Set();
  }
}

async function loadReceiptMatchesForTxns(db, ids) {
  if (!ids.length) return new Map();
  // D1 allows at most 100 bound parameters in one query. Snapshot's activity
  // list is every counted transaction, so the ids must be loaded in chunks.
  const CHUNK = 100;
  const unique = [];
  const seen = new Set();
  for (const id of ids) {
    if (id == null || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const byTxn = new Map();
  const sql = "SELECT m.id, m.receipt_id, m.transaction_id, m.score, m.status, m.created_at, "
    + "r.merchant, r.memo, r.amount AS receipt_amount, r.txn_date, r.direction, r.counterparty, r.subject "
    + "FROM receipt_matches m JOIN receipt_messages r ON r.id = m.receipt_id "
    + "WHERE m.transaction_id IN (";
  const tail = ") AND m.status IN ('suggested', 'accepted', 'ambiguous')";
  try {
    if (unique.length > CHUNK) {
      // Many ids (Snapshot's whole list): one read of every open match is far cheaper than
      // a query per 100 ids, and there are only as many matches as forwarded receipts.
      const all = await dbAll(db, sql.replace("WHERE m.transaction_id IN (", "WHERE 1 = 1 AND (1") + tail);
      for (const row of all) {
        if (!seen.has(row.transaction_id)) continue;
        const list = byTxn.get(row.transaction_id) || [];
        list.push(row);
        byTxn.set(row.transaction_id, list);
      }
      return byTxn;
    }
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const rows = await dbAll(db, sql + chunk.map(() => "?").join(",") + tail, chunk);
      for (const row of rows) {
        const list = byTxn.get(row.transaction_id) || [];
        list.push(row);
        byTxn.set(row.transaction_id, list);
      }
    }
    return byTxn;
  } catch (e) {
    if (/no such table/i.test(String(e && e.message || e))) return new Map();
    throw e;
  }
}

function attachMatchesToTxns(rows, byTxn) {
  for (const row of rows) {
    const list = byTxn.get(row.transaction_id) || [];
    row.receipt_matches = list;
    row.receipt_match = list.find((m) => m.status === "accepted") || list.find((m) => m.status === "suggested") || list[0] || null;
  }
}

// The list shows every receipt up to this many (newest first); "total" says how many exist.
const RECEIPT_LIST_LIMIT = 2000;

// Sets row.no_match = { code, ... } on each receipt with no suggested charge, using the same
// rules as matching (shared/receipt_matching.js explainReceiptNoMatch). Read only.
async function explainUnmatchedReceipts(db, rows) {
  if (!rows.length) return;
  const dates = rows.map((r) => String(r.txn_date || "").slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const txCols = new Set((await dbAll(db, "SELECT name FROM pragma_table_info('transactions')")).map((r) => r.name));
  const firstRow = txCols.size ? await dbFirst(db, "SELECT MIN(date) AS d FROM transactions") : null;
  const firstTxnDate = (firstRow && firstRow.d) || "";
  let transactions = [];
  if (dates.length && txCols.size) {
    const archived = txCols.has("archived") ? " AND COALESCE(archived, 0) = 0" : "";
    transactions = await dbAll(
      db,
      "SELECT transaction_id, date, amount, " + (txCols.has("pending") ? "COALESCE(pending, 0)" : "0") + " AS pending, COALESCE(removed, 0) AS removed "
      + "FROM transactions WHERE date >= ? AND date <= ?" + archived,
      [shiftDay(dates[0], -EXPLAIN_SPAN), shiftDay(dates[dates.length - 1], EXPLAIN_SPAN)]
    );
  }
  const existing = await dbAll(db, "SELECT receipt_id, transaction_id, status FROM receipt_matches");
  const acceptedTx = new Set();
  const claimedTx = new Set();
  const rejectedPairs = new Set();
  for (const m of existing) {
    if (m.status === "accepted") acceptedTx.add(m.transaction_id);
    else if (m.status === "rejected") rejectedPairs.add(m.receipt_id + "::" + m.transaction_id);
    else claimedTx.add(m.transaction_id);
  }
  // Bucket charges by cents so each receipt only looks at charges of its own amount.
  const byCents = new Map();
  for (const t of transactions) {
    const c = Math.round(Math.abs(Number(t.amount)) * 100);
    if (!Number.isFinite(c)) continue;
    const list = byCents.get(c) || [];
    list.push(t);
    byCents.set(c, list);
  }
  for (const row of rows) {
    const c = Math.round(Number(row.amount) * 100);
    const near = Number.isFinite(c) ? [...(byCents.get(c - 1) || []), ...(byCents.get(c) || []), ...(byCents.get(c + 1) || [])] : [];
    row.no_match = explainReceiptNoMatch(row, near, { acceptedTx, claimedTx, rejectedPairs }, firstTxnDate);
  }
}

async function getReceipts(req, url, env) {
  try {
    const cols = await receiptMessageColumns(env.DB);
    const extra = [cols.has("direction") ? "direction" : "", cols.has("counterparty") ? "counterparty" : "", cols.has("dismissed") ? "dismissed" : ""].filter(Boolean);
    // Hidden by default: receipts the owner dismissed, and Gmail's forwarding confirmations
    // (setup mail, never a purchase). ?hidden=1 shows everything.
    // Also hidden: emails that are not receipts (newsletters, ads, notices: parse_status
    // 'not_receipt', see shared/receipt_matching.js classifyReceiptEmail).
    const hiddenSql = "(parse_status IN ('gmail_verify', 'not_receipt')" + (cols.has("dismissed") ? " OR COALESCE(dismissed, 0) = 1" : "") + ")";
    const showHidden = url.searchParams.get("hidden") === "1";
    const rows = await dbAll(
      env.DB,
      "SELECT id, received_at, from_addr, subject, amount, txn_date, merchant, memo, currency, parse_status, created_at"
      + (extra.length ? ", " + extra.join(", ") : "")
      + " FROM receipt_messages" + (showHidden ? "" : " WHERE NOT " + hiddenSql)
      + " ORDER BY datetime(received_at) DESC, id DESC LIMIT " + RECEIPT_LIST_LIMIT
    );
    const hiddenRow = await dbFirst(env.DB, "SELECT COUNT(*) AS n FROM receipt_messages WHERE " + hiddenSql);
    const hiddenCount = Number((hiddenRow && hiddenRow.n) || 0);
    const totalRow = await dbFirst(env.DB, "SELECT COUNT(*) AS n FROM receipt_messages" + (showHidden ? "" : " WHERE NOT " + hiddenSql));
    const total = Number((totalRow && totalRow.n) || 0);
    let matches = [];
    let matchTable = true;
    try {
      const ids = (rows || []).map((r) => r.id);
      // In chunks: D1 allows at most 100 bound values per statement.
      for (let i = 0; i < ids.length; i += 80) {
        const chunk = ids.slice(i, i + 80);
        const part = await dbAll(
          env.DB,
          "SELECT m.id, m.receipt_id, m.transaction_id, m.score, m.status, m.created_at, "
          + "t.date AS txn_posted, t.amount AS txn_amount, t.name AS txn_name, t.merchant_name AS txn_merchant, t.category AS txn_category "
          + "FROM receipt_matches m LEFT JOIN transactions t ON t.transaction_id = m.transaction_id "
          + "WHERE m.receipt_id IN (" + chunk.map(() => "?").join(",") + ")",
          chunk
        );
        matches = matches.concat(part || []);
      }
    } catch (e) {
      if (!/no such table/i.test(String(e && e.message || e))) throw e;
      matchTable = false;
    }
    const byReceipt = new Map();
    for (const m of matches) {
      const list = byReceipt.get(m.receipt_id) || [];
      list.push(m);
      byReceipt.set(m.receipt_id, list);
    }
    for (const row of rows || []) {
      const list = byReceipt.get(row.id) || [];
      row.matches = list;
      if (list.some((m) => m.status === "accepted")) row.match_status = "matched";
      else if (list.some((m) => m.status === "suggested")) row.match_status = "suggested";
      else if (list.some((m) => m.status === "ambiguous")) row.match_status = "ambiguous";
      else row.match_status = (row.parse_status === "gmail_verify" || row.parse_status === "no_amount" || row.parse_status === "not_receipt") ? row.parse_status : "unmatched";
    }
    if (matchTable) await explainUnmatchedReceipts(env.DB, (rows || []).filter((r) => r.match_status === "unmatched" || r.match_status === "no_amount"));
    return jsonRes({ ready: true, receipts: rows || [], total, hidden: hiddenCount, dismiss_ready: cols.has("dismissed") });
  } catch (e) {
    const msg = String(e && e.message || e);
    if (/no such table/i.test(msg)) return jsonRes({ ready: false, receipts: [] });
    throw e;
  }
}

async function postReceiptsReparse(req, env) {
  try {
    const result = await reparseStoredReceipts(env);
    return jsonRes({ ok: true, ...result });
  } catch (e) {
    const msg = String(e && e.message || e);
    if (/no such table/i.test(msg)) return jsonRes({ error: "receipt-migration" }, 503);
    throw e;
  }
}

async function postReceiptsMatch(req, env) {
  try {
    const result = await matchReceipts(env);
    return jsonRes({ ok: true, ...result });
  } catch (e) {
    const msg = String(e && e.message || e);
    if (/no such table/i.test(msg)) return jsonRes({ error: "receipt-migration" }, 503);
    throw e;
  }
}

// Dismiss (or bring back) one receipt. It is hidden, never erased; its open suggestions are
// cleared so it stops appearing on transactions. Needs migration 0013.
async function postReceiptDismiss(req, env) {
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const id = Number(body.value.id);
  if (!Number.isSafeInteger(id) || id <= 0 || typeof body.value.dismissed !== "boolean") return jsonRes({ error: "bad-input" }, 400);
  const cols = await receiptMessageColumns(env.DB);
  if (!cols.size) return jsonRes({ error: "receipts-unready" }, 503);
  if (!cols.has("dismissed")) return jsonRes({ error: "receipt-dismiss-migration" }, 503);
  const dismissed = body.value.dismissed;
  // Bringing back an email that was judged "not a receipt" makes it a receipt for good
  // ("owner_kept": never judged again). An amount it had stays; none becomes no_amount later.
  const res = await dbRun(env.DB, "UPDATE receipt_messages SET dismissed = ?, dismissed_at = ?"
    + (dismissed ? "" : ", parse_status = CASE WHEN parse_status = 'not_receipt' THEN 'owner_kept' ELSE parse_status END")
    + " WHERE id = ?",
    [dismissed ? 1 : 0, dismissed ? isoNow() : null, id]);
  if (!dbChanges(res)) return jsonRes({ error: "not-found" }, 404);
  if (dismissed) {
    try {
      await dbRun(env.DB, "DELETE FROM receipt_matches WHERE receipt_id = ? AND status IN ('suggested', 'ambiguous')", [id]);
    } catch (e) {
      if (!/no such table/i.test(String(e && e.message || e))) throw e;
    }
  }
  // Receipt tables have no data_version trigger; pages showing receipt chips must refresh.
  await bumpDataVersion(env.DB);
  return jsonRes({ ok: true, id, dismissed });
}

async function postReceiptMatchStatus(req, env) {
  const body = await req.json().catch(() => ({}));
  const result = await setMatchStatus(env, { receipt_id: body.receipt_id, transaction_id: body.transaction_id, status: body.status });
  if (!result.ok) return jsonRes({ error: result.error || "bad-input" }, result.error === "no-table" ? 503 : 400);
  return jsonRes(result);
}
