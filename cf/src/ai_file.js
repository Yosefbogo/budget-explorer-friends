// Automatic AI filing (owner's decision, 2026-11-29).
//
// New posted charges that no rule filed get a category from Claude Haiku:
// - only money going out, from the budget start date, not pending, not archived, and not
//   something the bank already labels a transfer;
// - only spending categories: never Income, Transfer, Card Payment or any other income or
//   transfer category, so the AI can't move money in or out of the totals;
// - the row is marked category_source = 'ai' and flagged = 1, so it stays in Needs attention
//   until the owner taps "Looks right" (or picks another category, which makes it his);
// - a category the owner or a rule set is never touched (the UPDATE only fills empty rows);
// - when the AI isn't sure, it leaves the charge alone and isn't asked about it again.
//
// It runs when the app opens (at most every AI_FILE_EVERY_MS), so new charges are filed by
// the time anyone looks. Its cost counts toward the same monthly AI limit as Ask.
// Spliced into the Worker after ai_chat.js (see cf/build.py).

const AI_FILE_MAX = 25;                 // charges per run
const AI_FILE_EVERY_MS = 2 * 60 * 1000; // at most one run per two minutes
const AI_FILE_UNSURE_MAX = 1000;        // charges remembered as "AI not sure"
const AI_FILE_ABSTAIN = "__needs_details__";

async function aiFileKv(env, key, fallback) {
  if (!env.BX_PREFS) return fallback;
  try {
    const v = await env.BX_PREFS.get(key);
    return v == null ? fallback : JSON.parse(v);
  } catch (e) {
    return fallback;
  }
}

async function aiFileKvPut(env, key, value) {
  if (!env.BX_PREFS) return;
  try { await env.BX_PREFS.put(key, JSON.stringify(value)); } catch (e) {}
}

// The categories the AI may use: spending only.
function aiFileAllowed(categories) {
  return categories.filter((c) => c && c.name && !c.income && !c.internal && !isIncomeCat(c.name, c.group));
}

// The last run's outcome, shown on Settings (More -> Settings -> AI filing). "recent" (the
// two-minute pause) is not saved, so the status keeps the last run that actually looked.
const AI_FILE_STATUS_KEY = "ai_file_status";

async function postAiFile(req, env) {
  const res = await aiFileRun(req, env);
  try {
    const body = await res.clone().json();
    if (res.ok && body && body.reason !== "recent") {
      await aiFileKvPut(env, AI_FILE_STATUS_KEY, {
        at: isoNow(),
        filed: Number(body.filed) || 0,
        unsure: Number(body.unsure) || 0,
        reason: typeof body.reason === "string" ? body.reason.slice(0, 40) : "ran",
      });
    }
  } catch (e) {}
  return res;
}

// Charges auto-filing is waiting on: still pending at the bank (it files them once they post).
async function aiFileWaiting(env) {
  if (!env.DB) return null;
  try {
    const t = await tableInfo(env.DB, "transactions");
    if (!t.has("pending") || !t.has("category") || !t.has("amount")) return null;
    const live = (t.has("removed") ? " AND COALESCE(removed, 0) = 0" : "") + (t.has("archived") ? " AND COALESCE(archived, 0) = 0" : "");
    const row = await dbFirst(env.DB, "SELECT COUNT(*) AS n FROM transactions WHERE TRIM(COALESCE(category, '')) = '' AND amount > 0 AND COALESCE(pending, 0) = 1" + live);
    return { pending: Number(row && row.n) || 0 };
  } catch (e) {
    return null;
  }
}

