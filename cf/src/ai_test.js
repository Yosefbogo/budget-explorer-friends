// AI categorizing test (More → AI test). Asks AI models to file
// transactions the owner already filed, without showing them his answer, and
// reports how often each matched him. Read-only: nothing in D1 is changed.
// Spliced into the Worker after books_api.js (see cf/build.py), so it uses that
// file's helpers. The Claude models need the Worker secret ANTHROPIC_API_KEY; the
// free model runs on Cloudflare Workers AI through the AI binding in wrangler.toml.
//
// The Anthropic SDK is loaded with a dynamic import, so it is only evaluated when
// this test runs. A problem with it can never take down the rest of the site.

const AI_TEST_MAX = 200;     // transactions in one test
// Transactions per request. Free models are slower, so they get smaller steps: one
// long request from a phone can be cut off before it finishes.
const AI_TEST_BATCH = 25;
const AI_TEST_BATCH_FREE = 10;
// Time limits for one free-model step: per model tried, and for the whole request.
const FREE_CALL_MS = 60000;
const FREE_REQUEST_MS = 85000;
// Household facts for the AI: start date, trip windows, the owner's filing
// conventions and merchant hints. Source: cf/src/ai_house_rules.json, inserted by
// cf/build.py.
const AI_HOUSE_DEFAULT = __AI_HOUSE_RULES_JSON__;
// Replaced on each request by the saved Settings (start date, trips, conventions); see site_settings.js.
let AI_HOUSE = AI_HOUSE_DEFAULT;

const AI_TEST_MODELS = {
  // No AI at all: the category this merchant was filed under the last time before
  // this charge. Free and instant; the score shows what an AI adds on top of it.
  last: { provider: "baseline", id: "", label: "Same as last time (no AI)", input: 0, output: 0, batch: AI_TEST_MAX },
  // Free: an open model run by Cloudflare, chosen from FREE_MODEL_CANDIDATES at run
  // time. It uses Cloudflare's daily free Workers AI allowance, so no per-token price.
  free: { provider: "workers-ai", id: "", label: "Free model (on Cloudflare)", input: 0, output: 0, batch: AI_TEST_BATCH_FREE },
  // Prices per million tokens (input / output), Claude API list prices as of
  // 2026-11. Haiku's price is for prompts of 100K tokens or fewer, which these are.
  haiku: { provider: "anthropic", id: "claude-haiku-5-5", label: "Claude Haiku 5.5", input: 0.10, output: 0.50, batch: AI_TEST_BATCH },
  opus: { provider: "anthropic", id: "claude-opus-5-5", label: "Claude Opus 5.5", input: 4, output: 20, batch: AI_TEST_BATCH },
};

// Free models to try, in order. Cloudflare retires Workers AI models often (the first
// choice, DeepSeek V4 Flash, was retired on 2026-11-20 while it was still listed in
// @cloudflare/workers-types), so the test uses the first one Cloudflare accepts and
// reports which one ran. Ids and input shapes from @cloudflare/workers-types
// 5.20261125: OpenAI-style chat input with response_format json_schema; `effort` is
// each model's lowest documented reasoning_effort (left out where it has none).
const FREE_MODEL_CANDIDATES = [
  { id: "@cf/zai-org/glm-5.3-flash", label: "GLM 5.3 Flash", effort: "low" },
  { id: "@cf/qwen/qwen3.8-27b", label: "Qwen 3.8 27B", effort: "low" },
  { id: "@cf/google/gemma-4-26b-a4b-it", label: "Gemma 4 26B" },
  { id: "@cf/deepseek-ai/deepseek-v4-pro-0813", label: "DeepSeek V4 Pro", effort: "low" },
  { id: "@cf/zai-org/glm-5.3", label: "GLM 5.3", effort: "low" },
  { id: "@cf/moonshotai/kimi-k2.6", label: "Kimi K2.6", effort: "none" },
  // Older model with its own JSON mode: json_schema is the schema itself.
  { id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", label: "Llama 3.3 70B", legacyJson: true },
];
// The model that last worked in this Worker instance, so later batches of the same
// test don't retry retired models.
let freeModelIndex = 0;

function aiTestAvailability(env) {
  return {
    anthropic: typeof env.ANTHROPIC_API_KEY === "string" && !!env.ANTHROPIC_API_KEY.trim(),
    free: !!(env.AI && typeof env.AI.run === "function"),
    last: true,
  };
}

// Reads {"answers":[...]} from a model's text. Open models sometimes wrap JSON in
// prose or code fences even when asked not to, so fall back to the outermost braces.
function aiParseAnswers(text) {
  const raw = String(text || "");
  for (const candidate of [raw, raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && Array.isArray(parsed.answers)) return parsed.answers;
    } catch (e) {}
  }
  return null;
}

