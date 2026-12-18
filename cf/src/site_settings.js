// Settings (More -> Settings): the household's own details, so the app isn't tied to one
// family. Stored as one JSON value in KV (BX_PREFS, key "site_settings"); no database change.
// Every setting has a neutral default until the household fills in Settings.
//
// Spliced into the Worker after ai_file.js (see cf/build.py). handleBooks calls
// loadSiteSettings() before each request; it refreshes AI_HOUSE (ai_test.js) and
// ACCOUNT_NICKNAMES (books_api.js), which the rest of the code reads.

const SITE_SETTINGS_KEY = "site_settings";
const SITE_SETTINGS_TTL_MS = 10 * 1000;
const SITE_DEFAULTS = {
  start_date: AI_HOUSE_DEFAULT.start_date || "2000-01-01",
  start_name: "the start",
  income_sources: ["Paycheck", "Interest", "Gifts", "Other"],
  account_nicknames: ACCOUNT_NICKNAMES_DEFAULT,
  trips: AI_HOUSE_DEFAULT.trips || [],
  conventions: AI_HOUSE_DEFAULT.conventions || [],
  ai_monthly_limit_usd: null, // null: the Worker variable AI_CHAT_MONTHLY_LIMIT_USD, else $1
  ai_auto_file: true,
  trip_mode: false, // Settings -> Trips: the home page opens /budget/trip first
  ai_engine: "auto", // Ask: "auto" (Claude when a key is set, else free), "claude" or "free"
};
// Cached per KV binding (one per install), for SITE_SETTINGS_TTL_MS.
const siteSettingsCaches = new WeakMap();
let siteSettingsCurrent = null;

function siteSettingsMerge(saved) {
  const s = saved && typeof saved === "object" ? saved : {};
  const out = { ...SITE_DEFAULTS };
  for (const k of Object.keys(SITE_DEFAULTS)) if (s[k] !== undefined) out[k] = s[k];
  return out;
}

function siteSettingsApply(s) {
  AI_HOUSE = { ...AI_HOUSE_DEFAULT, start_date: s.start_date, trips: s.trips, conventions: s.conventions };
  ACCOUNT_NICKNAMES = s.account_nicknames || {};
}

async function loadSiteSettings(env) {
  const kv = env.BX_PREFS;
  const hit = kv && siteSettingsCaches.get(kv);
  let value;
  if (hit && Date.now() - hit.at < SITE_SETTINGS_TTL_MS) value = hit.value;
  else {
    let saved = null;
    if (kv) {
      try { saved = JSON.parse((await kv.get(SITE_SETTINGS_KEY)) || "null"); } catch (e) { saved = null; }
    }
    value = siteSettingsMerge(saved);
    if (kv) siteSettingsCaches.set(kv, { at: Date.now(), value });
  }
  siteSettingsCurrent = value;
  siteSettingsApply(value);
  return value;
}

function siteSettingsNow() {
  return siteSettingsCurrent || SITE_DEFAULTS;
}

