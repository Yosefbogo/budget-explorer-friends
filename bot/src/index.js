import { WorkerEntrypoint } from "cloudflare:workers";
import { receiptBounceReason, handleIncomingEmail } from "./receipts.js";
import { matchReceipts } from "./receipt_match.js";
import { matchTrips, moveTripLinks } from "./trip_match.js";
import { sendDailyDigest } from "./daily_digest.js";

// This worker does not write any Google Sheet. The spreadsheet titled exactly "Budget"
// stays on the old morning routine. Do not add sheet writes here.
// Bank text is untrusted data. It is stored as text and never treated as instructions.
// The model is not called. suggestCategory is a stub for a later phase and is off.

const HOSTS = { sandbox: "https://sandbox.plaid.com", production: "https://production.plaid.com" };
// Plaid's webhook goes to this site's own address (PUBLIC_ORIGIN, set by worker/entry.js).
const WEBHOOK_BASE = "https://budget-bot.example.workers.dev";
const webhookUrl = (env) => ((env && env.PUBLIC_ORIGIN) || WEBHOOK_BASE) + "/plaid";
const BANK_SYNC_CRON = "30 11 * * *";
const PLAID_KEY_TTL = 24 * 60 * 60;
// Days of history asked for when a bank is first linked (Plaid's maximum).
export const HISTORY_DAYS = 730;
// Plaid errors that mean the owner has to sign in to the bank again (update mode).
const LOGIN_ERRORS = new Set([
  "ITEM_LOGIN_REQUIRED",
  "INVALID_CREDENTIALS",
  "INVALID_MFA",
  "ITEM_LOCKED",
  "USER_SETUP_REQUIRED",
  "PASSWORD_RESET_REQUIRED",
  "INSUFFICIENT_CREDENTIALS",
]);
const PLAID_KID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Off by default. A later phase can turn this on. While it is off, sync never calls the model.
export const AI_SUGGESTIONS_ENABLED = false;

const UPSERT_TXN = `INSERT INTO transactions (
  transaction_id, account_id, date, authorized_date, amount, iso_currency,
  name, merchant_name, pending, pending_transaction_id, plaid_category,
  category, category_source, flagged, note, created_at, updated_at, removed
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, 0)
ON CONFLICT(transaction_id) DO UPDATE SET
  date = excluded.date,
  authorized_date = excluded.authorized_date,
  amount = excluded.amount,
  iso_currency = excluded.iso_currency,
  name = excluded.name,
  merchant_name = excluded.merchant_name,
  pending = excluded.pending,
  pending_transaction_id = COALESCE(excluded.pending_transaction_id, transactions.pending_transaction_id),
  plaid_category = excluded.plaid_category,
  updated_at = excluded.updated_at,
  removed = CASE
    WHEN transactions.replaced_by IS NOT NULL THEN transactions.removed
    ELSE 0
  END,
  account_id = CASE
    WHEN transactions.replaced_by IS NOT NULL THEN transactions.account_id
    ELSE excluded.account_id
  END,
  category = CASE
    WHEN transactions.pending = 1 AND transactions.category_source = 'rule' THEN NULL
    WHEN transactions.category_source IS NOT NULL THEN transactions.category
    WHEN excluded.category IS NOT NULL THEN excluded.category
    ELSE transactions.category
  END,
  category_source = CASE
    WHEN transactions.pending = 1 AND transactions.category_source = 'rule' THEN NULL
    WHEN transactions.category_source IS NOT NULL THEN transactions.category_source
    WHEN excluded.category IS NOT NULL THEN excluded.category_source
    ELSE transactions.category_source
  END`;

const COPY_USER_CATEGORY = `UPDATE transactions
SET category = (SELECT p.category FROM transactions AS p WHERE p.transaction_id = transactions.pending_transaction_id),
    category_source = 'user',
    note = COALESCE((SELECT p.note FROM transactions AS p WHERE p.transaction_id = transactions.pending_transaction_id), transactions.note),
    flagged = CASE
      WHEN transactions.flagged = 1 THEN 1
      ELSE COALESCE((SELECT p.flagged FROM transactions AS p WHERE p.transaction_id = transactions.pending_transaction_id), 0)
    END,
    updated_at = ?
WHERE transaction_id = ?
  AND (transactions.category_source IS NULL OR transactions.category_source = 'rule')
  AND EXISTS (
    SELECT 1 FROM transactions AS p
    WHERE p.transaction_id = transactions.pending_transaction_id
      AND p.category_source = 'user'
      AND p.category IS NOT NULL
  )`;

// When a pending charge posts, Plaid gives the posted row a new id. The owner's website
// choices on the pending row (archive, income source, count-in month) move to the posted
// row unless the posted row already has its own. Built from the columns that exist.
function copyOwnerChoicesSql(cols) {
  const from = (c) => "(SELECT p." + c + " FROM transactions AS p WHERE p.transaction_id = transactions.pending_transaction_id)";
  const sets = [];
  if (cols.includes("archived")) {
    const take = "(COALESCE(transactions.archived, 0) = 0 AND COALESCE(" + from("archived") + ", 0) = 1)";
    sets.push("archived = CASE WHEN " + take + " THEN 1 ELSE transactions.archived END");
    if (cols.includes("archived_at")) sets.push("archived_at = CASE WHEN " + take + " THEN " + from("archived_at") + " ELSE transactions.archived_at END");
    if (cols.includes("archive_reason")) sets.push("archive_reason = CASE WHEN " + take + " THEN " + from("archive_reason") + " ELSE transactions.archive_reason END");
  }
  for (const c of ["income_source", "budget_month", "trip_cat", "trip_days", "trip_title"]) {
    if (cols.includes(c)) sets.push(c + " = COALESCE(NULLIF(transactions." + c + ", ''), " + from(c) + ")");
  }
  if (!sets.length) return null;
  return "UPDATE transactions SET " + sets.join(", ") + " WHERE transaction_id = ? AND pending_transaction_id IS NOT NULL";
}

// Workers provides crypto.subtle.timingSafeEqual. The node test runner does not, so install
// the same fixed-length compare there. Both sides are hashed before this is called.
if (typeof crypto.subtle.timingSafeEqual !== "function") {
  crypto.subtle.timingSafeEqual = (a, b) => {
    const left = new Uint8Array(a);
    const right = new Uint8Array(b);
    if (left.byteLength !== right.byteLength) throw new TypeError("timingSafeEqual length mismatch");
    let diff = 0;
    for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
    return diff === 0;
  };
}

function publicError(err) {
  let msg = err && err.message ? String(err.message) : "Something went wrong.";
  if (/no such table/i.test(msg)) msg = "The database tables are not set up yet.";
  msg = msg.replace(/access[_-]?tokens?\s*[:=]\s*\S+/gi, "access_token=[redacted]");
  msg = msg.replace(/public[_-]?tokens?\s*[:=]\s*\S+/gi, "public_token=[redacted]");
  return msg.slice(0, 300);
}

function redact(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets || []) {
    if (typeof secret === "string" && secret.length >= 6) out = out.split(secret).join("[redacted]");
  }
  return publicError(new Error(out));
}

function cleanLabel(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

function txnAmount(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function plaidCategory(t) {
  const pfc = t && t.personal_finance_category;
  if (pfc && (pfc.primary || pfc.detailed)) return [pfc.primary, pfc.detailed].filter(Boolean).join(":").slice(0, 200);
  if (Array.isArray(t && t.category) && t.category.length) return t.category.map((c) => String(c)).join(" / ").slice(0, 200);
  return null;
}

function nullableText(value, max) {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f]/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function notFound() {
  return new Response("not found", { status: 404 });
}

async function timingSafeEqual(provided, expected) {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(provided ?? ""))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(expected ?? ""))),
  ]);
  if (typeof crypto.subtle.timingSafeEqual === "function") return crypto.subtle.timingSafeEqual(left, right);
  const aa = new Uint8Array(left);
  const bb = new Uint8Array(right);
  let diff = 0;
  for (let i = 0; i < aa.length; i++) diff |= aa[i] ^ bb[i];
  return diff === 0;
}

function b64urlToBytes(s) {
  if (typeof s !== "string" || !s || s.length > 20000) return null;
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function decodeJsonPart(s) {
  const bytes = b64urlToBytes(s);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

async function sha256Hex(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// PLAID_ENV=sandbox tries everything with Plaid's test banks (user_good / pass_good).
// It may arrive as a secret typed into a form, so spaces and capitals are ignored.
function plaidSandbox(env) {
  return String(env.PLAID_ENV || "").trim().toLowerCase() === "sandbox";
}

async function plaid(env, mode, path, body) {
  const sandbox = plaidSandbox(env);
  const host = sandbox ? HOSTS.sandbox : HOSTS[mode];
  const res = await fetch(host + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.PLAID_CLIENT_ID,
      secret: mode === "production" && !sandbox ? env.PLAID_SECRET_PROD : env.PLAID_SECRET,
      ...body,
    }),
  });
  return res.json();
}

function plaidFailure(prefix, body, secrets) {
  const code = body && body.error_code ? String(body.error_code) : "";
  const detail = body && body.error_message ? String(body.error_message) : "";
  const msg = [prefix, code, detail].filter(Boolean).join(" ").trim();
  return new Error(redact(msg || prefix, secrets));
}

async function putSafe(env, key, value) {
  for (let i = 0; i < 3; i++) {
    try {
      await env.KV.put(key, value);
      return;
    } catch (e) {
      if (i === 2) throw e;
    }
  }
}

const getJSON = async (env, key, fallback) => JSON.parse((await env.KV.get(key)) || fallback);

async function plaidWebhookKey(env, kid) {
  const cacheKey = "plaid_wk:" + kid;
  const cached = await env.KV.get(cacheKey);
  if (cached) {
    try {
      const key = JSON.parse(cached);
      if (key && key.kty === "EC" && key.crv === "P-256" && key.x && key.y && !key.d && !key.expired_at) return key;
    } catch {
      /* fetch a fresh key */
    }
  }
  if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET_PROD) return null;
  const r = await plaid(env, "production", "/webhook_verification_key/get", { key_id: kid });
  const key = r && r.key;
  if (!key || key.kty !== "EC" || key.crv !== "P-256" || key.d || key.expired_at) return null;
  if ((key.alg && key.alg !== "ES256") || typeof key.x !== "string" || typeof key.y !== "string") return null;
  if (key.kid && key.kid !== kid) return null;
  const pub = { kty: "EC", crv: "P-256", x: key.x, y: key.y, alg: "ES256", kid };
  await env.KV.put(cacheKey, JSON.stringify(pub), { expirationTtl: PLAID_KEY_TTL });
  return pub;
}

async function verifyEs256(jwk, signingInput, sig) {
  try {
    if (!sig || sig.length !== 64) return false;
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, alg: "ES256" },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, signingInput);
  } catch {
    return false;
  }
}

// Plaid-Verification JWT: ES256, iat within 5 minutes, body hash matches request_body_sha256.
// Returns the parsed webhook body when valid, otherwise null. Never returns the key or the token.
async function verifyPlaidWebhook(env, header, raw) {
  if (!header || typeof header !== "string") return null;
  const parts = header.trim().split(".");
  if (parts.length !== 3) return null;
  const jwtHeader = decodeJsonPart(parts[0]);
  if (!jwtHeader || jwtHeader.alg !== "ES256" || !PLAID_KID.test(String(jwtHeader.kid || ""))) return null;
  const jwk = await plaidWebhookKey(env, jwtHeader.kid);
  if (!jwk) return null;
  const sig = b64urlToBytes(parts[2]);
  const signingInput = new TextEncoder().encode(parts[0] + "." + parts[1]);
  if (!(await verifyEs256(jwk, signingInput, sig))) return null;
  const payload = decodeJsonPart(parts[1]);
  if (!payload || typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) return null;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - payload.iat) > 300) return null;
  const claimed = String(payload.request_body_sha256 || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(claimed)) return null;
  if (!(await timingSafeEqual(await sha256Hex(raw), claimed))) return null;
  try {
    return JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return {};
  }
}

async function runBatch(env, statements) {
  for (let i = 0; i < statements.length; i += 40) await env.DB.batch(statements.slice(i, i + 40));
}

function changesOf(result) {
  if (result && result.meta && typeof result.meta.changes === "number") return result.meta.changes;
  if (result && typeof result.changes === "number") return result.changes;
  return null;
}

// Copies bank logins that are in KV but not yet in D1. Does not delete KV and does not
// rewind a cursor D1 already has. The D1 cursor starts empty so the first sync backfills history.
async function migrateItemsFromKV(env) {
  if (!env.DB || !env.KV) return { migrated: 0 };
  const kvItems = await getJSON(env, "items", "{}");
  const existing = await env.DB.prepare("SELECT item_id FROM items").all();
  const have = new Set((existing.results || []).map((row) => row.item_id));
  let migrated = 0;
  const now = new Date().toISOString();
  for (const [itemId, item] of Object.entries(kvItems)) {
    if (!item || typeof item !== "object" || typeof item.access_token !== "string" || !item.access_token) continue;
    if (!itemId || have.has(itemId)) continue;
    await env.DB.prepare(
      `INSERT INTO items (item_id, institution, access_token, cursor, status, created_at)
       VALUES (?, ?, ?, '', 'active', ?)
       ON CONFLICT(item_id) DO NOTHING`
    ).bind(itemId, cleanLabel(item.name) || "Bank", item.access_token, now).run();
    have.add(itemId);
    migrated++;
  }
  if (migrated) console.log(JSON.stringify({ message: "migrated_items", count: migrated }));
  return { migrated };
}