// Free model through Workers AI. Tries FREE_MODEL_CANDIDATES from the last one that
// worked; moves on when Cloudflare rejects a model (retired, missing, or not accepting
// this request), but stops at once if the daily free allowance is used up.
// Returns { text, usage, note, model } or throws a coded error.
async function aiRunWorkersAi(env, which, system, user, schema) {
  const messages = [{ role: "system", content: system + "\n\nReply with only the JSON object, no other text." }, { role: "user", content: user }];
  const failures = [];
  // Tests shorten the limits with AI_TEST_CALL_MS / AI_TEST_REQUEST_MS; production uses the defaults.
  const callMs = Number(env.AI_TEST_CALL_MS) || FREE_CALL_MS;
  const requestMs = Number(env.AI_TEST_REQUEST_MS) || FREE_REQUEST_MS;
  const deadline = Date.now() + requestMs;
  for (let i = freeModelIndex; i < FREE_MODEL_CANDIDATES.length; i++) {
    const cand = FREE_MODEL_CANDIDATES[i];
    const left = deadline - Date.now();
    if (left < Math.min(15000, requestMs / 4)) {
      failures.push("stopped trying: the free models are answering too slowly right now");
      break;
    }
    const inputs = cand.legacyJson
      ? { messages, response_format: { type: "json_schema", json_schema: schema }, max_tokens: 6000 }
      : { messages, response_format: { type: "json_schema", json_schema: { name: "answers", schema, strict: true } }, max_tokens: 6000, ...(cand.effort ? { reasoning_effort: cand.effort } : {}) };
    let out;
    let timer;
    try {
      out = await Promise.race([
        env.AI.run(cand.id, inputs),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { slow: true })), Math.min(callMs, left)); }),
      ]);
    } catch (e) {
      if (e && e.slow) {
        // Too slow for a phone to wait on: try the next model, and don't remember this one.
        failures.push(cand.label + ": no answer within " + Math.round(Math.min(callMs, left) / 1000) + " seconds");
        continue;
      }
      const msg = String(e && e.message || e || "").slice(0, 300);
      // Cloudflare's wording for an exhausted free allowance isn't documented here, so
      // match the usual words; any other rejection moves on to the next model.
      if (/neuron|quota|allocation|daily limit|exceeded|capacity/i.test(msg) && !/deprecat/i.test(msg)) {
        const err = new Error("ai-free-limit");
        err.detail = "Cloudflare Workers AI: " + msg;
        throw err;
      }
      failures.push(cand.label + ": " + msg);
      continue;
    } finally {
      clearTimeout(timer);
    }
    freeModelIndex = i;
    const choice = out && Array.isArray(out.choices) ? out.choices[0] : null;
    const content = choice && choice.message ? choice.message.content : (out && out.response);
    const text = typeof content === "string" ? content : JSON.stringify(content || "");
    const u = (out && out.usage) || {};
    return {
      text,
      model: cand,
      usage: { input_tokens: u.prompt_tokens || 0, output_tokens: u.completion_tokens || 0 },
      note: choice && choice.finish_reason === "length" ? "The model ran out of room before answering this batch." : "",
    };
  }
  freeModelIndex = 0;
  const err = new Error("ai-error");
  err.detail = "No free model answered this step. " + failures.join(" | ").slice(0, 900);
  throw err;
}

