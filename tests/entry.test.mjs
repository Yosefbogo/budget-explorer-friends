// The one-Worker entry (worker/entry.js): the website reaches the bank sync in-process,
// Plaid gets this site's own webhook URL and the single PLAID_SECRET, and sign-in fails
// closed until TEAM_DOMAIN and POLICY_AUD are set. Invented data only; no network.
// Run: node --import ./bot/tests/register-workers-stub.js tests/entry.test.mjs (after npm run build)
import { createSign, generateKeyPairSync } from "node:crypto";
import { registerHooks } from "node:module";
import { openTestDb } from "../bot/tests/d1-shim.js";

// The built website and the entry are ES modules in folders Node treats as CommonJS.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith("/cf/deploy/worker.js") || url.endsWith("/worker/entry.js")) return nextLoad(url, { ...context, format: "module" });
    return nextLoad(url, context);
  },
});

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-kid", alg: "RS256", use: "sig" };
const plaidCalls = [];
globalThis.fetch = async (url, init) => {
  const u = String(url instanceof Request ? url.url : url);
  if (u.includes("/cdn-cgi/access/certs")) return Response.json({ keys: [jwk] });
  if (u.endsWith("/link/token/create")) {
    plaidCalls.push({ url: u, body: JSON.parse(init.body) });
    return Response.json({ link_token: "link-test-token" });
  }
  if (u.endsWith("/item/public_token/exchange")) return Response.json({ access_token: "access-sandbox-not-real", item_id: "item-test-1" });
  if (u.includes("plaid.com/")) return Response.json({ error_code: "TEST_STOP", error_message: "stop here" }, { status: 400 });
  throw new Error("unexpected fetch " + u);
};
const { default: app } = await import("../worker/entry.js");

const failures = [];
function check(name, cond, detail) {
  if (cond) console.log("ok ", name);
  else { console.error("FAIL", name, detail === undefined ? "" : detail); failures.push(name); }
}
function signJwt(claims) {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-kid", typ: "JWT" })).toString("base64url");
  const b = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const s = createSign("RSA-SHA256"); s.update(h + "." + b); s.end();
  return h + "." + b + "." + s.sign(privateKey).toString("base64url");
}
function kv() {
  const m = new Map();
  return { async get(k, o) { const v = m.has(k) ? m.get(k) : null; return v && o && o.type === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, String(v)); }, async delete(k) { m.delete(k); } };
}
const ctx = { waitUntil() {}, passThroughOnException() {} };
const SITE = "https://budget.example.workers.dev";
const TOKEN = signJwt({ iss: "https://example.cloudflareaccess.com", aud: "aud-test", exp: Math.floor(Date.now() / 1000) + 3600, email: "owner@example.com" });
const base = () => ({ DB: openTestDb(), BX_PREFS: kv(), PLAID_CLIENT_ID: "client-test", PLAID_SECRET: "secret-test-not-real" });
const env = { ...base(), TEAM_DOMAIN: "example.cloudflareaccess.com", POLICY_AUD: "aud-test" };
const call = (path, e, init = {}) => app.fetch(new Request(SITE + path, { ...init, headers: { "Cf-Access-Jwt-Assertion": TOKEN, ...(init.headers || {}) } }), e, ctx);

const locked = await call("/", base());
check("without TEAM_DOMAIN / POLICY_AUD the site is locked", locked.status === 403 && (await locked.text()).includes("not-configured"));

const banks = await call("/api/books/banks", env);
const banksBody = await banks.json();
check("the website lists banks through the in-process bank sync", banks.status === 200 && Array.isArray(banksBody.items || banksBody.banks || banksBody), JSON.stringify(banksBody).slice(0, 200));

const link = await call("/api/books/banks/link-token", env, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE }, body: "{}" });
const linkBody = await link.json();
const sent = plaidCalls.at(-1);
check("Connect a bank gets a Plaid link token", link.status === 200 && linkBody.link_token === "link-test-token", JSON.stringify(linkBody));
check("Plaid gets this site's own webhook URL", sent && sent.body.webhook === SITE + "/plaid", sent && sent.body.webhook);
check("the single PLAID_SECRET is used, on Plaid production", sent && sent.body.secret === "secret-test-not-real" && sent.url.startsWith("https://production.plaid.com/"), sent && sent.url);

await call("/api/books/banks/link-token", { ...env, PLAID_ENV: "sandbox" }, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE }, body: "{}" });
check("PLAID_ENV=sandbox uses Plaid's sandbox", plaidCalls.at(-1).url.startsWith("https://sandbox.plaid.com/"), plaidCalls.at(-1).url);

await call("/api/books/banks/link-token", { ...env, PLAID_ENV: " Sandbox\n" }, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE }, body: "{}" });
check("PLAID_ENV typed with a capital and spaces still means sandbox", plaidCalls.at(-1).url.startsWith("https://sandbox.plaid.com/") && plaidCalls.at(-1).body.secret === "secret-test-not-real", plaidCalls.at(-1).url);