async function aiFileRun(req, env) {
  const missing = requireDb(env);
  if (missing) return missing;
  const key = typeof env.ANTHROPIC_API_KEY === "string" ? env.ANTHROPIC_API_KEY.trim() : "";
  // Same engine as Ask (Settings -> AI engine): Claude, or the free model on Cloudflare.
  const eng = chatEngine(env);
  if (eng.missing) return jsonRes({ filed: 0, reason: eng.missing === "ai-key-missing" ? "no-key" : "no-free-model" });
  if (siteSettingsNow().ai_auto_file === false) return jsonRes({ filed: 0, reason: "off" });
  const db = env.DB;
  const schema = await schemaOf(db);
  const t = schema.get("transactions") || new Map();
  for (const c of ["transaction_id", "date", "amount", "category", "category_source", "flagged"]) {
    if (!t.has(c)) return jsonRes({ filed: 0, reason: "missing-column", column: "transactions." + c });
  }
  const now = Date.now();
  const last = Number(await aiFileKv(env, "ai_file_last", 0)) || 0;
  if (now - last < AI_FILE_EVERY_MS) return jsonRes({ filed: 0, reason: "recent" });
  const month = todayET().slice(0, 7);
  if (eng.engine === "claude" && await chatSpent(env, month) >= chatLimitUsd(env)) return jsonRes({ filed: 0, reason: "limit" });
  await aiFileKvPut(env, "ai_file_last", now);

  const categories = await loadCategories(db, []);
  const allowed = aiFileAllowed(categories);
  if (!allowed.length) return jsonRes({ filed: 0, reason: "no-categories" });
  const kind = moneyKindSql(categories, t);
  const unsure = await aiFileKv(env, "ai_file_unsure", []);
  const where = [
    "TRIM(COALESCE(t.category, '')) = ''",
    "t.category_source IS NULL",
    "t.amount > 0",
    "t.date >= ?",
    kind.sql + " = 'spend'",
  ];
  const binds = [AI_HOUSE.start_date || "2000-01-01", ...kind.binds];
  if (t.has("pending")) where.push("COALESCE(t.pending, 0) = 0");
  if (Array.isArray(unsure) && unsure.length) {
    where.push("t.transaction_id NOT IN (SELECT value FROM json_each(?))");
    binds.push(JSON.stringify(unsure));
  }
  const picked = await aiFilingRows(env, { sql: where.join(" AND "), binds });
  if (picked.error) return jsonRes({ filed: 0, reason: picked.error, column: picked.column });
  const rows = (picked.rows || []).slice(0, AI_FILE_MAX);
  if (!rows.length) return jsonRes({ filed: 0, reason: "nothing-new" });

  // Past filings teach the AI this household's habits; its own unconfirmed picks don't count.
  const filed = await aiFilingRows(env);
  const history = aiFilingHistory((filed.rows || []).filter((r) => r.source !== "ai"), AI_HOUSE.start_date);
  const names = allowed.map((c) => c.name);
  const groups = new Map(allowed.map((c) => [c.name, c.group || ""]));
  const data = rows.map((row, i) => {
    const { last_filing, ...input } = aiFilingInput(row, history);
    return { ...input, ...(row.note ? { note: String(row.note).slice(0, 500) } : {}), id: String(i + 1) };
  });
  const system = aiSystemPrompt(names, groups) +
    "\nYou may answer " + AI_FILE_ABSTAIN + " instead of a category when the details do not establish how to file a charge. Do not guess who traveled or what was purchased.";
  const userText = "Transactions to file (JSON):\n" + JSON.stringify(data);
  const answerSchema = aiAnswerSchema([...names, AI_FILE_ABSTAIN]);
  let response, cost = 0;
  if (eng.engine === "free") {
    try { response = await aiRunWorkersAi(env, "free", system, userText, answerSchema); }
    catch (e) { return jsonRes({ filed: 0, reason: e && e.message === "ai-free-limit" ? "free-limit" : "ai-error", message: (e && e.detail) || "" }); }
  } else {
    response = await aiRunClaude(key, AI_TEST_MODELS.haiku.id, system, userText, answerSchema, 4000);
    if (response.error) return jsonRes({ filed: 0, reason: response.error, message: response.message || "" });
    cost = ((response.usage.input_tokens || 0) * AI_TEST_MODELS.haiku.input + (response.usage.output_tokens || 0) * AI_TEST_MODELS.haiku.output) / 1e6;
  }
  await chatAddSpend(env, month, cost);
  const answers = aiParseAnswers(response.text);
  if (!answers) return jsonRes({ filed: 0, reason: "unreadable", message: response.note || "", cost });

  const okNames = new Set(names);
  const byId = new Map(data.map((d, i) => [d.id, rows[i]]));
  const stamp = isoNow();
  const jobs = [];
  const newlyUnsure = [];
  const filedIds = [];
  const answered = new Set();
  for (const a of answers) {
    if (!a || !byId.has(a.id) || answered.has(a.id)) continue;
    answered.add(a.id);
    const row = byId.get(a.id);
    if (a.category === AI_FILE_ABSTAIN || !okNames.has(a.category)) { newlyUnsure.push(row.id); continue; }
    filedIds.push(row.id);
    jobs.push({
      sql: "UPDATE transactions SET category = ?, category_source = 'ai', flagged = 1" + (t.has("updated_at") ? ", updated_at = ?" : "") +
        " WHERE transaction_id = ? AND TRIM(COALESCE(category, '')) = '' AND category_source IS NULL" + (t.has("removed") ? " AND COALESCE(removed, 0) = 0" : ""),
      binds: t.has("updated_at") ? [a.category, stamp, row.id] : [a.category, row.id],
    });
  }
  let changed = 0;
  if (jobs.length) {
    // One by one (at most AI_FILE_MAX), so each row's "only if still empty" check is counted.
    for (const j of jobs) changed += dbChanges(await dbRun(db, j.sql, j.binds));
    await bumpDataVersion(db);
  }
  if (newlyUnsure.length) {
    const list = [...(Array.isArray(unsure) ? unsure : []), ...newlyUnsure].slice(-AI_FILE_UNSURE_MAX);
    await aiFileKvPut(env, "ai_file_unsure", list);
  }
  booksLog({ event: "ai_file", asked: rows.length, filed: changed, unsure: newlyUnsure.length, cost: Math.round(cost * 1e6) / 1e6 });
  return jsonRes({ filed: changed, unsure: newlyUnsure.length, cost, ids: filedIds });
}