// Checks a submitted settings object. Returns { value } or { error, field }.
function siteSettingsValidate(input) {
  const v = input && typeof input === "object" ? input : null;
  if (!v) return { error: "bad-input" };
  const out = {};
  const text = (x, max) => (typeof x === "string" ? x.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
  if (!isoDate(String(v.start_date || ""))) return { error: "bad-setting", field: "start_date" };
  out.start_date = String(v.start_date);
  out.start_name = text(v.start_name, 40);
  if (!out.start_name) return { error: "bad-setting", field: "start_name" };
  if (!Array.isArray(v.income_sources) || v.income_sources.length > 30) return { error: "bad-setting", field: "income_sources" };
  out.income_sources = [...new Set(v.income_sources.map((x) => text(x, 40)).filter(Boolean))];
  if (!v.account_nicknames || typeof v.account_nicknames !== "object" || Array.isArray(v.account_nicknames)) return { error: "bad-setting", field: "account_nicknames" };
  out.account_nicknames = {};
  const entries = Object.entries(v.account_nicknames);
  if (entries.length > 60) return { error: "bad-setting", field: "account_nicknames" };
  for (const [k, n] of entries) {
    const key = text(k, 40);
    const nick = text(n, 40);
    if (key && nick) out.account_nicknames[key] = nick;
  }
  if (!Array.isArray(v.trips) || v.trips.length > 20) return { error: "bad-setting", field: "trips" };
  out.trips = [];
  for (const t of v.trips) {
    const category = text(t && t.category, 120);
    const from = String((t && t.from) || ""), to = String((t && t.to) || "");
    if (!category && !from && !to) continue;
    if (!category || !isoDate(from) || !isoDate(to) || from > to) return { error: "bad-setting", field: "trips" };
    // Local currency (Trip Mode). Pesos when unset; only saved when it is something else, so a
    // pesos trip is stored exactly as before.
    const currency = t && t.currency != null && t.currency !== "" ? String(t.currency).toUpperCase() : "COP";
    if (!TRIP_LOCAL_CURRENCIES.includes(currency)) return { error: "bad-setting", field: "trips" };
    out.trips.push(currency === "COP" ? { category, from, to } : { category, from, to, currency });
  }
  if (!Array.isArray(v.conventions) || v.conventions.length > 40) return { error: "bad-setting", field: "conventions" };
  out.conventions = v.conventions.map((x) => text(x, 500)).filter(Boolean);
  if (v.ai_monthly_limit_usd === null || v.ai_monthly_limit_usd === "" || v.ai_monthly_limit_usd === undefined) out.ai_monthly_limit_usd = null;
  else {
    const n = Number(v.ai_monthly_limit_usd);
    if (!Number.isFinite(n) || n < 0 || n > 100) return { error: "bad-setting", field: "ai_monthly_limit_usd" };
    out.ai_monthly_limit_usd = Math.round(n * 100) / 100;
  }
  out.ai_auto_file = v.ai_auto_file !== false;
  out.trip_mode = v.trip_mode === true;
  out.ai_engine = v.ai_engine == null || v.ai_engine === "" ? "auto" : v.ai_engine;
  if (!["auto", "claude", "free"].includes(out.ai_engine)) return { error: "bad-setting", field: "ai_engine" };
  return { value: out };
}

async function getSiteSettings(req, env) {
  const s = await loadSiteSettings(env);
  const eng = chatEngine(env);
  const ai_file = {
    on: s.ai_auto_file !== false,
    ready: !eng.missing,
    engine: eng.engine || null,
    last: await aiFileKv(env, AI_FILE_STATUS_KEY, null),
    waiting: await aiFileWaiting(env),
  };
  return jsonRes({ settings: s, defaults: SITE_DEFAULTS, ai_limit_from_worker: chatLimitFromEnv(env), ai_file });
}

async function postSiteSettings(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  if (!env.BX_PREFS) return jsonRes({ error: "prefs-unbound" }, 503);
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, body.error === "too-large" ? 413 : 400);
  const checked = siteSettingsValidate(body.value && body.value.settings);
  if (checked.error) return jsonRes(checked, 400);
  await env.BX_PREFS.put(SITE_SETTINGS_KEY, JSON.stringify(checked.value));
  const value = siteSettingsMerge(checked.value);
  siteSettingsCaches.set(env.BX_PREFS, { at: Date.now(), value });
  siteSettingsCurrent = value;
  siteSettingsApply(value);
  // Start date, nicknames and trips change what pages show: make cached pages refresh.
  if (env.DB) { try { await bumpDataVersion(env.DB); } catch (e) {} }
  return jsonRes({ ok: true, settings: value });
}

// Add just the selected source to the household settings. Repeating the action
// reuses its saved spelling, including when the transaction save is retried.
async function addIncomeSource(req, env) {
  if (!env.BX_PREFS) return jsonRes({ error: "source-storage-unavailable" }, 503);
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, 400);
  const name = asText(body.value?.name, 40);
  if (!name || /[\u0000-\u001f\u007f]/.test(name)) return jsonRes({ error: "invalid-source-name" }, 400);
  const saved = JSON.parse(await env.BX_PREFS.get(SITE_SETTINGS_KEY) || "null");
  const settings = siteSettingsMerge(saved);
  const existing = settings.income_sources.find(x => x.toLowerCase() === name.toLowerCase());
  if (!existing) {
    if (settings.income_sources.length >= 30) return jsonRes({ error: "income-source-limit" }, 400);
    settings.income_sources = [...settings.income_sources, name];
    await env.BX_PREFS.put(SITE_SETTINGS_KEY, JSON.stringify({ ...saved, income_sources: settings.income_sources }));
  }
  siteSettingsCaches.set(env.BX_PREFS, { at: Date.now(), value: settings });
  return jsonRes({ name: existing || name, settings });
}

// Ask's engine switcher: saves only ai_engine, keeping every other setting as saved.
async function postAiEngine(req, env) {
  const again = await requireBooksUser(req, env);
  if (!again.ok) return again.res;
  if (!env.BX_PREFS) return jsonRes({ error: "prefs-unbound" }, 503);
  const body = await readJsonBody(req);
  if (body.error) return jsonRes({ error: body.error }, 400);
  const engine = body.value && body.value.engine;
  if (!["auto", "claude", "free"].includes(engine)) return jsonRes({ error: "bad-setting", field: "ai_engine" }, 400);
  let saved = null;
  try { saved = JSON.parse((await env.BX_PREFS.get(SITE_SETTINGS_KEY)) || "null"); } catch (e) { saved = null; }
  const next = { ...(saved && typeof saved === "object" ? saved : {}), ai_engine: engine };
  await env.BX_PREFS.put(SITE_SETTINGS_KEY, JSON.stringify(next));
  const value = siteSettingsMerge(next);
  siteSettingsCaches.set(env.BX_PREFS, { at: Date.now(), value });
  siteSettingsCurrent = value;
  siteSettingsApply(value);
  return jsonRes({ ok: true, ai_engine: engine });
}