await call("/api/books/banks/link-token", { ...env, PLAID_ENV: "production" }, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE }, body: "{}" });
check("PLAID_ENV=production uses Plaid production", plaidCalls.at(-1).url.startsWith("https://production.plaid.com/"), plaidCalls.at(-1).url);

const noKeys = await call("/api/books/banks/link-token", { ...env, PLAID_SECRET: "" }, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE }, body: "{}" });
check("a missing Plaid secret names the fix", (await noKeys.text()).includes("PLAID_SECRET"));

const oneStore = { ...env, BX_PREFS: kv() };
await call("/api/books/banks/exchange", oneStore, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE }, body: JSON.stringify({ public_token: "public-sandbox-not-real", institution: { id: "ins_1", name: "Test Bank" } }) });
const savedItems = JSON.parse((await oneStore.BX_PREFS.get("items")) || "{}");
check("a new bank login is saved in the one shared KV store", savedItems["item-test-1"] && savedItems["item-test-1"].access_token === "access-sandbox-not-real", JSON.stringify(Object.keys(savedItems)));

// Team name only (no POLICY_AUD): the first sign-in from this team saves its AUD tag.
const learn = { ...base(), TEAM_DOMAIN: "Example" };
const first = await call("/api/books/banks", learn);
check("TEAM_DOMAIN can be just the team name", first.status === 200, first.status);
check("the first sign-in saves this site's AUD tag", (await learn.BX_PREFS.get("access_aud")) === "aud-test");
const otherApp = signJwt({ iss: "https://example.cloudflareaccess.com", aud: "another-app", exp: Math.floor(Date.now() / 1000) + 3600, email: "owner@example.com" });
const wrongApp = await app.fetch(new Request(SITE + "/", { headers: { "Cf-Access-Jwt-Assertion": otherApp } }), learn, ctx);
check("after that, a sign-in for another Access app is refused", wrongApp.status === 403 && (await wrongApp.text()).includes("aud"));
const again = await call("/", learn);
check("and the saved app still gets in", again.status === 200, again.status);

const foreign = { ...base(), TEAM_DOMAIN: "someoneelse" };
const notOurs = await call("/", foreign);
check("a sign-in from another team is refused and nothing is saved", notOurs.status === 403 && !(await foreign.BX_PREFS.get("access_aud")));

const forged = { ...base(), TEAM_DOMAIN: "example" };
const bad = TOKEN.slice(0, TOKEN.lastIndexOf(".") + 1) + "AAAA";
const forgedRes = await app.fetch(new Request(SITE + "/", { headers: { "Cf-Access-Jwt-Assertion": bad } }), forged, ctx);
check("a token with a bad signature saves nothing", forgedRes.status === 403 && !(await forged.BX_PREFS.get("access_aud")));

const pinned = { ...base(), TEAM_DOMAIN: "example", POLICY_AUD: "set-by-hand" };
const pinnedRes = await call("/", pinned);
check("a POLICY_AUD set by hand still wins", pinnedRes.status === 403 && !(await pinned.BX_PREFS.get("access_aud")));

// The AI connector has its own Access app (MCP_AUD). Its sign-in never opens the site and is
// never saved as the site's AUD tag, even on a brand-new site that hasn't learned one yet.
const mcpToken = signJwt({ iss: "https://example.cloudflareaccess.com", aud: "mcp-app", exp: Math.floor(Date.now() / 1000) + 3600, email: "owner@example.com" });
const fresh = { ...base(), TEAM_DOMAIN: "example", MCP_AUD: "mcp-app" };
const mcpOnSite = await app.fetch(new Request(SITE + "/", { headers: { "Cf-Access-Jwt-Assertion": mcpToken } }), fresh, ctx);
check("a connector sign-in can't open the site", mcpOnSite.status === 403 && !(await fresh.BX_PREFS.get("access_aud")));
const mcpCall = await app.fetch(new Request(SITE + "/api/books/mcp", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": mcpToken, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), fresh, ctx);
const mcpBody = await mcpCall.text();
check("the connector lists its read-only tools", mcpCall.status === 200 && mcpBody.includes("get_totals") && !(await fresh.BX_PREFS.get("access_aud")), mcpCall.status + " " + mcpBody.slice(0, 200));
const noMcp = await app.fetch(new Request(SITE + "/api/books/mcp", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), { ...base(), TEAM_DOMAIN: "example" }, ctx);
check("without MCP_AUD the connector stays off", noMcp.status === 403 || noMcp.status === 401 || (await noMcp.text()).includes("mcp-configuration"), noMcp.status);

const hook = await app.fetch(new Request(SITE + "/plaid", { method: "POST", body: "{}" }), env, ctx);
check("an unsigned Plaid webhook is refused (and never needs Access)", hook.status === 401);

if (failures.length) { console.error(failures.length + " failed"); process.exit(1); }
console.log("\nAll entry tests passed.");