// Saves a new access token in KV first, then D1, before any other use of it.
async function rememberNewItem(env, item) {
  const items = await getJSON(env, "items", "{}");
  const prev = items[item.item_id] && typeof items[item.item_id] === "object" ? items[item.item_id] : {};
  const institution = cleanLabel(item.institution) || cleanLabel(prev.name) || "Bank";
  items[item.item_id] = {
    access_token: item.access_token,
    cursor: typeof prev.cursor === "string" ? prev.cursor : "",
    name: institution,
  };
  await putSafe(env, "items", JSON.stringify(items));
  if (!env.DB) return { institution, dbWarning: "The database is not connected yet. The bank login is saved." };
  try {
    const institutionId = cleanLabel(item.institution_id) || null;
    try {
      await env.DB.prepare(
        `INSERT INTO items (item_id, institution, institution_id, access_token, cursor, status, created_at)
         VALUES (?, ?, ?, ?, '', 'active', ?)
         ON CONFLICT(item_id) DO UPDATE SET
           access_token = excluded.access_token,
           institution = excluded.institution,
           institution_id = COALESCE(excluded.institution_id, items.institution_id),
           status = 'active',
           cursor = ''`
      ).bind(item.item_id, institution, institutionId, item.access_token, new Date().toISOString()).run();
    } catch (e) {
      if (!/no such column/i.test(String(e && e.message))) throw e;
      await env.DB.prepare(
        `INSERT INTO items (item_id, institution, access_token, cursor, status, created_at)
         VALUES (?, ?, ?, '', 'active', ?)
         ON CONFLICT(item_id) DO UPDATE SET
           access_token = excluded.access_token,
           institution = excluded.institution,
           status = 'active',
           cursor = ''`
      ).bind(item.item_id, institution, item.access_token, new Date().toISOString()).run();
    }
    return { institution, dbWarning: "" };
  } catch (e) {
    return { institution, dbWarning: "The bank login is saved. The database copy failed: " + publicError(e) };
  }
}

function ruleText(rule, txn) {
  const pattern = String(rule.pattern || "").toLowerCase().trim();
  if (!pattern || !rule.category) return false;
  const kind = String(rule.match_type || "contains").toLowerCase();
  const field = String(rule.field || "").toLowerCase().trim();
  const fields = field === "merchant_name" || field === "name" || field === "plaid_category"
    ? [field]
    : ["merchant_name", "name"];
  for (const name of fields) {
    const raw = name === "plaid_category" ? txn.plaid_category || plaidCategory(txn) : txn[name];
    const value = String(raw || "").toLowerCase().trim();
    if (!value) continue;
    if (kind === "exact" || kind === "equals" || kind === "equal") {
      if (value === pattern) return true;
    } else if (kind === "prefix") {
      if (value.startsWith(pattern)) return true;
    } else if (value.includes(pattern)) return true;
  }
  return false;
}

function ruleAmount(rule, amount) {
  const min = txnAmount(rule.amount_min);
  const max = txnAmount(rule.amount_max);
  if (min == null && max == null) return true;
  const value = txnAmount(amount);
  if (value == null) return false;
  if (min != null && value < min) return false;
  if (max != null && value > max) return false;
  return true;
}

function ruleAccount(rule, mask) {
  const wanted = cleanLabel(rule.account_mask == null ? "" : String(rule.account_mask)).toUpperCase();
  if (!wanted) return true;
  return cleanLabel(mask == null ? "" : String(mask)).toUpperCase() === wanted;
}

function matchRule(rules, txn) {
  for (const rule of rules) {
    if (!ruleText(rule, txn)) continue;
    if (!ruleAmount(rule, txn.amount)) continue;
    if (!ruleAccount(rule, txn.account_mask)) continue;
    return rule;
  }
  return null;
}

async function loadRules(env) {
  // rules.income_source arrives with budget-explorer migration 0010. Without it, rules
  // load exactly as before.
  try {
    const rows = await env.DB.prepare(
      `SELECT id, field, match_type, pattern, category, priority, amount_min, amount_max, account_mask, income_source
       FROM rules ORDER BY priority DESC, id ASC`
    ).all();
    return rows.results || [];
  } catch (e) {
    if (!/no such column/i.test(String(e && e.message))) throw e;
  }
  try {
    const rows = await env.DB.prepare(
      `SELECT id, field, match_type, pattern, category, priority, amount_min, amount_max, account_mask
       FROM rules ORDER BY priority DESC, id ASC`
    ).all();
    return rows.results || [];
  } catch (e) {
    if (!/no such column/i.test(String(e && e.message))) throw e;
    const rows = await env.DB.prepare(
      "SELECT id, field, match_type, pattern, category FROM rules ORDER BY id"
    ).all();
    return rows.results || [];
  }
}

// Later phase. Returns null while AI_SUGGESTIONS_ENABLED is false, and never returns an amount.
export async function suggestCategory(env, txn) {
  if (!AI_SUGGESTIONS_ENABLED) return null;
  void env;
  void txn;
  return null;
}

async function activeArchiveFilter(env) {
  const column = await env.DB.prepare("SELECT name FROM pragma_table_info('transactions') WHERE name = 'archived'").first();
  return column ? " AND COALESCE(archived, 0) = 0" : "";
}

async function labelUncategorized(env, ids, archiveFilter) {
  const unique = [...new Set(ids.map((id) => String(id).slice(0, 128)).filter(Boolean))];
  if (!unique.length) return { checked: 0, labeled: 0 };
  archiveFilter ??= await activeArchiveFilter(env);
  const rules = await loadRules(env);
  const candidates = [];
  for (let i = 0; i < unique.length; i += 80) {
    const chunk = unique.slice(i, i + 80);
    const found = await env.DB.prepare(
      `SELECT t.transaction_id, t.merchant_name, t.name, t.amount, t.plaid_category, t.flagged, t.pending,
              a.mask AS account_mask
       FROM transactions t
       LEFT JOIN accounts a ON a.account_id = t.account_id
       WHERE t.transaction_id IN (${chunk.map(() => "?").join(",")})
         AND t.category IS NULL
         AND t.category_source IS NULL
         AND t.removed = 0${archiveFilter}`
    ).bind(...chunk).all();
    candidates.push(...(found.results || []));
  }
  const now = new Date().toISOString();
  const statements = [];
  let labeled = 0;
  for (const txn of candidates) {
    const rule = matchRule(rules, txn);
    if (rule) {
      const category = cleanLabel(rule.category);
      if (!category) continue;
      labeled++;
      // An Income rule can also say where the money came from (an employer, Interest...).
      // The rule only has that column once transactions has it too (same migration).
      const source = category === "Income" ? cleanLabel(rule.income_source == null ? "" : String(rule.income_source)) : "";
      statements.push(
        source
          ? env.DB.prepare(
              `UPDATE transactions
               SET category = ?, income_source = ?, category_source = 'rule', flagged = 0, updated_at = ?
               WHERE transaction_id = ? AND category IS NULL AND category_source IS NULL${archiveFilter}`
            ).bind(category, source, now, txn.transaction_id)
          : env.DB.prepare(
              `UPDATE transactions
               SET category = ?, category_source = 'rule', flagged = 0, updated_at = ?
               WHERE transaction_id = ? AND category IS NULL AND category_source IS NULL${archiveFilter}`
            ).bind(category, now, txn.transaction_id)
      );
      continue;
    }
    if (txn.pending) continue;
    const suggestion = await suggestCategory(env, txn);
    const suggested = suggestion && cleanLabel(suggestion.category);
    if (suggested) {
      statements.push(
        env.DB.prepare(
          `UPDATE transactions
           SET category = ?, category_source = 'ai', flagged = 1, note = ?, updated_at = ?
           WHERE transaction_id = ? AND category IS NULL AND category_source IS NULL${archiveFilter}`
        ).bind(suggested, "AI suggestion", now, txn.transaction_id)
      );
      continue;
    }
    // Already flagged: rewriting flagged and updated_at would be a write that changes
    // nothing, and it would bump data_version. Skip it. The WHERE clause is the same
    // guard for a row that gets flagged between this read and the update.
    if (txn.flagged) continue;
    statements.push(
      env.DB.prepare(
        `UPDATE transactions SET flagged = 1, updated_at = ?
         WHERE transaction_id = ? AND category IS NULL AND category_source IS NULL
           AND pending = 0 AND removed = 0 AND flagged = 0${archiveFilter}`
      ).bind(now, txn.transaction_id)
    );
  }
  if (statements.length) await runBatch(env, statements);
  return { checked: candidates.length, labeled };
}

// Runs saved rules over pending and posted transactions that still have no category, for example right after a rule is added. Never touches a category already set.
async function applyRulesToUncategorized(env) {
  if (!env.DB) throw new Error("The database is not connected yet.");
  const archiveFilter = await activeArchiveFilter(env);
  const rows = await env.DB.prepare(
    `SELECT transaction_id FROM transactions
     WHERE category IS NULL AND category_source IS NULL AND removed = 0${archiveFilter}`
  ).all();
  const ids = (rows.results || []).map((row) => row.transaction_id);
  return labelUncategorized(env, ids, archiveFilter);
}

// --- Account identity -------------------------------------------------------
// Plaid can issue a new account_id for the same card after a Reconnect, especially
// when the card was unchecked and later checked again. These helpers match the new
// id to the old account and move categories and notes across. They never delete a
// transaction row.

const SYNC_LOCK_MS = 180 * 1000;
// One-off repair for two cards that a bank reconnect duplicated. Cleanup pairs by mask
// and by which copy is the old card: a card the bank is not returning is old;
// otherwise the one with the older last_seen_at, then the older balance update,
// then the older latest charge. A tie is left alone. Row count is not used.
// It does not hard-code account ids. The masks are examples; it only runs when called.
const CLEANUP_MASKS = new Set(["4242", "4343"]);

function clipId(value) {
  if (value == null) return "";
  return String(value).slice(0, 128);
}