// "Looks right" on one or more checked rows: an AI pick becomes the owner's own choice, and a
// flagged row that already has a category leaves Needs attention. Rows with no category are
// never touched (they still need one).
async function postAiFileConfirm(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const ids = body.value && body.value.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || ids.some((id) => !asId(id))) return jsonRes({ error: "bad-input" }, 400);
  const t = await tableInfo(env.DB, "transactions");
  if (!t.has("category_source")) return jsonRes({ error: "missing-column", column: "transactions.category_source" }, 503);
  const res = await dbRun(env.DB,
    "UPDATE transactions SET category_source = CASE WHEN category_source = 'ai' THEN 'user' ELSE category_source END, flagged = 0" + (t.has("updated_at") ? ", updated_at = ?" : "") +
    " WHERE TRIM(COALESCE(category, '')) <> '' AND (category_source = 'ai'" + (t.has("flagged") ? " OR COALESCE(flagged, 0) = 1" : "") + ") AND transaction_id IN (SELECT value FROM json_each(?))",
    t.has("updated_at") ? [isoNow(), JSON.stringify(ids)] : [JSON.stringify(ids)]);
  return jsonRes({ ok: true, changed: dbChanges(res) });
}

// After the owner files a charge: when this merchant now has two or more charges he filed
// the same way and no rule for it yet, offer "Always use this category" (one tap).
async function aiRuleOffer(db, tCols, id, category) {
  if (!tCols.has("category_source")) return null;
  const row = await dbFirst(db, "SELECT " + (tCols.has("merchant_name") ? "merchant_name" : "NULL AS merchant_name") + ", " + (tCols.has("name") ? "name" : "NULL AS name") + " FROM transactions WHERE transaction_id = ?", [id]);
  const merchant = merchantOf(row || {});
  if (!merchant) return null;
  const field = row.merchant_name ? "merchant_name" : "name";
  if (!tCols.has(field)) return null;
  const same = await dbFirst(db,
    "SELECT COUNT(*) AS n FROM transactions WHERE " + field + " = ? AND category = ? AND category_source = 'user'" + (tCols.has("removed") ? " AND COALESCE(removed, 0) = 0" : ""),
    [merchant, category]);
  if (!same || Number(same.n) < 2) return null;
  const rCols = await tableInfo(db, "rules");
  if (rCols.has("pattern")) {
    const rule = await dbFirst(db, "SELECT id FROM rules WHERE lower(pattern) = lower(?) LIMIT 1", [merchant]);
    if (rule) return null;
  }
  return { merchant, category, count: Number(same.n) };
}