function aiMerchantKey(s) {
  return String(s || "").toLowerCase().replace(/[#*].*$/, "").replace(/\d{3,}/g, "").replace(/\s+/g, " ").trim();
}

// The test set: the newest transactions the owner filed himself (the hard cases
// rules did not catch), topped up with rule-filed ones if there are fewer than 200.
// Each item also carries how the same merchant was filed BEFORE that date, which is
// what the model would know in real use. The item's own answer is never included.
async function aiFilingRows(env, selection) {
  const db = env.DB;
  const schema = await schemaOf(db);
  const t = schema.get("transactions") || new Map();
  const a = schema.get("accounts") || new Map();
  for (const c of ["transaction_id", "date", "amount", "category"]) {
    if (!t.has(c)) return { error: "missing-column", column: "transactions." + c };
  }
  const col = (name) => (t.has(name) ? "t." + name : "NULL");
  const joined = a.has("account_id") && t.has("account_id");
  const filter = selection || { sql: "TRIM(COALESCE(t.category, '')) <> ''", binds: [] };
  const counted = await countedParts(db, schema, "", t, a);
  const rows = await dbAll(db,
    "SELECT t.transaction_id AS id, t.date AS date, t.amount AS amount, " + col("merchant_name") + " AS merchant_name, " +
    (selection ? col("note") : "NULL") + " AS note, " + col("name") + " AS name, t.category AS category, " + col("category_source") + " AS source, " + col("plaid_category") + " AS plaid_category, " +
    col("pending") + " AS pending, " + col("flagged") + " AS flagged, " + (joined && a.has("name") ? "a.name" : "NULL") + " AS account_name" +
    " FROM transactions t" + (joined ? " LEFT JOIN accounts a ON a.account_id = t.account_id" : "") +
    " WHERE (" + filter.sql + ")" + (counted.length ? " AND " + counted.join(" AND ") : "") +
    " ORDER BY t.date DESC, t.transaction_id DESC", filter.binds);
  return { rows };
}

async function aiTestSet(env) {
  const { rows, error, column } = await aiFilingRows(env);
  if (error) return { error, column };
  const db = env.DB;

  // Only charges from the budget start date on: earlier rows were often
  // filed as "Transfer" just to keep them out of the budget, which isn't a real answer.
  const start = AI_HOUSE.start_date || "";
  // The AI's own unconfirmed picks (source "ai") are neither answers nor history.
  const posted = rows.filter((r) => !r.pending && r.source !== "ai" && (!start || r.date >= start));
  const mine = posted.filter((r) => r.source === "user");
  const byRule = posted.filter((r) => r.source !== "user");
  const chosen = mine.slice(0, AI_TEST_MAX);
  if (chosen.length < AI_TEST_MAX) chosen.push(...byRule.slice(0, AI_TEST_MAX - chosen.length));
  chosen.sort((x, y) => String(y.date).localeCompare(String(x.date)) || String(y.id).localeCompare(String(x.id)));
  const history = aiFilingHistory(rows.filter((r) => r.source !== "ai"), start);
  const items = chosen.map((r) => ({
    ...aiFilingInput(r, history), actual: r.category, source: r.source === "user" ? "you" : "rule",
  }));
  const categories = await loadCategories(db, []);
  const names = [...new Set([...categories.map((c) => c.name), ...items.map((i) => i.actual)])].sort((x, y) => x.localeCompare(y));
  const groups = new Map(categories.map((c) => [c.name, c.group || ""]));
  return { items, categories: names, groups, counts: { you: mine.length, rule: byRule.length } };
}

function aiFilingHistory(rows, start) {
  // Past filings per merchant, oldest first, for the "before this date" lookup.
  const history = new Map();
  for (const r of rows.slice().reverse()) {
    if (start && r.date < start) continue;
    const key = aiMerchantKey(merchantOf(r));
    if (!key) continue;
    if (!history.has(key)) history.set(key, []);
    history.get(key).push({ date: r.date, id: r.id, category: r.category });
  }
  return history;
}

function aiFilingInput(r, history) {
  const trips = AI_HOUSE.trips || [];
  const counts = new Map();
  let lastFiling = null;
  for (const h of history.get(aiMerchantKey(merchantOf(r))) || []) {
    if (h.id === r.id || !(h.date < r.date)) continue;
    counts.set(h.category, (counts.get(h.category) || 0) + 1);
    lastFiling = h.category; // history is oldest first, so this ends as the latest
  }
  const trip = trips.find((t) => r.date >= t.from && r.date <= t.to);
  return {
    id: r.id,
    date: r.date,
    merchant: merchantOf(r),
    bank_text: r.name || "",
    amount: r.amount == null ? null : Number(r.amount),
    account: r.account_name || "",
    plaid_category: r.plaid_category || "",
    past_filings: [...counts].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([category, times]) => ({ category, times })),
    ...(trip ? { during_trip: trip.category } : {}),
    last_filing: lastFiling,
  };
}

function aiSystemPrompt(categories, groups) {
  const list = categories.map((n) => "- " + n + (groups.get(n) ? " (group: " + groups.get(n) + ")" : "")).join("\n");
  const allowed = new Set(categories);
  const trips = (AI_HOUSE.trips || []).filter((t) => allowed.has(t.category)).map((t) => "- " + t.category + ": " + t.from + " to " + t.to);
  const hints = (AI_HOUSE.merchant_hints || []).filter((h) => allowed.has(h.category)).map((h) => "- " + h.match + " -> " + h.category);
  const house = [
    "",
    "This household's own filing conventions (follow these over general habits):",
    ...(AI_HOUSE.conventions || []).map((c) => "- " + c),
    ...(trips.length ? ["", "Trip windows (a transaction with during_trip set falls inside one; file spending then as the trip unless it plainly belongs elsewhere):", ...trips] : []),
    ...(hints.length ? ["", "Known merchants (case-insensitive text patterns from the household's old rules):", ...hints] : []),
  ];
  return [
    "You file bank transactions into one household's budget categories.",
    "For each transaction, choose the single best category from the allowed list below.",
    "Use the merchant, the bank's text, the amount (positive = money out, negative = money in), the account, and Plaid's own category guess.",
    "past_filings shows how this household filed the same merchant before. Use it when earlier purchases appear similar. Follow the household conventions and the details of this purchase when the merchant is used for different things.",
    "Money coming in is usually income, a refund (file a refund in the category of what was refunded), or a transfer. Card payments and moves between the household's own accounts are transfers.",
    "Answer exactly once for every transaction id you are given; never skip one.",
    ...house,
    "",
    "Allowed categories:",
    list,
  ].join("\n");
}

async function getAiTest(req, env) {
  // The test size lets the page show "step 1 of N" before the first answer arrives.
  let total = null;
  if (env.DB && typeof env.DB.prepare === "function") {
    try {
      const set = await aiTestSet(env);
      if (!set.error) total = set.items.length;
    } catch (e) {}
  }
  return jsonRes({
    available: aiTestAvailability(env),
    models: Object.fromEntries(Object.entries(AI_TEST_MODELS).map(([k, m]) => [k, { label: m.label, free: m.provider !== "anthropic", batch: m.batch || AI_TEST_BATCH }])),
    total,
    from: AI_HOUSE.start_date || null,
  });
}

function aiAnswerSchema(categories) {
  return {
    type: "object",
    properties: {
      answers: {
        type: "array",
        items: {
          type: "object",
          properties: { id: { type: "string" }, category: { type: "string", enum: categories } },
          required: ["id", "category"],
          additionalProperties: false,
        },
      },
    },
    required: ["answers"],
    additionalProperties: false,
  };
}

async function aiRunClaude(key, model, system, user, schema, maxTokens = 16000) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic({ apiKey: key, maxRetries: 2, timeout: 30000 });
  let response;
  try {
    response = await client.messages.create({
      model,
      max_tokens: maxTokens,
      output_config: { effort: "medium", format: { type: "json_schema", schema } },
      system,
      messages: [{ role: "user", content: user }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      return { error: "ai-key-invalid", status: 502 };
    }
    if (e instanceof Anthropic.RateLimitError) return { error: "ai-rate-limited", status: 429 };
    if (e instanceof Anthropic.APIError) return { error: "ai-error", status: 502, message: "Anthropic API " + (e.status || "") + ": " + String(e.message || "").slice(0, 300) };
    throw e;
  }
  const usage = { input_tokens: response.usage?.input_tokens || 0, output_tokens: response.usage?.output_tokens || 0 };
  if (response.stop_reason === "refusal") return { text: "", usage, note: "The model declined this batch." };
  if (response.stop_reason === "max_tokens") return { text: "", usage, note: "The model ran out of room before answering this batch." };
  return { text: response.content.filter((b) => b.type === "text").map((b) => b.text).join(""), usage, note: "" };
}

async function postTransactionSuggestions(req, env, email) {
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const ids = body.value?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 10 || ids.some((id) => !asId(id))) {
    return jsonRes({ error: "bad-input" }, 400);
  }
  const key = typeof env.ANTHROPIC_API_KEY === "string" ? env.ANTHROPIC_API_KEY.trim() : "";
  if (!key) return jsonRes({ error: "ai-key-missing" }, 503);
  const db = env.DB;
  const schema = await schemaOf(db);
  const t = schema.get("transactions");
  const queue = attentionFilter(t, await loadSkips(env, email));
  const selected = await aiFilingRows(env, {
    sql: ["t.transaction_id IN (SELECT value FROM json_each(?))", queue.sql].join(" AND "),
    binds: [JSON.stringify(ids), ...queue.binds],
  });
  if (selected.error) return jsonRes({ error: selected.error, column: selected.column }, 503);
  if (!selected.rows.length) return jsonRes({ suggestions: {} });
  const [filed, categories] = await Promise.all([aiFilingRows(env), loadCategories(db, [])]);
  const names = categories.map((c) => c.name);
  if (!names.length) return jsonRes({ error: "ai-no-categories" }, 503);
  const allowed = new Set(names);
  const groups = new Map(categories.map((c) => [c.name, c.group || ""]));
  const history = aiFilingHistory((filed.rows || []).filter((r) => r.source !== "ai"), AI_HOUSE.start_date);
  const data = selected.rows.map((row, i) => {
    const { last_filing, ...input } = aiFilingInput(row, history);
    return { ...input, ...(row.note ? { note: String(row.note).slice(0, 500) } : {}), id: String(i + 1) };
  });
  const abstain = "__needs_details__";
  const system = aiSystemPrompt(names, groups) +
    "\nFor this review, you may answer " + abstain + " instead of a category when the available details do not establish how to file a charge. Do not guess who traveled or what was purchased.";
  const user = "Transactions to file (JSON):\n" + JSON.stringify(data);
  const response = await aiRunClaude(key, AI_TEST_MODELS.haiku.id, system, user, aiAnswerSchema([...names, abstain]), 4000);
  if (response.error) return jsonRes({ error: response.error, message: response.message }, response.status);
  const answers = aiParseAnswers(response.text);
  if (!answers) return jsonRes({ error: "ai-error", message: response.note || "The suggestions could not be read." }, 502);
  const byId = new Map(data.map((row, i) => [row.id, selected.rows[i]]));
  const suggestions = Object.fromEntries(answers
    .filter((answer) => answer && byId.has(answer.id) && allowed.has(answer.category))
    .map((answer) => {
      const row = byId.get(answer.id);
      return [row.id, { category: answer.category, expected: { category: row.category || "", flagged: !!row.flagged } }];
    }));
  return jsonRes({ suggestions });
}

async function postAiTest(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  const missing = requireDb(env);
  if (missing) return missing;
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const which = AI_TEST_MODELS[body.value.model];
  const batch = Number(body.value.batch);
  if (!which || !Number.isInteger(batch) || batch < 0) return jsonRes({ error: "bad-input" }, 400);
  const key = typeof env.ANTHROPIC_API_KEY === "string" ? env.ANTHROPIC_API_KEY.trim() : "";
  if (which.provider === "anthropic" && !key) return jsonRes({ error: "ai-key-missing" }, 503);
  if (which.provider === "workers-ai" && !aiTestAvailability(env).free) return jsonRes({ error: "ai-free-unbound" }, 503);

  const set = await aiTestSet(env);
  if (set.error) return jsonRes(set, 503);
  const size = which.batch || AI_TEST_BATCH;
  const batches = Math.ceil(set.items.length / size);
  if (!set.items.length) return jsonRes({ error: "ai-test-empty" }, 400);
  if (batch >= batches) return jsonRes({ error: "bad-input" }, 400);
  const slice = set.items.slice(batch * size, (batch + 1) * size);
  const input = slice.map(({ actual, source, last_filing, ...rest }) => rest);

  const schema = aiAnswerSchema(set.categories);
  const system = aiSystemPrompt(set.categories, set.groups);
  const user = "Transactions to file (JSON):\n" + JSON.stringify(input);
  let text = "";
  let usage = { input_tokens: 0, output_tokens: 0 };
  let note = "";
  let label = which.label;
  if (which.provider === "baseline") {
    const picks = new Map(slice.filter((i) => i.last_filing).map((i) => [i.id, i.last_filing]));
    return jsonRes({
      model: body.value.model, model_label: which.label, free: true, baseline: true, batch, batches, total: set.items.length,
      counts: set.counts, note: "", usage: { input_tokens: 0, output_tokens: 0 }, cost: 0,
      items: slice.map((i) => ({ id: i.id, date: i.date, merchant: i.merchant, amount: i.amount, actual: i.actual, source: i.source, predicted: picks.get(i.id) || null })),
    });
  }
  if (which.provider === "workers-ai") {
    try {
      const r = await aiRunWorkersAi(env, which, system, user, schema);
      text = r.text; usage = r.usage; note = r.note;
      label = r.model.label + " (free, on Cloudflare)";
    } catch (e) {
      return jsonRes({ error: e.message === "ai-free-limit" ? "ai-free-limit" : "ai-error", message: e.detail || "" }, e.message === "ai-free-limit" ? 429 : 502);
    }
  } else {
    const r = await aiRunClaude(key, which.id, system, user, schema);
    if (r.error) return jsonRes({ error: r.error, message: r.message }, r.status);
    text = r.text; usage = r.usage; note = r.note;
  }
  const cost = (usage.input_tokens * which.input + usage.output_tokens * which.output) / 1e6;
  const picks = new Map();
  if (text) {
    const answers = aiParseAnswers(text);
    if (!answers) note = note || "The model's answer could not be read.";
    for (const ans of answers || []) {
      if (ans && typeof ans.id === "string" && set.categories.includes(ans.category)) picks.set(ans.id, ans.category);
    }
  }
  return jsonRes({
    model: body.value.model,
    model_label: label,
    free: which.provider === "workers-ai",
    batch,
    batches,
    total: set.items.length,
    counts: set.counts,
    note,
    usage,
    cost,
    items: slice.map((i) => ({
      id: i.id, date: i.date, merchant: i.merchant, amount: i.amount, actual: i.actual, source: i.source,
      predicted: picks.get(i.id) || null,
    })),
  });
}