function normalizeKeyPart(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function accountFingerprint(account) {
  const name = normalizeKeyPart(account.name) || normalizeKeyPart(account.official_name);
  const type = normalizeKeyPart(account.type);
  const subtype = normalizeKeyPart(account.subtype);
  const mask = normalizeKeyPart(account.mask);
  if (!mask || !name || !type) return "";
  return [type, subtype, mask, name].join("|");
}

function txnNameKey(txn) {
  return normalizeKeyPart(txn && txn.name) || normalizeKeyPart(txn && txn.merchant_name);
}

function amountCents(value) {
  const n = txnAmount(value);
  if (n == null) return null;
  return Math.round(n * 100);
}

function daysApart(left, right) {
  if (!left || !right) return Infinity;
  const a = Date.parse(String(left).slice(0, 10) + "T00:00:00Z");
  const b = Date.parse(String(right).slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Infinity;
  return Math.abs(a - b) / 86400000;
}

function mergeNote(current, previous) {
  const nowNote = current == null ? "" : String(current).trim();
  const oldNote = previous == null ? "" : String(previous).trim();
  if (!oldNote) return nowNote || null;
  if (!nowNote) return oldNote.slice(0, 1000);
  if (nowNote === oldNote || nowNote.includes(oldNote)) return nowNote.slice(0, 1000);
  return (oldNote + "\n" + nowNote).slice(0, 1000);
}

function readAccountId(value) {
  const id = typeof value === "string" ? value.trim() : "";
  if (!id || id.length > 128 || /[\s\u0000-\u001f]/.test(id)) throw new Error("That account id is not valid.");
  return id;
}

function summarizeAccount(row) {
  return {
    account_id: row.account_id,
    name: row.name || "",
    official_name: row.official_name || "",
    mask: row.mask || "",
    type: row.type || "",
    subtype: row.subtype || "",
    status: row.status || "active",
    persistent_account_id: row.persistent_account_id || null,
    merged_into: row.merged_into || null,
  };
}

function accountWritable(account, institution) {
  return {
    account_id: clipId(account.account_id),
    name: nullableText(account.name, 120),
    official_name: nullableText(account.official_name, 160),
    type: nullableText(account.type, 40),
    subtype: nullableText(account.subtype, 40),
    mask: nullableText(account.mask, 8),
    persistent_account_id: nullableText(account.persistent_account_id, 128),
    institution: institution || null,
  };
}

function canBePredecessor(row, returnedIds) {
  const status = row.status || "active";
  if (status === "deleted" || status === "merged") return false;
  // A card this response includes is still live. Never treat it as the old copy.
  if (returnedIds && returnedIds.has(row.account_id)) return false;
  return true;
}

// Lower means "older copy". A card the bank is not sending outranks one it is.
function statusAge(row, returnedIds) {
  const status = row.status || "active";
  if (returnedIds && returnedIds.has(row.account_id)) return 2;
  if (status === "missing") return 0;
  if (returnedIds) return 1;
  if (status === "active" || status === "hidden") return 2;
  return 1;
}

function timeText(value) {
  return value == null ? "" : String(value).trim();
}

// Negative when `left` is earlier. A blank last_seen is earlier than a real one
// (that card was never refreshed). A blank balance or charge date does not decide,
// because a missing value there is not proof the card is older.
function compareRecency(left, right, blankIsOlder) {
  const a = timeText(left);
  const b = timeText(right);
  if (a && b) {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }
  if (!blankIsOlder || (!a && !b)) return 0;
  if (!a) return -1;
  return 1;
}

// `a` / `b` are { row, returnedIds, last_seen_at, latest_balance_at, latest_txn_date }.
// Returns the older copy, or null when the two look the same age.
function pickOlder(a, b) {
  const ageA = statusAge(a.row, a.returnedIds);
  const ageB = statusAge(b.row, b.returnedIds);
  if (ageA !== ageB) return { older: ageA < ageB ? "a" : "b", by: "status" };
  const seen = compareRecency(a.last_seen_at, b.last_seen_at, true);
  if (seen) return { older: seen < 0 ? "a" : "b", by: "last_seen" };
  const balance = compareRecency(a.latest_balance_at, b.latest_balance_at, false);
  if (balance) return { older: balance < 0 ? "a" : "b", by: "balance" };
  const txn = compareRecency(a.latest_txn_date, b.latest_txn_date, false);
  if (txn) return { older: txn < 0 ? "a" : "b", by: "transaction" };
  return null;
}

function oldestOf(list) {
  if (!list.length) return null;
  if (list.length === 1) return { winner: list[0], by: "only" };
  let winner = list[0];
  let by = null;
  for (let i = 1; i < list.length; i++) {
    const decision = pickOlder(winner, list[i]);
    if (!decision) return null;
    if (decision.older === "b") winner = list[i];
    by = decision.by;
  }
  for (const other of list) {
    if (other === winner) continue;
    const decision = pickOlder(winner, other);
    if (!decision || decision.older !== "a") return null;
    by = decision.by;
  }
  return { winner, by };
}

function identityScore(row, incoming, itemId) {
  const persistent = incoming.persistent_account_id || "";
  const rowPersistent = row.persistent_account_id || "";
  if (persistent && rowPersistent && persistent !== rowPersistent) return 0;
  const persistentMatch = !!(persistent && rowPersistent && persistent === rowPersistent);
  const finger = accountFingerprint(incoming);
  const sameFinger = !!(finger && accountFingerprint(row) === finger);
  if (!persistentMatch && !sameFinger) return 0;
  let score = persistentMatch ? 300 : 100;
  if (row.item_id === itemId) score += 50;
  return score;
}

async function loadFreshness(env, accountIds) {
  const out = new Map();
  const ids = [...new Set((accountIds || []).filter(Boolean))];
  for (const id of ids) out.set(id, { latest_balance_at: null, latest_txn_date: null });
  if (!ids.length) return out;
  const marks = ids.map(() => "?").join(",");
  try {
    const balances = await env.DB.prepare(
      `SELECT account_id, MAX(fetched_at) AS latest FROM (
         SELECT account_id, fetched_at FROM account_balances WHERE account_id IN (${marks})
         UNION ALL
         SELECT account_id, fetched_at FROM account_balance_history WHERE account_id IN (${marks})
       ) AS balance_updates
       GROUP BY account_id`
    ).bind(...ids, ...ids).all();
    for (const row of balances.results || []) {
      const slot = out.get(row.account_id);
      if (slot) slot.latest_balance_at = row.latest || null;
    }
  } catch (e) {
    if (!/no such table/i.test(String(e && e.message))) throw e;
    try {
      const balances = await env.DB.prepare(
        `SELECT account_id, fetched_at AS latest FROM account_balances WHERE account_id IN (${marks})`
      ).bind(...ids).all();
      for (const row of balances.results || []) {
        const slot = out.get(row.account_id);
        if (slot) slot.latest_balance_at = row.latest || null;
      }
    } catch (err) {
      if (!/no such table/i.test(String(err && err.message))) throw err;
    }
  }
  try {
    const txns = await env.DB.prepare(
      `SELECT account_id, MAX(date) AS latest FROM transactions
       WHERE removed = 0 AND account_id IN (${marks})
       GROUP BY account_id`
    ).bind(...ids).all();
    for (const row of txns.results || []) {
      const slot = out.get(row.account_id);
      if (slot) slot.latest_txn_date = row.latest || null;
    }
  } catch (e) {
    if (!/no such table/i.test(String(e && e.message))) throw e;
  }
  return out;
}

function decorateAge(row, freshness, returnedIds) {
  const fresh = freshness.get(row.account_id) || {};
  return {
    row,
    returnedIds,
    last_seen_at: row.last_seen_at || null,
    latest_balance_at: fresh.latest_balance_at || null,
    latest_txn_date: fresh.latest_txn_date || null,
  };
}

// Same-card matches only. A card Plaid included in this response is not a predecessor.
// When several cards match, the older one wins. If they look the same age, none is chosen.
async function findPredecessor(env, incoming, pool, returnedIds, used, itemId, ambiguous) {
  const ranked = [];
  for (const row of pool) {
    if (!row || used.has(row.account_id) || row.account_id === incoming.account_id) continue;
    if (!canBePredecessor(row, returnedIds)) continue;
    const score = identityScore(row, incoming, itemId);
    if (!score) continue;
    ranked.push({ row, score });
  }
  if (!ranked.length) return null;
  const best = Math.max(...ranked.map((entry) => entry.score));
  const top = ranked.filter((entry) => entry.score === best).map((entry) => entry.row);
  if (top.length === 1) {
    if (returnedIds.has(top[0].account_id)) return null;
    return top[0];
  }
  const freshness = await loadFreshness(env, top.map((row) => row.account_id));
  const picked = oldestOf(top.map((row) => decorateAge(row, freshness, returnedIds)));
  if (!picked || returnedIds.has(picked.winner.row.account_id)) {
    ambiguous.push({
      successor_account_id: incoming.account_id,
      account_ids: top.map((row) => row.account_id).sort(),
      reason: "More than one older card matches, and they look the same age, so nothing was combined.",
    });
    return null;
  }
  const successor = { row: { account_id: incoming.account_id, status: "active" }, returnedIds, last_seen_at: new Date().toISOString(), latest_balance_at: null, latest_txn_date: null };
  const direction = pickOlder(picked.winner, successor);
  if (!direction || direction.older !== "a" || statusAge(picked.winner.row, returnedIds) > statusAge(successor.row, returnedIds)) {
    ambiguous.push({
      successor_account_id: incoming.account_id,
      account_ids: [picked.winner.row.account_id, incoming.account_id].sort(),
      reason: "Refused to combine a card the bank is still sending into one it is not.",
    });
    return null;
  }
  return picked.winner.row;
}

async function loadTombstones(env, itemId, institutionId) {
  try {
    const rows = await env.DB.prepare(
      `SELECT account_id, persistent_account_id, institution_id, item_id, type, subtype, mask, name_norm
       FROM account_tombstones
       WHERE item_id = ? OR (? <> '' AND institution_id = ?)`
    ).bind(itemId, institutionId || "", institutionId || "").all();
    return rows.results || [];
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return [];
    throw e;
  }
}

function tombstoneBlocks(stones, itemId, institutionId, fields) {
  const nameNorm = normalizeKeyPart(fields.name) || normalizeKeyPart(fields.official_name);
  const typeNorm = normalizeKeyPart(fields.type);
  for (const stone of stones) {
    if (stone.account_id && stone.account_id === fields.account_id) return true;
    if (fields.persistent_account_id && stone.persistent_account_id && stone.persistent_account_id === fields.persistent_account_id) return true;
    const samePlace = stone.item_id === itemId || (!!institutionId && stone.institution_id === institutionId);
    if (!samePlace || !nameNorm || !fields.mask || !stone.mask || !stone.name_norm) continue;
    if (stone.mask === fields.mask && stone.name_norm === nameNorm && normalizeKeyPart(stone.type) === typeNorm) return true;
  }
  return false;
}

// Predecessors for a new account id: any account on the same login, and from another login at
// the same bank only an account that login has stopped returning ("missing"). Two people's
// logins can both show a joint card; a live card on someone else's login is never taken over.
async function loadCandidateAccounts(env, itemId, institutionId) {
  const own = await env.DB.prepare("SELECT * FROM accounts WHERE item_id = ?").bind(itemId).all();
  let others = [];
  if (institutionId) {
    const rows = await env.DB.prepare(
      `SELECT a.* FROM accounts a
       JOIN items i ON i.item_id = a.item_id
       WHERE i.institution_id = ? AND a.item_id <> ?
         AND (i.status IS NULL OR i.status <> 'removed')
         AND a.status = 'missing'`
    ).bind(institutionId, itemId).all();
    others = rows.results || [];
  }
  return { own: own.results || [], others };
}

async function forgetMergedBalances(env, accountId) {
  try {
    await env.DB.prepare("DELETE FROM account_balances WHERE account_id = ?").bind(accountId).run();
  } catch (e) {
    if (!/no such table/i.test(String(e && e.message))) throw e;
  }
  try {
    await env.DB.prepare("DELETE FROM account_balance_history WHERE account_id = ?").bind(accountId).run();
  } catch (e) {
    if (!/no such table/i.test(String(e && e.message))) throw e;
  }
}

// Inserts or updates every account Plaid just returned. An unknown account_id is
// linked to a predecessor on this login, or failing that the same institution:
// first by persistent_account_id, otherwise by type + subtype + mask + name.
// `complete` is true only for /accounts/get, which is the full list. A transactions
// sync page is not a full list, so it must not mark the other accounts missing.
async function reconcileAccounts(env, item, plaidAccounts, { complete = false } = {}) {
  const added = [];
  const missing = [];
  const merged = [];
  const ambiguous = [];
  const skippedAccountIds = new Set();
  if (!env.DB || !item || !item.item_id) return { added, missing, merged, ambiguous, skippedAccountIds };
  await ensureSchema0004(env);
  const itemId = clipId(item.item_id);
  const institution = cleanLabel(item.institution) || null;
  const institutionId = item.institution_id || null;
  const returned = [];
  const returnedIds = new Set();
  for (const account of plaidAccounts || []) {
    if (!account || !account.account_id) continue;
    const fields = accountWritable(account, institution);
    if (!fields.account_id || returnedIds.has(fields.account_id)) continue;
    returnedIds.add(fields.account_id);
    returned.push(fields);
  }
  const stones = await loadTombstones(env, itemId, institutionId);
  for (const stone of stones) if (stone.account_id) skippedAccountIds.add(stone.account_id);
  const { own, others } = await loadCandidateAccounts(env, itemId, institutionId);
  for (const row of own) if ((row.status || "") === "deleted") skippedAccountIds.add(row.account_id);
  const byId = new Map();
  for (const row of own) byId.set(row.account_id, row);
  for (const row of others) if (!byId.has(row.account_id)) byId.set(row.account_id, row);
  const pool = [...byId.values()];
  const used = new Set();
  const now = new Date().toISOString();

  for (const fields of returned) {
    const known = byId.get(fields.account_id);
    if (known && (known.status || "active") === "deleted") {
      skippedAccountIds.add(fields.account_id);
      continue;
    }
    if (!known && tombstoneBlocks(stones, itemId, institutionId, fields)) {
      skippedAccountIds.add(fields.account_id);
      continue;
    }
    if (known) {
      await env.DB.prepare(
        `UPDATE accounts SET
           item_id = ?,
           name = ?,
           official_name = ?,
           type = ?,
           subtype = ?,
           mask = ?,
           institution = COALESCE(?, institution),
           persistent_account_id = COALESCE(?, persistent_account_id),
           last_seen_at = ?,
           first_seen_at = COALESCE(first_seen_at, ?),
           status = CASE
             WHEN status IN ('hidden', 'deleted', 'merged') THEN status
             ELSE 'active'
           END
         WHERE account_id = ?`
      ).bind(
        itemId,
        fields.name,
        fields.official_name,
        fields.type,
        fields.subtype,
        fields.mask,
        fields.institution,
        fields.persistent_account_id,
        now,
        now,
        fields.account_id
      ).run();
      continue;
    }
    const predecessor = await findPredecessor(env, fields, pool, returnedIds, used, itemId, ambiguous);
    await env.DB.prepare(
      `INSERT INTO accounts (
         account_id, item_id, name, official_name, type, subtype, mask, institution,
         persistent_account_id, status, merged_into, first_seen_at, last_seen_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`
    ).bind(
      fields.account_id,
      itemId,
      fields.name,
      fields.official_name,
      fields.type,
      fields.subtype,
      fields.mask,
      fields.institution,
      fields.persistent_account_id,
      now,
      now
    ).run();
    const created = { ...fields, item_id: itemId, status: "active", first_seen_at: now, last_seen_at: now };
    byId.set(fields.account_id, created);
    added.push(summarizeAccount(created));
    if (!predecessor) continue;
    if (returnedIds.has(predecessor.account_id) && !returnedIds.has(fields.account_id)) {
      ambiguous.push({
        successor_account_id: fields.account_id,
        account_ids: [predecessor.account_id, fields.account_id].sort(),
        reason: "Refused to combine a card the bank is still sending into one it is not.",
      });
      continue;
    }
    used.add(predecessor.account_id);
    await env.DB.prepare(
      `UPDATE accounts SET status = 'merged', merged_into = ?, last_seen_at = ?
       WHERE account_id = ? AND IFNULL(status, 'active') <> 'deleted'`
    ).bind(fields.account_id, now, predecessor.account_id).run();
    predecessor.status = "merged";
    predecessor.merged_into = fields.account_id;
    await forgetMergedBalances(env, predecessor.account_id);
    merged.push(summarizeAccount({ ...predecessor, status: "merged", merged_into: fields.account_id }));
  }

  if (complete) {
    for (const row of own) {
      if (returnedIds.has(row.account_id) || used.has(row.account_id)) continue;
      const status = row.status || "active";
      if (status === "merged" || status === "deleted") continue;
      if (status !== "missing") {
        await env.DB.prepare(
          "UPDATE accounts SET status = 'missing' WHERE account_id = ? AND IFNULL(status, 'active') NOT IN ('merged', 'deleted')"
        ).bind(row.account_id).run();
      }
      missing.push(summarizeAccount({ ...row, status: "missing" }));
    }
  }
  if (added.length || missing.length || merged.length) {
    console.log(JSON.stringify({
      message: "accounts_reconciled",
      item_id: itemId,
      added: added.length,
      missing: missing.length,
      merged: merged.length,
      ambiguous: ambiguous.length,
      skipped: skippedAccountIds.size,
    }));
  }
  if (ambiguous.length) {
    console.error(JSON.stringify({
      message: "account_link_refused",
      item_id: itemId,
      ambiguous,
    }));
  }
  return { added, missing, merged, ambiguous, skippedAccountIds };
}

// One posted charge on the new account matches at most one posted charge on the old
// account: same amount, date within 2 days, same normalized name.
function pairTransactions(oldRows, newRows) {
  const candidates = [];
  for (const incoming of newRows || []) {
    if (!incoming || incoming.pending) continue;
    const incomingCents = amountCents(incoming.amount);
    const incomingName = txnNameKey(incoming);
    const incomingDate = incoming.date || incoming.authorized_date;
    if (incomingCents == null || !incomingName || !incomingDate || !incoming.transaction_id) continue;
    for (const old of oldRows || []) {
      if (!old || old.pending || old.removed) continue;
      if (amountCents(old.amount) !== incomingCents) continue;
      const oldName = txnNameKey(old);
      if (!oldName || oldName !== incomingName) continue;
      const gap = daysApart(old.date || old.authorized_date, incomingDate);
      if (gap > 2) continue;
      candidates.push({ old, incoming, gap });
    }
  }
  candidates.sort((a, b) => a.gap - b.gap
    || String(a.old.transaction_id).localeCompare(String(b.old.transaction_id))
    || String(a.incoming.transaction_id).localeCompare(String(b.incoming.transaction_id)));
  const usedOld = new Set();
  const usedNew = new Set();
  const pairs = [];
  for (const candidate of candidates) {
    const oldId = String(candidate.old.transaction_id);
    const newId = String(candidate.incoming.transaction_id);
    if (usedOld.has(oldId) || usedNew.has(newId)) continue;
    usedOld.add(oldId);
    usedNew.add(newId);
    pairs.push(candidate);
  }
  return pairs;
}

// Columns the website adds (migrations 0008-0010 and its runtime budget_month) that hold
// the owner's own choices. They are carried to a replacement row when they exist.
// trip_cat / trip_days / trip_title: the Trip page's subcategory, days spread and typed title.
const OWNER_TXN_COLUMNS = ["archived", "archived_at", "archive_reason", "income_source", "budget_month", "trip_cat", "trip_days", "trip_title"];

async function ownerTxnColumns(env) {
  try {
    const res = await env.DB.prepare("SELECT name FROM pragma_table_info('transactions')").all();
    const have = new Set((res.results || []).map((r) => r.name));
    return OWNER_TXN_COLUMNS.filter((c) => have.has(c));
  } catch (e) {
    return [];
  }
}

// The owner's choices from an old row that the new row does not have yet. A choice already
// made on the new row wins. Archive status moves as a unit (archived, when, and why).
function carriedOwnerFields(cols, oldRow, newRow) {
  const out = {};
  if (cols.includes("archived") && Number(oldRow.archived) === 1 && Number(newRow.archived || 0) === 0) {
    out.archived = 1;
    if (cols.includes("archived_at")) out.archived_at = oldRow.archived_at || null;
    if (cols.includes("archive_reason")) out.archive_reason = oldRow.archive_reason || null;
  }
  for (const c of ["income_source", "budget_month", "trip_cat", "trip_days", "trip_title"]) {
    if (cols.includes(c) && oldRow[c] && !newRow[c]) out[c] = oldRow[c];
  }
  return out;
}

// Copies category, source, note, flagged and the owner's archive/income-source/count-in-month
// choices onto the successor row. A category the owner already set on the new row is left
// alone. Notes from both sides are kept.
async function adoptOneLink(env, fromId, toId, incomingTxns, now) {
  const extraCols = await ownerTxnColumns(env);
  const extraSel = extraCols.map((c) => ", " + c).join("");
  const oldResult = await env.DB.prepare(
    `SELECT transaction_id, account_id, date, authorized_date, amount, name, merchant_name,
            pending, category, category_source, note, flagged, removed${extraSel}
     FROM transactions WHERE account_id = ? AND removed = 0`
  ).bind(fromId).all();
  const oldRows = oldResult.results || [];
  if (!oldRows.length) return { matched: 0, repointed: 0 };
  const incoming = (incomingTxns || []).filter((txn) => txn && clipId(txn.account_id) === toId && !txn.pending);
  if (!incoming.length) return { matched: 0, repointed: 0 };
  const incomingIds = new Set(incoming.map((txn) => clipId(txn.transaction_id)).filter(Boolean));
  // Every live row already stored on the new account, read once. (Binding the incoming ids
  // in a NOT IN list broke D1's 100-parameter limit on a Reconnect backfill, which left the
  // bank stuck re-failing the same sync.)
  const storedResult = await env.DB.prepare(
    `SELECT transaction_id, category, category_source, note, flagged${extraSel}
     FROM transactions WHERE account_id = ? AND removed = 0`
  ).bind(toId).all();
  const storedRows = storedResult.results || [];
  const storedById = new Map(storedRows.map((row) => [row.transaction_id, row]));
  const storedExtra = storedRows.filter((row) => !incomingIds.has(row.transaction_id));
  const pairs = pairTransactions(oldRows, incoming);
  const txnWrites = [];
  const ruleWrites = [];
  for (const pair of pairs) {
    const newId = clipId(pair.incoming.transaction_id);
    const oldId = clipId(pair.old.transaction_id);
    const current = storedById.get(newId);
    if (!current) continue;
    const locked = current.category_source === "user" && current.category;
    let category = current.category;
    let source = current.category_source;
    let flagged = current.flagged ? 1 : 0;
    if (!locked && pair.old.category) {
      category = pair.old.category;
      source = pair.old.category_source;
      flagged = pair.old.flagged ? 1 : 0;
    }
    const note = mergeNote(current.note, pair.old.note);
    const carried = carriedOwnerFields(extraCols, pair.old, current);
    const carriedCols = Object.keys(carried);
    txnWrites.push(env.DB.prepare(
      `UPDATE transactions
       SET category = ?, category_source = ?, note = ?, flagged = ?${carriedCols.map((c) => ", " + c + " = ?").join("")}, updated_at = ?
       WHERE transaction_id = ?`
    ).bind(category, source, note, flagged, ...carriedCols.map((c) => carried[c]), now, newId));
    txnWrites.push(env.DB.prepare(
      "UPDATE transactions SET removed = 1, replaced_by = ?, updated_at = ? WHERE transaction_id = ?"
    ).bind(newId, now, oldId));
    ruleWrites.push(env.DB.prepare(
      `UPDATE rules SET created_from_transaction_id = ?, updated_at = ?
       WHERE created_from_transaction_id = ?`
    ).bind(newId, now, oldId));
  }
  if (txnWrites.length) await runBatch(env, txnWrites);
  if (ruleWrites.length) {
    try {
      await runBatch(env, ruleWrites);
    } catch (e) {
      if (!/no such (column|table)/i.test(String(e && e.message))) throw e;
    }
  }
  let repointed = 0;
  // Only move the leftover history when this batch is the whole story we have for
  // the new account (the reconnect backfill). A later sync that adds one new charge
  // must not drag every old row across on top of charges already stored.
  if (storedExtra.length === 0) {
    const matchedOld = new Set(pairs.map((pair) => clipId(pair.old.transaction_id)));
    const move = oldRows.filter((row) => !matchedOld.has(clipId(row.transaction_id)));
    if (move.length) {
      const moveStmt = env.DB.prepare(
        "UPDATE transactions SET account_id = ?, updated_at = ? WHERE transaction_id = ? AND removed = 0"
      );
      await runBatch(env, move.map((row) => moveStmt.bind(toId, now, row.transaction_id)));
      repointed = move.length;
    }
  }
  return { matched: pairs.length, repointed };
}

async function adoptOutstanding(env, itemId, incomingTxns) {
  const preds = await env.DB.prepare(
    `SELECT account_id, merged_into FROM accounts
     WHERE status = 'merged' AND merged_into IS NOT NULL
       AND (item_id = ? OR merged_into IN (SELECT account_id FROM accounts WHERE item_id = ?))`
  ).bind(itemId, itemId).all();
  const now = new Date().toISOString();
  let matched = 0;
  let repointed = 0;
  for (const pred of preds.results || []) {
    const result = await adoptOneLink(env, pred.account_id, pred.merged_into, incomingTxns, now);
    matched += result.matched;
    repointed += result.repointed;
  }
  return { matched, repointed };
}

async function tryAcquireSyncLock(env, itemId) {
  const now = new Date().toISOString();
  const until = new Date(Date.now() + SYNC_LOCK_MS).toISOString();
  const result = await env.DB.prepare(
    `UPDATE items SET sync_lock_until = ?
     WHERE item_id = ? AND (sync_lock_until IS NULL OR sync_lock_until < ?)`
  ).bind(until, itemId, now).run();
  const changes = changesOf(result);
  if (changes === 1) return until;
  if (changes === 0) return null;
  const row = await env.DB.prepare("SELECT sync_lock_until FROM items WHERE item_id = ?").bind(itemId).first();
  return row && row.sync_lock_until === until ? until : null;
}

async function releaseSyncLock(env, itemId, until) {
  if (!until) return;
  try {
    await env.DB.prepare(
      "UPDATE items SET sync_lock_until = NULL WHERE item_id = ? AND sync_lock_until = ?"
    ).bind(itemId, until).run();
  } catch {
    /* the lock expires on its own */
  }
}

async function ensureInstitutionId(env, item) {
  if (!item || !item.access_token) return (item && item.institution_id) || null;
  if (item.institution_id) return item.institution_id;
  try {
    const info = await plaid(env, "production", "/item/get", { access_token: item.access_token });
    if (!info || info.error_code) return null;
    const id = info.item && info.item.institution_id ? cleanLabel(String(info.item.institution_id)) : "";
    if (!id) return null;
    await env.DB.prepare(
      "UPDATE items SET institution_id = ? WHERE item_id = ? AND (institution_id IS NULL OR institution_id = '')"
    ).bind(id, item.item_id).run();
    return id;
  } catch (e) {
    console.error(JSON.stringify({
      message: "institution_id_failed",
      item_id: item.item_id,
      error: redact(e && e.message, [item.access_token]),
    }));
    return null;
  }
}

async function findDuplicateLink(env, institutionId, hintedAccounts) {
  if (!institutionId || !hintedAccounts.length) return null;
  let rows;
  try {
    rows = await env.DB.prepare(
      `SELECT i.item_id, i.institution, a.name, a.official_name, a.mask
       FROM accounts a
       JOIN items i ON i.item_id = a.item_id
       WHERE i.institution_id = ?
         AND IFNULL(i.status, 'active') <> 'removed'
         AND IFNULL(a.status, 'active') NOT IN ('deleted', 'merged')`
    ).bind(institutionId).all();
  } catch (e) {
    if (/no such column/i.test(String(e && e.message))) return null;
    throw e;
  }
  // Refuse only when this looks like the same login linked again: every card in the new
  // link is already connected, all on one existing login. A spouse's login at the same bank
  // shares at most some (joint) cards and has others of its own, so it is not refused.
  let first = null;
  const loginsHit = new Set();
  let checked = 0;
  for (const hint of hintedAccounts) {
    const mask = normalizeKeyPart(hint.mask);
    const name = normalizeKeyPart(hint.name) || normalizeKeyPart(hint.official_name);
    if (!mask || !name) continue;
    checked += 1;
    const hit = (rows.results || []).find((row) => {
      if (normalizeKeyPart(row.mask) !== mask) return false;
      const rowName = normalizeKeyPart(row.name) || normalizeKeyPart(row.official_name);
      return rowName === name;
    });
    if (!hit) return null;
    loginsHit.add(hit.item_id);
    if (!first) first = { ...hit, mask: hint.mask || hit.mask || "" };
  }
  return checked && loginsHit.size === 1 ? first : null;
}

function pairTransactionsForCleanup(oldRows, newRows) {
  return pairTransactions(oldRows, newRows);
}

function planCleanupPair(oldRows, newRows) {
  const liveOld = oldRows.filter((row) => !row.removed);
  const liveNew = newRows.filter((row) => !row.removed);
  const pairs = pairTransactionsForCleanup(liveOld, liveNew);
  const matchedOld = new Set(pairs.map((pair) => pair.old.transaction_id));
  const repointed = liveOld.filter((row) => !matchedOld.has(row.transaction_id));
  let userCopied = 0;
  const userAfter = new Set();
  for (const pair of pairs) {
    const incoming = pair.incoming;
    const old = pair.old;
    const newLocked = incoming.category_source === "user" && incoming.category;
    const blank = !incoming.category;
    const sameCategory = !!(incoming.category && old.category && incoming.category === old.category);
    if (!newLocked && old.category && old.category_source === "user" && (blank || sameCategory)) userCopied += 1;
    const willBeUser = newLocked || (old.category && old.category_source === "user" && (blank || sameCategory));
    if (willBeUser && (newLocked ? incoming.category : old.category)) userAfter.add(incoming.transaction_id);
  }
  for (const row of liveNew) {
    if (row.category_source === "user" && row.category) userAfter.add(row.transaction_id);
  }
  for (const row of repointed) {
    if (row.category_source === "user" && row.category) userAfter.add(row.transaction_id);
  }
  return {
    pairs,
    repointed,
    userCopied,
    rowsAfter: liveNew.length + repointed.length,
    userAfter: userAfter.size,
  };
}

async function chooseCleanupPair(env, rows) {
  const live = rows.filter((row) => {
    const status = row.status || "active";
    return status !== "deleted" && status !== "merged";
  });
  if (live.length < 2) return null;
  if (live.length !== 2) {
    return { ambiguous: true, reason: "more than one way to pair these accounts, so nothing was changed" };
  }
  const freshness = await loadFreshness(env, live.map((row) => row.account_id));
  const decorated = live.map((row) => decorateAge(row, freshness, null));
  const decision = pickOlder(decorated[0], decorated[1]);
  if (!decision) {
    return { ambiguous: true, reason: "Could not tell which card is the old one, so nothing was changed." };
  }
  const older = decision.older === "a" ? decorated[0] : decorated[1];
  const newer = decision.older === "a" ? decorated[1] : decorated[0];
  // Never merge a card the bank still returns into one it does not.
  if (statusAge(older.row, null) > statusAge(newer.row, null)) {
    return { ambiguous: true, refused: true };
  }
  return { oldAccount: older.row, newAccount: newer.row, how: decision.by };
}

async function loadAccountTxns(env, accountId) {
  const rows = await env.DB.prepare(
    `SELECT transaction_id, account_id, date, authorized_date, amount, name, merchant_name,
            pending, category, category_source, note, flagged, removed
     FROM transactions WHERE account_id = ?`
  ).bind(accountId).all();
  return rows.results || [];
}

// One-off repair for two cards duplicated by a bank reconnect. Safe to run twice. dryRun defaults to true so a plain call changes nothing.
async function cleanupDuplicateAccounts(env, options) {
  if (!env.DB) throw new Error("The database is not connected yet.");
  await ensureSchema0004(env);
  const dryRun = !options || options.dryRun !== false;
  const listed = await env.DB.prepare(
    `SELECT account_id, item_id, name, official_name, type, subtype, mask, status, persistent_account_id, last_seen_at
     FROM accounts
     WHERE mask IN ('4242', '4343') AND IFNULL(status, 'active') <> 'deleted'`
  ).all();
  const groups = new Map();
  for (const row of listed.results || []) {
    if (!CLEANUP_MASKS.has(String(row.mask || ""))) continue;
    const key = row.item_id + "|" + row.mask;
    const list = groups.get(key) || [];
    list.push(row);
    groups.set(key, list);
  }
  const pairs = [];
  const skipped = [];
  let rulesRepointed = 0;
  let balancesDeleted = 0;
  let historyDeleted = 0;
  for (const [key, rows] of groups) {
    const mask = key.split("|")[1];
    const chosen = await chooseCleanupPair(env, rows);
    if (!chosen) {
      skipped.push({ mask, reason: "no duplicate pair" });
      continue;
    }
    if (chosen.ambiguous) {
      skipped.push({
        mask,
        account_ids: rows.map((row) => row.account_id).sort(),
        reason: chosen.reason
          || (chosen.refused
            ? "Refused to merge the card the bank is still sending into the one it is not, so nothing was changed."
            : "Could not tell which card is the old one, so nothing was changed."),
      });
      continue;
    }
    const { oldAccount, newAccount, how } = chosen;
    if (oldAccount.type && newAccount.type && normalizeKeyPart(oldAccount.type) !== normalizeKeyPart(newAccount.type)) {
      skipped.push({ mask, reason: "the two accounts with this mask are different kinds of account" });
      continue;
    }
    const oldRows = await loadAccountTxns(env, oldAccount.account_id);
    const newRows = await loadAccountTxns(env, newAccount.account_id);
    const plan = planCleanupPair(oldRows, newRows);
    const ruleIds = plan.pairs.map((pair) => pair.old.transaction_id);
    let ruleCount = 0;
    if (ruleIds.length) {
      try {
        // In chunks: D1 allows at most 100 bound values per statement.
        for (let i = 0; i < ruleIds.length; i += 80) {
          const chunk = ruleIds.slice(i, i + 80);
          const found = await env.DB.prepare(
            `SELECT COUNT(*) AS n FROM rules WHERE created_from_transaction_id IN (${chunk.map(() => "?").join(",")})`
          ).bind(...chunk).first();
          ruleCount += found && found.n ? found.n : 0;
        }
      } catch (e) {
        if (!/no such (column|table)/i.test(String(e && e.message))) throw e;
      }
    }
    rulesRepointed += ruleCount;
    const balance = await env.DB.prepare("SELECT COUNT(*) AS n FROM account_balances WHERE account_id = ?").bind(oldAccount.account_id).first();
    const history = await env.DB.prepare("SELECT COUNT(*) AS n FROM account_balance_history WHERE account_id = ?").bind(oldAccount.account_id).first();
    balancesDeleted += balance && balance.n ? balance.n : 0;
    historyDeleted += history && history.n ? history.n : 0;
    pairs.push({
      mask,
      name: newAccount.name || oldAccount.name || "",
      old_account_id: oldAccount.account_id,
      new_account_id: newAccount.account_id,
      paired_by: how,
      matched: plan.pairs.length,
      repointed: plan.repointed.length,
      user_categories_copied: plan.userCopied,
      rows_after: plan.rowsAfter,
      user_categories_after: plan.userAfter,
      rules_repointed: ruleCount,
    });
    if (dryRun) continue;
    const now = new Date().toISOString();
    const txnWrites = [];
    const ruleWrites = [];
    for (const pair of plan.pairs) {
      const incoming = pair.incoming;
      const old = pair.old;
      const newLocked = incoming.category_source === "user" && incoming.category;
      const blank = !incoming.category;
      const sameCategory = !!(incoming.category && old.category && incoming.category === old.category);
      const carry = !newLocked && old.category && old.category_source === "user" && (blank || sameCategory);
      const category = carry ? old.category : incoming.category;
      const source = carry ? "user" : incoming.category_source;
      const flagged = carry ? 0 : (incoming.flagged ? 1 : 0);
      const note = mergeNote(incoming.note, old.note);
      txnWrites.push(env.DB.prepare(
        `UPDATE transactions
         SET category = ?, category_source = ?, note = ?, flagged = ?, updated_at = ?
         WHERE transaction_id = ?`
      ).bind(category, source, note, flagged ? 1 : 0, now, incoming.transaction_id));
      txnWrites.push(env.DB.prepare(
        "UPDATE transactions SET removed = 1, replaced_by = ?, updated_at = ? WHERE transaction_id = ?"
      ).bind(incoming.transaction_id, now, old.transaction_id));
      ruleWrites.push(env.DB.prepare(
        "UPDATE rules SET created_from_transaction_id = ? WHERE created_from_transaction_id = ?"
      ).bind(incoming.transaction_id, old.transaction_id));
    }
    for (const row of plan.repointed) {
      txnWrites.push(env.DB.prepare(
        "UPDATE transactions SET account_id = ?, updated_at = ? WHERE transaction_id = ? AND removed = 0"
      ).bind(newAccount.account_id, now, row.transaction_id));
    }
    if (txnWrites.length) await runBatch(env, txnWrites);
    if (ruleWrites.length) {
      try {
        await runBatch(env, ruleWrites);
      } catch (e) {
        if (!/no such (column|table)/i.test(String(e && e.message))) throw e;
      }
    }
    await env.DB.prepare(
      "UPDATE accounts SET status = 'merged', merged_into = ? WHERE account_id = ?"
    ).bind(newAccount.account_id, oldAccount.account_id).run();
    await forgetMergedBalances(env, oldAccount.account_id);
  }
  return {
    dry_run: dryRun,
    pairs,
    skipped,
    rules_repointed: rulesRepointed,
    balances_deleted: balancesDeleted,
    history_deleted: historyDeleted,
    note: dryRun
      ? "Preview only. Nothing was changed. After a Time Travel bookmark, call cleanupDuplicateAccounts with dryRun set to false to apply it."
      : (pairs.length
        ? "Combined the old cards into the new ones. Categories and notes were kept."
        : "Nothing needed combining."),
  };
}

async function requireAccount(env, accountId) {
  if (!env.DB) throw new Error("The database is not connected yet.");
  await ensureSchema0004(env);
  const row = await env.DB.prepare("SELECT * FROM accounts WHERE account_id = ?").bind(accountId).first();
  if (!row) throw new Error("No account with that id.");
  return row;
}

async function hideAccount(env, rawId) {
  const id = readAccountId(rawId);
  const row = await requireAccount(env, id);
  if (row.status === "deleted") throw new Error("That account was deleted.");
  if (row.status === "merged") throw new Error("That account was combined into a newer one.");
  await env.DB.prepare("UPDATE accounts SET status = 'hidden' WHERE account_id = ?").bind(id).run();
  return { account_id: id, status: "hidden" };
}

async function unhideAccount(env, rawId) {
  const id = readAccountId(rawId);
  const row = await requireAccount(env, id);
  if (row.status === "deleted") throw new Error("That account was deleted.");
  if (row.status === "merged") throw new Error("That account was combined into a newer one.");
  await env.DB.prepare("UPDATE accounts SET status = 'active' WHERE account_id = ?").bind(id).run();
  return { account_id: id, status: "active" };
}

async function tombstoneAccount(env, row) {
  const institution = await env.DB.prepare("SELECT institution_id FROM items WHERE item_id = ?").bind(row.item_id).first();
  const institutionId = institution && institution.institution_id ? institution.institution_id : null;
  let persistent = row.persistent_account_id || null;
  if (persistent) {
    const other = await env.DB.prepare(
      `SELECT account_id FROM accounts
       WHERE persistent_account_id = ? AND account_id <> ?
         AND IFNULL(status, 'active') NOT IN ('deleted', 'merged')
       LIMIT 1`
    ).bind(persistent, row.account_id).first();
    if (other) persistent = null;
  }
  const nameNorm = normalizeKeyPart(row.name) || normalizeKeyPart(row.official_name);
  let mask = row.mask || null;
  let typeNorm = normalizeKeyPart(row.type);
  if (nameNorm && mask) {
    const others = await env.DB.prepare(
      `SELECT name, official_name, mask, type FROM accounts
       WHERE account_id <> ? AND IFNULL(mask, '') = ?
         AND IFNULL(status, 'active') NOT IN ('deleted', 'merged')`
    ).bind(row.account_id, mask).all();
    for (const candidate of others.results || []) {
      const sameName = (normalizeKeyPart(candidate.name) || normalizeKeyPart(candidate.official_name)) === nameNorm;
      const sameType = normalizeKeyPart(candidate.type) === typeNorm;
      if (sameName && sameType) {
        // Another live card already has this fingerprint. Tombstone only this account id.
        mask = null;
        break;
      }
    }
  }
  const storedName = mask ? nameNorm : null;
  const storedType = mask ? typeNorm : null;
  await env.DB.prepare(
    `INSERT INTO account_tombstones (
       item_id, institution_id, account_id, persistent_account_id, type, subtype, mask, name_norm, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    row.item_id,
    institutionId,
    row.account_id,
    persistent,
    storedType,
    mask ? normalizeKeyPart(row.subtype) : null,
    mask,
    storedName,
    new Date().toISOString()
  ).run();
}

async function deleteAccount(env, rawId, options) {
  if (!options || options.confirm !== true) {
    throw new Error("Pass confirm: true to delete this account. It removes this account's transactions from the budget (they are kept in the database, marked removed). It does not disconnect the bank.");
  }
  const id = readAccountId(rawId);
  const row = await requireAccount(env, id);
  const note = "This account is deleted from the budget. The next time you Reconnect this bank, uncheck this card too, or the bank will send it again.";
  if (row.status === "deleted") return { account_id: id, status: "deleted", already: true, note };
  await tombstoneAccount(env, row);
  // Hidden from the budget, not erased: rows are marked removed (Hard rule 10: never delete
  // old rows). Every page already leaves removed rows out.
  const txnCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM transactions WHERE account_id = ? AND removed = 0").bind(id).first();
  await env.DB.prepare("UPDATE transactions SET removed = 1, updated_at = ? WHERE account_id = ? AND removed = 0")
    .bind(new Date().toISOString(), id).run();
  await forgetMergedBalances(env, id);
  await env.DB.prepare("UPDATE accounts SET status = 'deleted' WHERE account_id = ?").bind(id).run();
  return {
    account_id: id,
    status: "deleted",
    deleted_transactions: txnCount && txnCount.n ? txnCount.n : 0,
    note,
  };
}

async function requiredReconnectAccounts(env, rawItemId) {
  const row = await savedLogin(env, readItemId(rawItemId));
  await ensureSchema0004(env);
  let accounts;
  try {
    accounts = await env.DB.prepare(
      `SELECT account_id, name, official_name, type, subtype, mask, status, persistent_account_id
       FROM accounts
       WHERE item_id = ? AND IFNULL(status, 'active') IN ('active', 'hidden')
       ORDER BY name, mask, account_id`
    ).bind(row.item_id).all();
  } catch (e) {
    if (!/no such column/i.test(String(e && e.message))) throw e;
    accounts = await env.DB.prepare(
      "SELECT account_id, name, official_name, type, subtype, mask FROM accounts WHERE item_id = ? ORDER BY name, mask, account_id"
    ).bind(row.item_id).all();
  }
  let missing;
  try {
    missing = await env.DB.prepare(
      `SELECT account_id, name, official_name, type, subtype, mask, status, persistent_account_id
       FROM accounts WHERE item_id = ? AND status = 'missing' ORDER BY name, mask, account_id`
    ).bind(row.item_id).all();
  } catch (e) {
    if (!/no such column/i.test(String(e && e.message))) throw e;
    missing = { results: [] };
  }
  return {
    item_id: row.item_id,
    institution: row.institution || "",
    accounts: (accounts.results || []).map((account) => summarizeAccount(account)),
    already_missing: (missing.results || []).map((account) => summarizeAccount(account)),
    warning: "Leave every account in this list selected. Unchecking one makes the bank stop sending it, and turning it back on later can create a second copy of that card.",
  };
}

async function applyTransactions(env, item, update) {
  const now = new Date().toISOString();
  const institution = cleanLabel(item.institution) || null;
  let institutionId = item.institution_id || null;
  if (!institutionId && item.item_id) {
    try {
      const stored = await env.DB.prepare("SELECT institution_id FROM items WHERE item_id = ?").bind(item.item_id).first();
      institutionId = stored && stored.institution_id ? stored.institution_id : null;
    } catch (e) {
      if (!/no such column/i.test(String(e && e.message))) throw e;
    }
  }
  const recon = await reconcileAccounts(env, {
    item_id: item.item_id,
    institution,
    institution_id: institutionId,
  }, update.accounts || [], { complete: false });
  const skipped = recon.skippedAccountIds;

  const seen = new Map();
  for (const txn of update.added || []) if (txn && txn.transaction_id) seen.set(txn.transaction_id, txn);
  for (const txn of update.modified || []) if (txn && txn.transaction_id) seen.set(txn.transaction_id, txn);
  for (const [id, txn] of seen) {
    const accountId = clipId(txn.account_id);
    if (accountId && skipped.has(accountId)) seen.delete(id);
  }
  const txnStmt = env.DB.prepare(UPSERT_TXN);
  const copyStmt = env.DB.prepare(COPY_USER_CATEGORY);
  const txnWrites = [];
  const copies = [];
  for (const txn of seen.values()) {
    txnWrites.push(
      txnStmt.bind(
        String(txn.transaction_id).slice(0, 128),
        nullableText(txn.account_id, 128),
        nullableText(txn.date, 32),
        nullableText(txn.authorized_date, 32),
        txnAmount(txn.amount),
        nullableText(txn.iso_currency_code || txn.unofficial_currency_code, 8),
        nullableText(txn.name, 300),
        nullableText(txn.merchant_name, 300),
        txn.pending ? 1 : 0,
        nullableText(txn.pending_transaction_id, 128),
        plaidCategory(txn),
        null,
        null,
        now,
        now
      )
    );
    if (txn.pending_transaction_id) copies.push(copyStmt.bind(now, String(txn.transaction_id).slice(0, 128)));
  }
  if (txnWrites.length) await runBatch(env, txnWrites);
  if (copies.length) await runBatch(env, copies);
  const posted = [...seen.values()].filter((txn) => txn.pending_transaction_id && !txn.pending);
  if (posted.length) {
    const ownerSql = copyOwnerChoicesSql(await ownerTxnColumns(env));
    if (ownerSql) {
      const ownerStmt = env.DB.prepare(ownerSql);
      await runBatch(env, posted.map((txn) => ownerStmt.bind(String(txn.transaction_id).slice(0, 128))));
    }
    // An accepted email receipt follows its charge from the pending id to the posted id.
    try {
      const moveMatch = env.DB.prepare(
        "UPDATE OR IGNORE receipt_matches SET transaction_id = ? WHERE transaction_id = ? AND status = 'accepted'"
      );
      await runBatch(env, posted.map((txn) => moveMatch.bind(
        String(txn.transaction_id).slice(0, 128), String(txn.pending_transaction_id).slice(0, 128))));
    } catch (e) {
      if (!/no such table/i.test(String(e && e.message))) throw e;
    }
    // Trip Mode links (typed card charge, ATM cash entry, Undo records) follow the charge too.
    try {
      await moveTripLinks(env, posted);
    } catch (e) {
      console.error(JSON.stringify({ message: "trip_link_move_failed", error: publicError(e) }));
    }
  }

  const removedIds = new Set();
  for (const txn of seen.values()) if (txn.pending_transaction_id) removedIds.add(String(txn.pending_transaction_id));
  for (const row of update.removed || []) if (row && row.transaction_id) removedIds.add(String(row.transaction_id));
  if (removedIds.size) {
    const removeStmt = env.DB.prepare("UPDATE transactions SET removed = 1, updated_at = ? WHERE transaction_id = ?");
    await runBatch(env, [...removedIds].map((id) => removeStmt.bind(now, id.slice(0, 128))));
  }
  if (item.item_id) await adoptOutstanding(env, item.item_id, [...seen.values()]);
  await labelUncategorized(env, [...seen.keys()]);
  return {
    added: (update.added || []).length,
    modified: (update.modified || []).length,
    removed: (update.removed || []).length,
    ambiguous: recon.ambiguous || [],
  };
}

async function casCursor(env, itemId, fromCursor, toCursor) {
  const result = await env.DB.prepare(
    "UPDATE items SET cursor = ? WHERE item_id = ? AND IFNULL(cursor, '') = ?"
  ).bind(toCursor, itemId, fromCursor || "").run();
  const changes = changesOf(result);
  if (typeof changes === "number") return changes === 1;
  const row = await env.DB.prepare("SELECT cursor FROM items WHERE item_id = ?").bind(itemId).first();
  return !!row && (row.cursor || "") === toCursor;
}

// Writes one fully fetched sync result. Safe to call again with the same transactions.
// The cursor moves only when it is still the cursor this result was read from.
async function storeSyncUpdate(env, item, update) {
  const counts = await applyTransactions(env, item, update);
  if (!update.next_cursor) return { ...counts, cursor_saved: false };
  const cursorSaved = await casCursor(env, item.item_id, update.from_cursor || "", update.next_cursor);
  return { ...counts, cursor_saved: cursorSaved };
}

async function fetchAllPages(env, accessToken, cursor) {
  const added = [];
  const modified = [];
  const removed = [];
  const accounts = new Map();
  let current = cursor || "";
  let next = "";
  let pages = 0;
  let hasMore = true;
  while (hasMore) {
    if (pages >= 40) {
      const err = new Error("PLAID_PAGE_LIMIT: the bank sent too many pages, so this sync was not marked complete.");
      err.code = "PLAID_PAGE_LIMIT";
      throw err;
    }
    pages++;
    const body = { access_token: accessToken, count: 500 };
    if (current) body.cursor = current;
    const page = await plaid(env, "production", "/transactions/sync", body);
    if (page.error_code) {
      let detail = String(page.error_message || "");
      if (accessToken) detail = detail.split(accessToken).join("[redacted]");
      const err = new Error(`${page.error_code}: ${detail}`.trim());
      err.code = page.error_code;
      throw err;
    }
    for (const account of page.accounts || []) if (account && account.account_id) accounts.set(account.account_id, account);
    added.push(...(page.added || []));
    modified.push(...(page.modified || []));
    removed.push(...(page.removed || []));
    next = page.next_cursor || "";
    hasMore = !!page.has_more;
    if (hasMore && !next) throw new Error("PLAID_CURSOR: Plaid said more transactions were coming but did not send a cursor.");
    current = next;
  }
  return { accounts: [...accounts.values()], added, modified, removed, next_cursor: next };
}

async function pullItem(env, item) {
  const startCursor = item.cursor || "";
  let attempt = 0;
  while (attempt < 3) {
    try {
      const update = await fetchAllPages(env, item.access_token, startCursor);
      return await storeSyncUpdate(env, item, { ...update, from_cursor: startCursor });
    } catch (e) {
      if (e.code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && attempt < 2) {
        attempt++;
        continue;
      }
      throw e;
    }
  }
  throw new Error("The bank changed its transactions while they were being read. Try again.");
}

async function finishSyncRun(env, runId, fields) {
  console.log(JSON.stringify({
    message: "sync_item",
    item_id: fields.item_id || null,
    trigger: fields.trigger || null,
    status: fields.status,
    added: fields.added || 0,
    modified: fields.modified || 0,
    removed: fields.removed || 0,
    error: fields.error || null,
  }));
  if (!runId) return;
  await env.DB.prepare(
    `UPDATE sync_runs SET finished_at = ?, status = ?, added = ?, modified = ?, removed = ?, error = ? WHERE id = ?`
  ).bind(
    new Date().toISOString(),
    fields.status,
    fields.added || 0,
    fields.modified || 0,
    fields.removed || 0,
    fields.error || null,
    runId
  ).run();
}

// Balance snapshots are separate from transactions. A cached /accounts/get
// response may lag the bank; never infer a balance from transaction totals.
async function refreshCachedBalances(env, item) {
  const result = await plaid(env, "production", "/accounts/get", { access_token: item.access_token });
  if (result.error_code) throw plaidFailure("Plaid:", result, [item.access_token]);
  // /accounts/get is the full account list. A missing array means this response is
  // not that list (don't mark every account missing because of a bad payload).
  if (!Array.isArray(result.accounts)) return { ambiguous: [] };
  const recon = await reconcileAccounts(env, {
    item_id: item.item_id,
    institution: item.institution || null,
    institution_id: item.institution_id || null,
  }, result.accounts, { complete: true });
  // The transaction sync may have stored the new account's charges before this full
  // account list linked them to the old card. Adopt once the link exists.
  if (recon.merged.length) {
    const incoming = [];
    for (const link of recon.merged) {
      const stored = await loadAccountTxns(env, link.merged_into);
      for (const row of stored) if (!row.removed && !row.pending) incoming.push(row);
    }
    if (incoming.length) await adoptOutstanding(env, item.item_id, incoming);
  }
  let allowedIds = null;
  try {
    const allowed = await env.DB.prepare(
      `SELECT account_id FROM accounts
       WHERE item_id = ? AND IFNULL(status, 'active') IN ('active', 'hidden')`
    ).bind(item.item_id).all();
    allowedIds = new Set((allowed.results || []).map((row) => row.account_id));
  } catch (e) {
    if (!/no such column/i.test(String(e && e.message))) throw e;
  }
  const fetchedAt = new Date().toISOString();
  const rows = result.accounts.filter((a) => {
    if (!a || !a.account_id || !a.balances) return false;
    if (!allowedIds) return true;
    return allowedIds.has(a.account_id) || allowedIds.has(clipId(a.account_id));
  });
  if (!rows.length) return { ambiguous: recon.ambiguous || [] };
  const stmt = env.DB.prepare(
    `INSERT INTO account_balances (account_id, current_balance, available_balance, currency, fetched_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       current_balance = excluded.current_balance,
       available_balance = excluded.available_balance,
       currency = excluded.currency,
       fetched_at = excluded.fetched_at`
  );
  const values = (a) => [
    a.account_id,
    typeof a.balances.current === "number" ? a.balances.current : null,
    typeof a.balances.available === "number" ? a.balances.available : null,
    a.balances.iso_currency_code || a.balances.unofficial_currency_code || "USD",
  ];
  await runBatch(env, rows.map((a) => stmt.bind(...values(a), fetchedAt)));
  // Daily history for the Net Worth chart (migration 0004). One row per account per
  // Eastern-time day; a later sync the same day replaces it.
  const day = easternDate(new Date());
  const history = env.DB.prepare(
    `INSERT INTO account_balance_history (account_id, date, current_balance, available_balance, currency, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, date) DO UPDATE SET
       current_balance = excluded.current_balance,
       available_balance = excluded.available_balance,
       currency = excluded.currency,
       fetched_at = excluded.fetched_at`
  );
  try {
    await runBatch(env, rows.map((a) => {
      const [id, current, available, currency] = values(a);
      return history.bind(id, day, current, available, currency, fetchedAt);
    }));
  } catch (e) {
    if (!/no such table/i.test(String(e && e.message))) throw e;
  }
  return { ambiguous: recon.ambiguous || [] };
}

// After a good sync: forget the last sync error, but keep Plaid's notices (new accounts,
// sign-in ending soon), which a working sync does not fix.
const NOTICE_CODES = ["NEW_ACCOUNTS_AVAILABLE", "PENDING_EXPIRATION", "PENDING_DISCONNECT"];
async function clearSyncError(env, itemId, reactivate) {
  try {
    await env.DB.prepare(
      `UPDATE items SET
         last_error = CASE WHEN last_error_code IN (${NOTICE_CODES.map(() => "?").join(", ")}) THEN last_error ELSE NULL END,
         last_error_at = CASE WHEN last_error_code IN (${NOTICE_CODES.map(() => "?").join(", ")}) THEN last_error_at ELSE NULL END,
         last_error_code = CASE WHEN last_error_code IN (${NOTICE_CODES.map(() => "?").join(", ")}) THEN last_error_code ELSE NULL END,
         status = CASE WHEN ? = 1 AND status = 'login_required' THEN 'active' ELSE status END
       WHERE item_id = ?`
    ).bind(...NOTICE_CODES, ...NOTICE_CODES, ...NOTICE_CODES, reactivate ? 1 : 0, itemId).run();
  } catch (e) {
    if (!/no such column/i.test(String(e && e.message))) throw e;
    if (reactivate) await env.DB.prepare("UPDATE items SET status = 'active' WHERE item_id = ? AND status = 'login_required'").bind(itemId).run();
  }
}

function easternDate(when) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(when);
  } catch {
    return when.toISOString().slice(0, 10);
  }
}

// Records how the last sync of a bank login went (migration 0004 columns).
// status: pass a new status to change it, or null to leave it as it is.
async function setItemHealth(env, itemId, { status = null, error = null, code = null } = {}) {
  const now = new Date().toISOString();
  try {
    await env.DB.prepare(
      `UPDATE items SET last_error = ?, last_error_code = ?, last_error_at = ?,
         status = CASE WHEN ? IS NOT NULL AND status <> 'removed' THEN ? ELSE status END
       WHERE item_id = ?`
    ).bind(error, code, error ? now : null, status, status, itemId).run();
  } catch (e) {
    if (!/no such column/i.test(String(e && e.message))) throw e;
    if (status) {
      await env.DB.prepare("UPDATE items SET status = ? WHERE item_id = ? AND status <> 'removed'").bind(status, itemId).run();
    }
  }
}

async function syncOne(env, item, trigger) {
  const inserted = await env.DB.prepare(
    "INSERT INTO sync_runs (item_id, trigger, started_at, status) VALUES (?, ?, ?, 'running')"
  ).bind(item.item_id, String(trigger || "manual").slice(0, 40), new Date().toISOString()).run();
  const runId = inserted && inserted.meta ? inserted.meta.last_row_id : null;
  let lockUntil = null;
  try {
    await ensureSchema0004(env);
    lockUntil = await tryAcquireSyncLock(env, item.item_id);
    if (!lockUntil) {
      await finishSyncRun(env, runId, { item_id: item.item_id, trigger, status: "skipped", error: "another sync is already running" });
      return { item_id: item.item_id, institution: item.institution || null, skipped: true };
    }
    const fresh = await env.DB.prepare(
      "SELECT item_id, institution, institution_id, access_token, cursor, status FROM items WHERE item_id = ?"
    ).bind(item.item_id).first();
    if (!fresh || !fresh.access_token) throw new Error("This bank connection has no saved login.");
    fresh.institution_id = await ensureInstitutionId(env, fresh);
    const counts = await pullItem(env, fresh);
    const ambiguous = [...(counts.ambiguous || [])];
    // Balance failures must not mark a successful transaction sync as failed.
    try {
      const balances = await refreshCachedBalances(env, fresh);
      if (balances && balances.ambiguous && balances.ambiguous.length) ambiguous.push(...balances.ambiguous);
    } catch (e) {
      console.error(JSON.stringify({ message: "balance_refresh_failed", item_id: fresh.item_id, error: publicError(e) }));
    }
    await finishSyncRun(env, runId, { item_id: item.item_id, trigger, status: "ok", ...counts });
    // A sync that works means the login works again. 'expiring' stays until Plaid says it is fixed.
    try {
      await clearSyncError(env, item.item_id, item.status === "login_required");
    } catch (healthErr) {
      console.error(JSON.stringify({ message: "item_health_failed", item_id: item.item_id, error: publicError(healthErr) }));
    }
    return { item_id: item.item_id, institution: fresh.institution || null, ...counts, ambiguous };
  } catch (e) {
    const error = publicError(e);
    const code = e && e.code ? String(e.code).slice(0, 80) : null;
    const loginNeeded = !!code && LOGIN_ERRORS.has(code);
    await finishSyncRun(env, runId, { item_id: item.item_id, trigger, status: "error", error });
    try {
      await setItemHealth(env, item.item_id, { status: loginNeeded ? "login_required" : null, error, code });
    } catch (healthErr) {
      console.error(JSON.stringify({ message: "item_health_failed", item_id: item.item_id, error: publicError(healthErr) }));
    }
    const out = { item_id: item.item_id, institution: item.institution || null, error };
    if (code) out.error_code = code;
    if (loginNeeded) out.login_required = true;
    return out;
  } finally {
    await releaseSyncLock(env, item.item_id, lockUntil);
  }
}

// Migration 0004 is additive only (one new table, three new columns). The owner works
// from a phone and cannot run Wrangler, so the Worker adds any of those pieces that are
// missing, once per isolate, before a sync. It never drops, renames or rewrites
// anything, and it records 0004 in d1_migrations (when that table exists) so a later
// `wrangler d1 migrations apply` does not run it a second time.
const MIGRATION_0004 = "0004_net_worth_and_health.sql";
const MIGRATION_0005 = "0005_account_identity.sql";
const schemaReady = new WeakSet();
// Steady state is this one lookup. The table-and-column repair below runs only when
// 0004 or 0005 is not recorded yet (or when d1_migrations is not there at all).
async function schemaMigrationsApplied(env) {
  try {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM d1_migrations WHERE name IN (?, ?)"
    ).bind(MIGRATION_0004, MIGRATION_0005).first();
    return !!row && Number(row.n) === 2;
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return false;
    throw e;
  }
}
async function ensureSchema0004(env) {
  if (!env.DB || schemaReady.has(env.DB)) return;
  if (await schemaMigrationsApplied(env)) {
    schemaReady.add(env.DB);
    return;
  }
  const tables = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  const have = new Set((tables.results || []).map((r) => r.name));
  // Earlier migrations not applied yet: leave the database alone.
  if (!have.has("items")) return;
  if (!have.has("account_balance_history")) {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS account_balance_history (
        account_id TEXT NOT NULL,
        date TEXT NOT NULL CHECK (length(date) = 10),
        current_balance REAL,
        available_balance REAL,
        currency TEXT,
        fetched_at TEXT NOT NULL,
        PRIMARY KEY (account_id, date)
      )`
    ).run();
    if (have.has("account_balances")) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO account_balance_history (account_id, date, current_balance, available_balance, currency, fetched_at)
         SELECT account_id, substr(fetched_at, 1, 10), current_balance, available_balance, currency, fetched_at FROM account_balances`
      ).run();
    }
  }
  const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('items')").all();
  const itemCols = new Set((cols.results || []).map((r) => r.name));
  for (const col of ["last_error", "last_error_code", "last_error_at"]) {
    if (!itemCols.has(col)) await env.DB.prepare("ALTER TABLE items ADD COLUMN " + col + " TEXT").run();
  }
  if (have.has("d1_migrations")) {
    await env.DB.prepare(
      "INSERT INTO d1_migrations (name) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM d1_migrations WHERE name = ?)"
    ).bind(MIGRATION_0004, MIGRATION_0004).run();
  }
  await ensureAccountIdentity(env, have);
  schemaReady.add(env.DB);
}

// Migration 0005 is additive (new columns, one new table). Same phone-friendly
// apply as 0004: a sync adds whatever is missing and records the name so a later
// `wrangler d1 migrations apply` does not try to add the columns twice.
async function ensureAccountIdentity(env, have) {
  const names = async (table) => {
    const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('" + table + "')").all();
    return new Set((cols.results || []).map((row) => row.name));
  };
  const accountCols = await names("accounts");
  const accountAdds = [
    ["persistent_account_id", "TEXT"],
    ["status", "TEXT NOT NULL DEFAULT 'active'"],
    ["merged_into", "TEXT"],
    ["first_seen_at", "TEXT"],
    ["last_seen_at", "TEXT"],
  ];
  for (const [name, type] of accountAdds) {
    if (!accountCols.has(name)) await env.DB.prepare("ALTER TABLE accounts ADD COLUMN " + name + " " + type).run();
  }
  const itemCols = await names("items");
  if (!itemCols.has("institution_id")) await env.DB.prepare("ALTER TABLE items ADD COLUMN institution_id TEXT").run();
  if (!itemCols.has("sync_lock_until")) await env.DB.prepare("ALTER TABLE items ADD COLUMN sync_lock_until TEXT").run();
  const txnCols = await names("transactions");
  if (!txnCols.has("replaced_by")) await env.DB.prepare("ALTER TABLE transactions ADD COLUMN replaced_by TEXT").run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS account_tombstones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT,
      institution_id TEXT,
      account_id TEXT,
      persistent_account_id TEXT,
      type TEXT,
      subtype TEXT,
      mask TEXT,
      name_norm TEXT,
      created_at TEXT NOT NULL
    )`
  ).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_accounts_persistent ON accounts (persistent_account_id)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_accounts_item_status ON accounts (item_id, status)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_tombstones_persistent ON account_tombstones (persistent_account_id)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_tombstones_account ON account_tombstones (account_id)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_tombstones_fingerprint ON account_tombstones (institution_id, mask, name_norm)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_transactions_replaced ON transactions (replaced_by)").run();
  if (have && have.has("d1_migrations")) {
    await env.DB.prepare(
      "INSERT INTO d1_migrations (name) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM d1_migrations WHERE name = ?)"
    ).bind(MIGRATION_0005, MIGRATION_0005).run();
  }
}

async function syncAll(env, trigger) {
  if (!env.DB) return { ok: false, reason: "no-db", results: [] };
  try {
    await ensureSchema0004(env);
  } catch (e) {
    // Not fatal: every 0004 feature already tolerates the pieces being missing.
    console.error(JSON.stringify({ message: "schema_0004_failed", error: publicError(e) }));
  }
  try {
    await migrateItemsFromKV(env);
  } catch (e) {
    const error = publicError(e);
    console.error(JSON.stringify({ message: "sync_failed", trigger: trigger || null, error }));
    return { ok: false, error, results: [] };
  }
  let listed;
  try {
    listed = await env.DB.prepare(
      // Every login except removed ones. A login marked login_required is still tried, so a
      // fix made at the bank (without Reconnect) is noticed on the next sync.
      "SELECT item_id, institution, cursor, status FROM items WHERE status IS NULL OR status <> 'removed'"
    ).all();
  } catch (e) {
    const error = publicError(e);
    console.error(JSON.stringify({ message: "sync_failed", trigger: trigger || null, error }));
    return { ok: false, error, results: [] };
  }
  const results = [];
  for (const item of listed.results || []) results.push(await syncOne(env, item, trigger));
  const errors = results.filter((row) => row.error);
  if (errors.length) {
    console.error(JSON.stringify({
      message: "sync_item_errors",
      trigger: trigger || null,
      errors: errors.map((row) => ({ item_id: row.item_id, error: row.error })),
    }));
  }
  try {
    await matchReceipts(env);
  } catch (e) {
    console.error(JSON.stringify({ message: "receipt_match_failed", trigger: trigger || null, error: publicError(e) }));
  }
  try {
    await matchTrips(env);
  } catch (e) {
    console.error(JSON.stringify({ message: "trip_match_failed", trigger: trigger || null, error: publicError(e) }));
  }
  return { ok: errors.length === 0, results };
}

async function refreshItemDetails(env, itemId, accessToken, institution) {
  let name = cleanLabel(institution);
  let institutionId = "";
  try {
    const info = await plaid(env, "production", "/item/get", { access_token: accessToken });
    institutionId = info && info.item && info.item.institution_id ? cleanLabel(String(info.item.institution_id)) : "";
    if (institutionId) {
      const inst = await plaid(env, "production", "/institutions/get_by_id", {
        institution_id: institutionId,
        country_codes: ["US"],
      });
      name = cleanLabel(inst && inst.institution && inst.institution.name) || name;
    }
  } catch {
    /* the login is already saved; the name can be filled on the next sync */
  }
  const accounts = await plaid(env, "production", "/accounts/get", { access_token: accessToken });
  if (accounts.error_code) throw plaidFailure("Plaid:", accounts, [accessToken]);
  if (env.DB && institutionId) {
    try {
      await env.DB.prepare("UPDATE items SET institution_id = ? WHERE item_id = ?").bind(institutionId, itemId).run();
    } catch (e) {
      if (!/no such column/i.test(String(e && e.message))) throw e;
    }
  }
  if (name && env.DB) await env.DB.prepare("UPDATE items SET institution = ? WHERE item_id = ?").bind(name, itemId).run();
  if (name && env.KV) {
    const items = await getJSON(env, "items", "{}");
    if (items[itemId]) {
      items[itemId].name = name;
      await putSafe(env, "items", JSON.stringify(items));
    }
  }
  let ambiguous = [];
  if (env.DB && Array.isArray(accounts.accounts)) {
    const recon = await reconcileAccounts(env, {
      item_id: itemId,
      institution: name || institution || null,
      institution_id: institutionId || null,
    }, accounts.accounts, { complete: true });
    ambiguous = recon.ambiguous || [];
  }
  return { name: name || institution || "Bank", institutionId, ambiguous };
}

function requireProductionPlaid(env) {
  if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET_PROD) {
    throw new Error("Add the PLAID_CLIENT_ID and PLAID_SECRET secrets in Cloudflare first (Workers & Pages, budget-explorer, Settings, Variables and Secrets).");
  }
}

async function createLinkToken(env, itemId) {
  requireProductionPlaid(env);
  if (itemId != null) return createUpdateLinkToken(env, itemId);
  const created = await plaid(env, "production", "/link/token/create", {
    client_name: "Budget Bot",
    language: "en",
    country_codes: ["US"],
    user: { client_user_id: "owner" },
    products: ["transactions"],
    // The most history Plaid allows. It can only be set when a bank is first linked,
    // so ask for all of it; the website hides anything before the owner's start date.
    transactions: { days_requested: HISTORY_DAYS },
    webhook: webhookUrl(env),
  });
  if (typeof created.link_token !== "string" || !created.link_token || created.link_token.length > 1024) {
    throw plaidFailure("Plaid:", created, []);
  }
  return { link_token: created.link_token };
}

function readItemId(value) {
  const id = typeof value === "string" ? value.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("That bank id is not valid.");
  return id;
}

async function savedLogin(env, itemId) {
  if (!env.DB) throw new Error("The database is not connected yet.");
  const row = await env.DB.prepare(
    "SELECT item_id, institution, access_token, status FROM items WHERE item_id = ?"
  ).bind(itemId).first();
  if (!row) throw new Error("No bank connection with that id.");
  if (row.status === "removed") throw new Error("This bank was disconnected. Link it again as a new bank instead.");
  if (!row.access_token) throw new Error("This bank connection has no saved login.");
  return row;
}

// Plaid update mode: the owner signs in to the same bank login again. This repairs the
// existing connection, so it does not use one of the limited connection slots, and it
// lets him add accounts the bank opened since. No public token exchange follows.
async function createUpdateLinkToken(env, rawItemId) {
  const row = await savedLogin(env, readItemId(rawItemId));
  const created = await plaid(env, "production", "/link/token/create", {
    client_name: "Budget Bot",
    language: "en",
    country_codes: ["US"],
    user: { client_user_id: "owner" },
    access_token: row.access_token,
    update: { account_selection_enabled: true },
    webhook: webhookUrl(env),
  });
  if (typeof created.link_token !== "string" || !created.link_token || created.link_token.length > 1024) {
    throw plaidFailure("Plaid:", created, [row.access_token]);
  }
  const required = await requiredReconnectAccounts(env, row.item_id);
  return {
    link_token: created.link_token,
    mode: "update",
    item_id: row.item_id,
    must_keep: required.accounts,
    already_missing: required.already_missing,
    warning: required.warning,
  };
}

// Called by the website after the owner finishes signing in again (update mode).
// Marks the login healthy, refreshes its accounts (new ones included), and syncs it.
async function accountSnapshot(env, itemId) {
  const rows = await env.DB.prepare(
    `SELECT account_id, name, official_name, mask, type, subtype, status, merged_into, persistent_account_id
     FROM accounts WHERE item_id = ?`
  ).bind(itemId).all();
  return rows.results || [];
}

function reconnectDiff(before, after) {
  const beforeById = new Map(before.map((row) => [row.account_id, row]));
  const added = [];
  const merged = [];
  const missing = [];
  for (const row of after) {
    const prev = beforeById.get(row.account_id);
    const status = row.status || "active";
    if (!prev && status !== "deleted") added.push(summarizeAccount(row));
    if (status === "merged" && (!prev || prev.status !== "merged")) merged.push(summarizeAccount(row));
    if (status === "missing") missing.push(summarizeAccount(row));
  }
  return { added, missing, merged };
}

async function finishReconnect(env, rawItemId) {
  requireProductionPlaid(env);
  const row = await savedLogin(env, readItemId(rawItemId));
  await ensureSchema0004(env);
  const before = await accountSnapshot(env, row.item_id);
  await setItemHealth(env, row.item_id, { status: "active" });
  const problems = [];
  let name = row.institution || "Bank";
  let ambiguous = [];
  try {
    const details = await refreshItemDetails(env, row.item_id, row.access_token, name);
    name = details.name || name;
    ambiguous = details.ambiguous || [];
  } catch (e) {
    problems.push(publicError(e));
  }
  const synced = await syncOne(env, { item_id: row.item_id, institution: name, status: "active" }, "reconnect");
  if (synced.ambiguous && synced.ambiguous.length) ambiguous = ambiguous.concat(synced.ambiguous);
  if (synced.error) problems.push(synced.error);
  if (synced.skipped) problems.push("A sync for this bank was already running. Try Sync now in a minute.");
  if (problems.length) throw new Error(redact("The bank login was updated, but: " + problems.join(" "), [row.access_token]));
  const diff = reconnectDiff(before, await accountSnapshot(env, row.item_id));
  return {
    item_id: row.item_id,
    institution: name,
    added: diff.added,
    missing: diff.missing,
    merged: diff.merged,
    ambiguous,
    transactions_added: synced.added || 0,
    transactions_modified: synced.modified || 0,
    transactions_removed: synced.removed || 0,
  };
}

function readInstitution(value) {
  if (value == null) return { id: "", name: "", accounts: [] };
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("institution must be an object with id and name.");
  const accounts = [];
  if (Array.isArray(value.accounts)) {
    for (const account of value.accounts) {
      if (!account || typeof account !== "object" || Array.isArray(account)) continue;
      accounts.push({
        mask: nullableText(account.mask, 8) || "",
        name: nullableText(account.name, 120) || "",
        official_name: nullableText(account.official_name, 160) || "",
        type: nullableText(account.type, 40) || "",
      });
    }
  }
  return { id: cleanLabel(value.id), name: cleanLabel(value.name), accounts };
}

async function exchangePublicToken(env, publicToken, institution) {
  requireProductionPlaid(env);
  const token = typeof publicToken === "string" ? publicToken.trim() : "";
  if (token.length < 8 || token.length > 512 || /\s/.test(token)) {
    throw new Error("That bank connection token is not valid.");
  }
  const hint = readInstitution(institution);
  if (env.DB && hint.id && hint.accounts.length) {
    await ensureSchema0004(env);
    const duplicate = await findDuplicateLink(env, hint.id, hint.accounts);
    if (duplicate) {
      const who = duplicate.institution || "bank";
      const ending = duplicate.mask ? " ending in " + duplicate.mask : "";
      throw new Error("This " + who + " account" + ending + " is already connected. Use Reconnect instead of linking it again.");
    }
  }
  const exchanged = await plaid(env, "production", "/item/public_token/exchange", { public_token: token });
  if (!exchanged.access_token || !exchanged.item_id) throw plaidFailure("Plaid:", exchanged, [token]);
  const itemId = String(exchanged.item_id).slice(0, 128);
  const accessToken = exchanged.access_token;
  let saved;
  try {
    saved = await rememberNewItem(env, {
      item_id: itemId,
      access_token: accessToken,
      institution: hint.name || "Bank",
      institution_id: hint.id || "",
    });
  } catch (e) {
    throw new Error("The bank accepted the login, but saving it failed: " + publicError(e));
  }
  if (saved.dbWarning) throw new Error(redact(saved.dbWarning, [accessToken, token]));
  const problems = [];
  const hook = await plaid(env, "production", "/item/webhook/update", {
    access_token: accessToken,
    webhook: webhookUrl(env),
  });
  if (hook.error_code) problems.push(plaidFailure("Plaid did not register the webhook.", hook, [accessToken, token]).message);
  let name = saved.institution;
  try {
    const details = await refreshItemDetails(env, itemId, accessToken, saved.institution);
    name = details.name || name;
  } catch (e) {
    problems.push(publicError(e));
  }
  const synced = await syncOne(env, { item_id: itemId, institution: name }, "link");
  if (synced.error) problems.push(synced.error);
  if (synced.skipped) problems.push("A sync for this bank was already running.");
  if (problems.length) {
    throw new Error(redact(`The bank login is saved (${itemId}). ${problems.join(" ")}`, [accessToken, token]));
  }
  return { item_id: itemId, institution: name || saved.institution };
}

async function syncNow(env) {
  const sync = await syncAll(env, "rpc");
  if (sync.reason === "no-db") throw new Error("The database is not connected yet.");
  if (sync.error && !(sync.results || []).length) throw new Error(sync.error);
  let added = 0;
  let modified = 0;
  let removed = 0;
  const items = (sync.results || []).map((row) => {
    added += row.added || 0;
    modified += row.modified || 0;
    removed += row.removed || 0;
    const item = {
      item_id: row.item_id,
      institution: row.institution || null,
      added: row.added || 0,
      modified: row.modified || 0,
      removed: row.removed || 0,
    };
    if (row.error) item.error = row.error;
    if (row.skipped) item.skipped = true;
    return item;
  });
  return { added, modified, removed, items };
}

async function listItems(env) {
  if (!env.DB) throw new Error("The database is not connected yet.");
  try {
    await ensureSchema0004(env);
  } catch (e) {
    console.error(JSON.stringify({ message: "schema_0004_failed", error: publicError(e) }));
  }
  // Index idx_sync_runs_item_status_finished (item_id, status, finished_at) serves this.
  // ORDER BY finished_at DESC LIMIT 1 reads the newest successful sync, one row per bank,
  // instead of scanning every sync_runs row for MAX(finished_at).
  const lastOk = `(SELECT s.finished_at FROM sync_runs s
       WHERE s.item_id = i.item_id AND s.status = 'ok' AND s.finished_at IS NOT NULL
       ORDER BY s.finished_at DESC
       LIMIT 1) AS last_synced_at`;
  let listed;
  try {
    listed = await env.DB.prepare(
      `SELECT i.item_id, i.institution, i.status, i.last_error, i.last_error_code, i.last_error_at, ${lastOk}
       FROM items i ORDER BY i.created_at, i.item_id`
    ).all();
  } catch (e) {
    // Before migration 0004: no error columns yet.
    if (!/no such column/i.test(String(e && e.message))) throw e;
    listed = await env.DB.prepare(
      `SELECT i.item_id, i.institution, i.status, ${lastOk} FROM items i ORDER BY i.created_at, i.item_id`
    ).all();
  }
  let accounts;
  try {
    accounts = await env.DB.prepare(
      `SELECT a.account_id, a.item_id, a.name, a.official_name, a.mask, a.type, a.subtype, a.status,
              a.persistent_account_id, a.merged_into,
              b.current_balance, b.available_balance, b.currency, b.fetched_at AS balance_fetched_at
       FROM accounts a LEFT JOIN account_balances b ON b.account_id = a.account_id
       WHERE IFNULL(a.status, 'active') NOT IN ('deleted', 'merged')
       ORDER BY a.item_id, a.name, a.mask`
    ).all();
  } catch (e) {
    if (!/no such column/i.test(String(e && e.message))) throw e;
    try {
      accounts = await env.DB.prepare(
        `SELECT a.item_id, a.name, a.mask, a.type, b.current_balance, b.available_balance,
                b.currency, b.fetched_at AS balance_fetched_at
         FROM accounts a LEFT JOIN account_balances b ON b.account_id = a.account_id
         ORDER BY a.item_id, a.name, a.mask`
      ).all();
    } catch (err) {
      // Keep Banks usable until migration 0003 is applied.
      if (!/no such (table|column)/i.test(String(err && err.message))) throw err;
      accounts = await env.DB.prepare(
        "SELECT item_id, name, mask, type FROM accounts ORDER BY item_id, name, mask"
      ).all();
    }
  }
  const byItem = new Map();
  const hiddenByItem = new Map();
  for (const account of accounts.results || []) {
    const entry = {
      account_id: account.account_id || "",
      name: account.name || "",
      mask: account.mask || "",
      type: account.type || "",
      status: account.status || "active",
      persistent_account_id: account.persistent_account_id || null,
      current_balance: account.current_balance ?? null,
      available_balance: account.available_balance ?? null,
      currency: account.currency || null,
      balance_fetched_at: account.balance_fetched_at || null,
    };
    const bucket = entry.status === "hidden" ? hiddenByItem : byItem;
    const list = bucket.get(account.item_id) || [];
    list.push(entry);
    bucket.set(account.item_id, list);
  }
  return (listed.results || []).map((row) => ({
    item_id: row.item_id,
    institution: row.institution || "",
    status: row.status || "active",
    last_synced_at: row.last_synced_at || null,
    last_error: row.last_error || null,
    last_error_code: row.last_error_code || null,
    last_error_at: row.last_error_at || null,
    accounts: byItem.get(row.item_id) || [],
    hidden_accounts: hiddenByItem.get(row.item_id) || [],
  }));
}

async function removeItem(env, itemId) {
  if (!env.DB) throw new Error("The database is not connected yet.");
  const id = typeof itemId === "string" ? itemId.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("That bank id is not valid.");
  const row = await env.DB.prepare(
    "SELECT item_id, access_token, status FROM items WHERE item_id = ?"
  ).bind(id).first();
  if (!row) throw new Error("No bank connection with that id.");
  if (!row.access_token) throw new Error("This bank connection has no saved login.");
  requireProductionPlaid(env);
  const removed = await plaid(env, "production", "/item/remove", { access_token: row.access_token });
  if (removed.error_code && removed.error_code !== "ITEM_NOT_FOUND") {
    throw plaidFailure("Plaid:", removed, [row.access_token]);
  }
  await env.DB.prepare("UPDATE items SET status = 'removed' WHERE item_id = ?").bind(id).run();
  return { item_id: id, status: "removed" };
}

export class BudgetBotRPC extends WorkerEntrypoint {
  // With an item id, returns an update-mode token to sign in to that bank again.
  async createLinkToken(itemId) {
    return createLinkToken(this.env, itemId);
  }

  async finishReconnect(itemId) {
    return finishReconnect(this.env, itemId);
  }

  async applyRules() {
    return applyRulesToUncategorized(this.env);
  }

  async exchangePublicToken(publicToken, institution) {
    return exchangePublicToken(this.env, publicToken, institution);
  }

  async syncNow() {
    return syncNow(this.env);
  }

  async listItems() {
    return listItems(this.env);
  }

  async removeItem(itemId) {
    return removeItem(this.env, itemId);
  }

  // Accounts that must stay checked when Reconnect opens, so a card is not deselected.
  async requiredReconnectAccounts(itemId) {
    return requiredReconnectAccounts(this.env, itemId);
  }

  async hideAccount(accountId) {
    return hideAccount(this.env, accountId);
  }

  async unhideAccount(accountId) {
    return unhideAccount(this.env, accountId);
  }

  async deleteAccount(accountId, options) {
    return deleteAccount(this.env, accountId, options);
  }

  // One-off repair for duplicated cards. Defaults to a preview.
  async cleanupDuplicateAccounts(options) {
    return cleanupDuplicateAccounts(this.env, options);
  }

  // Re-run receipt-to-transaction matching. Does not change categories.
  async matchReceipts() {
    return matchReceipts(this.env);
  }
}

// Plaid ITEM webhooks tell us about the health of a bank login. Only logins we already
// have are touched; the webhook never adds, removes, or rewrites a saved access token.
async function handleItemWebhook(env, body) {
  const itemId = typeof body.item_id === "string" ? body.item_id.slice(0, 128) : "";
  if (!itemId) return;
  const row = await env.DB.prepare("SELECT item_id, institution, status FROM items WHERE item_id = ?").bind(itemId).first();
  if (!row || row.status === "removed") return;
  const code = String(body.webhook_code || "");
  const errCode = body.error && body.error.error_code ? String(body.error.error_code).slice(0, 80) : "";
  const errMsg = body.error && body.error.error_message ? cleanLabel(String(body.error.error_message)) : "";
  console.log(JSON.stringify({ message: "plaid_item_webhook", item_id: itemId, code, error_code: errCode || null }));
  if (code === "ERROR") {
    const login = LOGIN_ERRORS.has(errCode);
    await setItemHealth(env, itemId, {
      status: login ? "login_required" : null,
      error: publicError(new Error(((login ? "Sign in to this bank again. " : "") + [errCode, errMsg].filter(Boolean).join(": ")).trim())),
      code: errCode || "ERROR",
    });
  } else if (code === "PENDING_EXPIRATION" || code === "PENDING_DISCONNECT") {
    await setItemHealth(env, itemId, {
      status: row.status === "login_required" ? null : "expiring",
      error: "The bank sign-in for this connection will stop working soon. Use Reconnect to renew it.",
      code,
    });
  } else if (code === "USER_PERMISSION_REVOKED" || code === "USER_ACCOUNT_REVOKED") {
    await setItemHealth(env, itemId, {
      status: "login_required",
      error: "Access to this bank was turned off at the bank or in Plaid. Use Reconnect to allow it again.",
      code,
    });
  } else if (code === "NEW_ACCOUNTS_AVAILABLE") {
    await setItemHealth(env, itemId, {
      error: "This bank has accounts that are not connected yet. Use Reconnect to choose them.",
      code,
    });
  } else if (code === "LOGIN_REPAIRED") {
    await setItemHealth(env, itemId, { status: "active" });
    await syncOne(env, { item_id: itemId, institution: row.institution, status: "active" }, "login_repaired");
  }
}

async function handlePlaid(request, env, ctx) {
  const raw = await request.arrayBuffer();
  let body = null;
  try {
    body = await verifyPlaidWebhook(env, request.headers.get("Plaid-Verification"), raw);
  } catch {
    body = null;
  }
  if (!body) return new Response("unauthorized", { status: 401 });
  if (body.webhook_type === "ITEM" && env.DB) {
    ctx.waitUntil(
      handleItemWebhook(env, body).catch((e) => console.error(JSON.stringify({ message: "plaid_item_webhook_failed", error: publicError(e) })))
    );
    return new Response("ok");
  }
  if (body.webhook_type === "TRANSACTIONS" && body.webhook_code === "SYNC_UPDATES_AVAILABLE") {
    ctx.waitUntil(
      (async () => {
        try {
          await env.KV.put("plaid_sync_pending", "1");
        } catch (e) {
          console.error(JSON.stringify({ message: "plaid_flag_failed", error: publicError(e) }));
        }
        if (env.DB) await syncAll(env, "webhook");
      })().catch((e) => console.error(JSON.stringify({ message: "plaid_sync_failed", error: publicError(e) })))
    );
  }
  return new Response("ok");
}

export { syncAll, migrateItemsFromKV, storeSyncUpdate, applyRulesToUncategorized, handleItemWebhook, ensureSchema0004, matchReceipts };

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const refreshBanks = event.cron === BANK_SYNC_CRON;
        let syncOk = true;
        if (refreshBanks) {
          const sync = await syncAll(env, "cron").catch((e) => {
            console.error(JSON.stringify({ message: "cron_sync_failed", cron: event.cron, error: publicError(e) }));
            return { ok: false };
          });
          syncOk = sync.ok;
        }
        try {
          const digest = await sendDailyDigest(env, Date.now(), { syncOk, sendWhenEmpty: !refreshBanks });
          if (digest.status !== "disabled") console.log(JSON.stringify({ message: "daily_digest", ...digest }));
        } catch (error) {
          // Email provider messages may include addresses and other message data.
          const code = String(error?.code ?? "");
          console.error(JSON.stringify({
            message: "daily_digest_failed",
            code: /^E_[A-Z_]+$/.test(code) || code === "DIGEST_MIGRATION_REQUIRED" ? code : "DIGEST_ERROR",
          }));
          throw new Error("Budget Explorer could not send the daily digest.");
        }
      })()
    );
  },

  // Inbound receipts. Email Routing points one address at this Worker.
  // Does not change fetch, cron, or the /plaid webhook.
  async email(message, env, ctx) {
    // Store first (awaited), so a message we cannot keep is bounced with the reason instead
    // of disappearing. Matching can run after the reply.
    const result = await handleIncomingEmail(message, env);
    const bounce = receiptBounceReason(result);
    if (bounce && typeof message.setReject === "function") {
      message.setReject(bounce);
      return;
    }
    ctx.waitUntil((async () => {
      try { await matchReceipts(env); } catch (e) {
        console.error(JSON.stringify({ message: "receipt_match_failed", error: publicError(e) }));
      }
    })());
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response("ok");
    if (url.pathname === "/plaid" && request.method === "POST") return handlePlaid(request, env, ctx);
    return notFound();
  },
};
