// Budget Explorer Worker. HTML shells and hashed JS assets are served ONLY to requests that Cloudflare
// Access has already signed in. It fails closed: no valid Access token (or Access not configured yet) => 403, no data.
// Prefs (last visit, dismissed flags, "this is normal", category fixes) live in KV at /api/prefs (also /budget/api/prefs).
// The sheet snapshot reads current.json from the private BX_DATA R2 bucket through /api/snapshot, after the JWT check.
// The Live app (/budget/) does not read that object; only Budget Grok (/budget/grok) does.
const SHELL_SNAPSHOT = __SHELL_SNAPSHOT_JSON__;
const SHELL_LIVE = __SHELL_LIVE_JSON__;
// Content-Security-Policy for the Live shell. build.py fills in the hashes of the
// shell's two inline scripts. Plaid Link is the only third-party script and frame.
const CSP_LIVE = __CSP_LIVE_JSON__;
const ASSETS = __ASSETS_JSON__;
const TRIP_SW = __TRIP_SW_JSON__;

function tripManifest(mount) {
  const m = mount || "";
  const icon = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" rx="20" fill="#1f6f4a"/><text x="48" y="64" font-size="52" text-anchor="middle" fill="#fff" font-family="sans-serif">$</text></svg>');
  return {
    name: "Trip Mode", short_name: "Trip", start_url: m + "/trip", scope: m + "/trip", display: "standalone",
    background_color: "#ffffff", theme_color: "#1f6f4a",
    icons: [{ src: icon, sizes: "any", type: "image/svg+xml", purpose: "any" }],
  };
}
const BUILT = __BUILT_JSON__;
const DATA_MARKER = "/*__BX_DATA_JSON__*/null";
let snapshotMemo = null;
let certCache = { at: 0, keys: null };

// Only sign-ins from this site's own Cloudflare Access team (TEAM_DOMAIN) are accepted.
// TEAM_DOMAIN is required: until it is set the site shows the Locked page and no data. It may
// be the whole address (myteam.cloudflareaccess.com) or just the team name (myteam).
// The Access application's AUD tag is POLICY_AUD when set. Otherwise the site learns it from
// the first sign-in that its own team signed, saves it, and from then on accepts only that one.
const ACCESS_TEAM_HOSTS = [];
const ACCESS_AUD_KEY = "access_aud";
const audMemo = new WeakMap(); // KV binding -> saved AUD tag

function accessTeam(env) {
  let t = String(env.TEAM_DOMAIN || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (/^[a-z0-9-]+$/.test(t)) t += ".cloudflareaccess.com";
  return /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(t) ? t : "";
}
async function savedAud(env) {
  const kv = env.BX_PREFS;
  if (!kv) return "";
  if (audMemo.has(kv)) return audMemo.get(kv);
  let v = "";
  try { v = String((await kv.get(ACCESS_AUD_KEY)) || "").trim(); } catch (e) { v = ""; }
  if (v) audMemo.set(kv, v);
  return v;
}
// Allowed clock difference between Cloudflare and this Worker when reading exp/nbf.
const JWT_SKEW_SECONDS = 30;

function teamHosts(team) {
  const hosts = [];
  for (const h of [(team || "").trim(), ...ACCESS_TEAM_HOSTS]) {
    if (h && !hosts.includes(h)) hosts.push(h);
  }
  return hosts;
}
function allowedIssuers(team) {
  return teamHosts(team).map((h) => "https://" + h);
}

function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function accessKeys(team) {
  if (certCache.keys && Date.now() - certCache.at < 3600_000) return certCache.keys;
  const hosts = teamHosts(team);
  const keys = [];
  let lastErr = null;
  for (const host of hosts) {
    try {
      const r = await fetch(`https://${host}/cdn-cgi/access/certs`);
      if (!r.ok) { lastErr = new Error("certs " + r.status); continue; }
      const batch = ((await r.json()).keys) || [];
      for (const k of batch) {
        if (k && k.kid && !keys.some((x) => x.kid === k.kid)) keys.push(k);
      }
    } catch (e) {
      lastErr = e;
    }
  }
  if (!keys.length) throw lastErr || new Error("certs unavailable");
  certCache = { at: Date.now(), keys };
  return certCache.keys;
}
async function verifyAccess(req, env, forMcp = false) {
  // Cloudflare Access (the switch in the Worker's settings, or a Zero Trust app) signs the
  // owner in before any request reaches this Worker; the Worker still checks that sign-in
  // itself, so a request that got around Access is refused. TEAM_DOMAIN is required.
  const team = accessTeam(env);
  if (!team) return { ok: false, why: "not-configured" };
  // A set POLICY_AUD always wins. Otherwise use the one saved from the first sign-in, if any.
  const siteAud = String(env.POLICY_AUD || "").trim() || (await savedAud(env));
  // The AI connector (/api/books/mcp) has its own Access application, MCP_AUD. It is never
  // learned, and it must differ from the site's, so a connector token can't open the site.
  const mcpAud = String(env.MCP_AUD || "").trim();
  if (forMcp && (!mcpAud || mcpAud === siteAud)) return { ok: false, why: "mcp-configuration" };
  const aud = forMcp ? mcpAud : siteAud;
  const tok = req.headers.get("Cf-Access-Jwt-Assertion") || "";
  const parts = tok.split(".");
  if (parts.length !== 3) return { ok: false, why: "no-token" };
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    const claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
    if (header.alg !== "RS256") return { ok: false, why: "alg" };
    const now = Math.floor(Date.now() / 1000);
    if (!claims.exp || claims.exp + JWT_SKEW_SECONDS < now) return { ok: false, why: "expired" };
    if (claims.nbf && claims.nbf - JWT_SKEW_SECONDS > now) return { ok: false, why: "nbf" };
    if (!allowedIssuers(team).includes(claims.iss)) return { ok: false, why: "iss" };
    const auds = (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).filter((a) => typeof a === "string" && a);
    if (!forMcp && mcpAud && auds.includes(mcpAud)) return { ok: false, why: "aud" };
    if (aud ? !auds.includes(aud) : auds.length !== 1) return { ok: false, why: "aud" };
    let keys = await accessKeys(team);
    let jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) { certCache.at = 0; keys = await accessKeys(team); jwk = keys.find((k) => k.kid === header.kid); }
    if (!jwk) return { ok: false, why: "kid" };
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const good = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToBytes(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
    // Identity comes only from the signed token, never from an unsigned request header.
    const email = (typeof claims.email === "string" ? claims.email : "").trim().toLowerCase();
    if (!good) return { ok: false, why: "sig" };
    if (!aud) {
      // First sign-in, signed by this site's own team: remember this Access application.
      // Without somewhere to save it, stay locked rather than accept any app in the team.
      if (!env.BX_PREFS) return { ok: false, why: "not-configured" };
      await env.BX_PREFS.put(ACCESS_AUD_KEY, auds[0]);
      audMemo.set(env.BX_PREFS, auds[0]);
    }
    return { ok: true, email };
  } catch (e) {
    return { ok: false, why: "error" };
  }
}
// Every protected request goes through here: only a valid Cloudflare Access sign-in gets in.
async function authenticate(req, env) {
  return verifyAccess(req, env);
}

function clearAccessCookies(req) {
  // bx_session was the old password cookie; it is still cleared so it doesn't linger.
  const names = ["CF_Authorization", "CF_AppSession", "CF_Binding", "CF_Device", "CF_Session", "bx_session"];
  const paths = ["/", "/budget", "/budget/"];
  const host = new URL(req.url).hostname;
  const domains = [""];
  const expired = "Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Secure";
  const out = [];
  for (const name of names) {
    for (const path of paths) {
      for (const d of domains) {
        const domainPart = d ? d + "; " : "";
        out.push(name + "=; Path=" + path + "; " + domainPart + expired);
        out.push(name + "=; Path=" + path + "; " + domainPart + expired + "; HttpOnly");
      }
    }
  }
  return out;
}
function lockedPage(mount, why) {
  const again = (mount || "") + "/logout";
  const safeWhy = String(why || "denied").replace(/[^a-z0-9_-]/gi, "").slice(0, 40);
  // The reason code is shown (not hidden) so a phone screenshot is enough to diagnose it.
  return "<!doctype html><meta name=viewport content='width=device-width'><title>Locked</title><body style='font:16px system-ui;padding:24px'><h1>Locked</h1><p>This page is private.</p>" + (why === "not-configured" ? "<p>Sign-in isn't set up yet. In Cloudflare, add the TEAM_DOMAIN variable (your Zero Trust team name) to this Worker: Workers &amp; Pages, budget-explorer, Settings, Variables and Secrets. Then reload.</p>" : "") + (why === "aud" ? "<p>This sign-in is for a different Access application than the one this site first saw. If you turned Access off and on again, add the POLICY_AUD variable with the new Application Audience (AUD) tag (README, If something goes wrong), then reload.</p>" : "") + (why === "no-token" ? "<p>Cloudflare Access isn't in front of this address. In Cloudflare, turn on Access for it (Workers &amp; Pages, budget-explorer, Settings, Domains &amp; Routes), then reload.</p>" : "") + "<p><a href='" + again + "'>Sign in again</a></p><p style='color:#666;font-size:13px'>If you already signed in and still see this, use Sign in again to start a fresh session.</p><p style='color:#666;font-size:13px'>Reason code: " + safeWhy + "</p></body>";
}
function unavailablePage() {
  return "<!doctype html><meta name=viewport content='width=device-width'><title>Unavailable</title><body style='font:16px system-ui;padding:24px'><h1>Temporarily unavailable</h1><p>Budget data could not be loaded. Please try again in a few minutes.</p></body>";
}
const SEC = {
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cache-Control": "private, no-store",
};
const EMPTY_PREFS = { lastVisit: null, dismissed: [], normal: [], categoryFixes: [] };
const PREFS_MAX = 100000;

function prefsKey(email) {
  return "prefs:" + (email || "unknown");
}
function asPrefs(v) {
  const o = v && typeof v === "object" ? v : {};
  return {
    lastVisit: typeof o.lastVisit === "string" || o.lastVisit === null ? o.lastVisit : null,
    dismissed: Array.isArray(o.dismissed) ? o.dismissed.filter((x) => typeof x === "string").slice(0, 500) : [],
    normal: Array.isArray(o.normal) ? o.normal.filter((x) => x && typeof x === "object").slice(0, 500) : [],
    categoryFixes: Array.isArray(o.categoryFixes) ? o.categoryFixes.filter((x) => x && typeof x === "object").slice(0, 200) : [],
  };
}
function jsonRes(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { ...SEC, "Content-Type": "application/json; charset=utf-8" } });
}

/** Turn a books object into a JS literal safe to drop into a <script> tag. */
export function injectBooks(html, data) {
  if (typeof html !== "string" || !html.includes(DATA_MARKER)) {
    throw new Error("data-marker-missing");
  }
  const json = JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return html.replace(DATA_MARKER, json);
}

function looksLikeBooks(data) {
  return !!(data && typeof data === "object" && Array.isArray(data.rows) && Array.isArray(data.accounts));
}

async function readR2Object(obj) {
  if (obj == null) return null;
  if (typeof obj === "string") return obj;
  if (typeof obj.text === "function") return await obj.text();
  if (typeof obj.arrayBuffer === "function") return new TextDecoder().decode(await obj.arrayBuffer());
  return null;
}

function quoteEtag(value) {
  const raw = String(value || "").trim().replace(/^W\//i, "");
  if (!raw) return "";
  const body = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  if (!body || /[\r\n"]/.test(body)) return "";
  return '"' + body + '"';
}

async function hashEtag(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  return '"' + hex + '"';
}

function ifNoneMatch(req, etag) {
  const raw = req.headers.get("If-None-Match") || "";
  if (!raw) return false;
  if (raw.trim() === "*") return true;
  return raw.split(",").some((part) => part.trim().replace(/^W\//i, "") === etag);
}

/** Load current.json from BX_DATA. Returns { ok, data, text, etag } or { ok:false, why }. Does not run Access checks. */
export async function loadCurrentBooks(env) {
  if (!env || !env.BX_DATA || typeof env.BX_DATA.get !== "function") {
    return { ok: false, why: "data-unbound" };
  }
  let obj;
  try {
    obj = await env.BX_DATA.get("current.json");
  } catch (e) {
    return { ok: false, why: "data-error" };
  }
  if (obj == null) return { ok: false, why: "data-missing" };
  const hinted = quoteEtag(obj.httpEtag || obj.etag || "");
  if (hinted && snapshotMemo && snapshotMemo.etag === hinted) return snapshotMemo;
  let text;
  try {
    text = await readR2Object(obj);
    if (!text) return { ok: false, why: "data-missing" };
  } catch (e) {
    return { ok: false, why: "data-error" };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { ok: false, why: "data-error" };
  }
  if (!looksLikeBooks(data)) return { ok: false, why: "data-error" };
  const etag = hinted || await hashEtag(text);
  snapshotMemo = { ok: true, data, text, etag };
  return snapshotMemo;
}

function snapshotHeaders(etag) {
  return {
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cache-Control": "private, no-cache",
    ETag: etag,
    Vary: "Cf-Access-Jwt-Assertion, Cookie",
  };
}

async function snapshotApi(req, env) {
  const loaded = await loadCurrentBooks(env);
  if (!loaded.ok) return jsonRes({ error: loaded.why || "data-error" }, 503);
  const headers = { ...snapshotHeaders(loaded.etag), "Content-Type": "application/json; charset=utf-8" };
  if (ifNoneMatch(req, loaded.etag)) return new Response(null, { status: 304, headers });
  return new Response(loaded.text, { status: 200, headers });
}

function assetName(pathname) {
  const p = barePath(pathname);
  if (!p.startsWith("/assets/")) return "";
  const name = p.slice("/assets/".length);
  if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) return "";
  if (!Object.prototype.hasOwnProperty.call(ASSETS, name)) return "";
  return name;
}

function htmlHeaders() {
  return { ...SEC, "Cache-Control": "private, no-cache", "Content-Type": "text/html; charset=utf-8", "X-Built": BUILT };
}

function unavailableRes() {
  return new Response(unavailablePage(), { status: 503, headers: { ...SEC, "Content-Type": "text/html; charset=utf-8" } });
}

function barePath(pathname) {
  if (!pathname || pathname === "/") return "/";
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

// The Live app (D1) is the site root: /budget/ and /budget/<slug>. It used to sit under
// /live, so /live and /live/<anything> move permanently to the same page without /live
// (bookmarks, the homepage link and the Android app's START_URL still say /budget/live).
// The old R2 sheet snapshot ("Budget Grok") is at /grok.
const LIVE_ALIASES = {
  "/ledger": "/transactions",
  // 2026-12-07: the Accounts screen moved into Settings (Accounts section); Compare was removed.
  "/networth": "/settings?section=accounts",
  "/banks": "/settings?section=accounts",
  "/compare": "/settings",
};

function oldLiveLocation(pathname) {
  const p = barePath(pathname);
  if (p === "/live") return "/";
  if (p.startsWith("/live/")) {
    const rest = p.slice("/live".length);
    return LIVE_ALIASES[rest] || rest;
  }
  return LIVE_ALIASES[p] || "";
}

// Pages of the Live app. Keep in step with PAGES in cf/src/books_ui.tsx.
// The old review slug opens Transactions with Needs attention selected.
const LIVE_SLUGS = new Set(["snapshot", "review", "transactions", "budget", "income", "trends", "stats", "networth", "rules", "banks", "compare", "archive", "export", "import", "ai-test", "categories", "receipts", "ask", "settings", "data", "trip"]);

function isLivePage(pathname) {
  const p = barePath(pathname);
  if (p === "/" || p === "/index.html") return true;
  return p.lastIndexOf("/") === 0 && LIVE_SLUGS.has(p.slice(1));
}

function isGrokPage(pathname) {
  const p = barePath(pathname);
  return p === "/grok" || p === "/grok/index.html";
}

async function handlePrefs(req, env, email) {
  if (!env.BX_PREFS) return jsonRes({ error: "prefs-unbound" }, 503);
  if (!email) return jsonRes({ error: "no-email" }, 401);
  const key = prefsKey(email);
  if (req.method === "GET") {
    const raw = await env.BX_PREFS.get(key, { type: "json" });
    return jsonRes(asPrefs(raw || EMPTY_PREFS));
  }
  if (req.method === "PUT" || req.method === "POST") {
    const text = await req.text();
    if (text.length > PREFS_MAX) return jsonRes({ error: "too-large" }, 413);
    let body;
    try { body = JSON.parse(text); } catch { return jsonRes({ error: "bad-json" }, 400); }
    const prefs = asPrefs(body);
    await env.BX_PREFS.put(key, JSON.stringify(prefs));
    return jsonRes(prefs);
  }
  return new Response("Method not allowed", { status: 405, headers: { ...SEC, Allow: "GET, PUT, POST" } });
}

/*__BOOKS_API__*/

export { handleBooks };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // Path-agnostic: the same build serves at the workers.dev root and under /budget on another host's route.
    // "/budget" (no slash) -> 301 to "/budget/" so relative URLs resolve inside the mount; then strip the prefix.
    const mount = url.pathname === "/budget" || url.pathname.startsWith("/budget/") ? "/budget" : "";
    if (url.pathname === "/budget") return new Response(null, { status: 301, headers: { ...SEC, Location: "/budget/" + url.search } });
    if (url.pathname.startsWith("/budget/")) url.pathname = url.pathname.slice(7);
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "Content-Type": "text/plain" } });
    // The books API runs its own verifyAccess (plus an Origin check) inside handleBooks.
    if (url.pathname === "/api/books/mcp") return handleBudgetMcp(req, env);
    if (isBooksPath(url.pathname)) return handleBooks(req, env, url);
    const moved = oldLiveLocation(url.pathname);
    if (moved) {
      // Keep the visitor's own query, joined with ? or & when the target already has one.
      const extra = url.search ? (moved.includes("?") ? "&" + url.search.slice(1) : url.search) : "";
      return new Response(null, { status: 301, headers: { ...SEC, Location: mount + moved + extra } });
    }
    // Old bookmarks to the removed password page go to the app.
    if (url.pathname === "/login" || url.pathname === "/login/") return new Response(null, { status: 302, headers: { ...SEC, Location: (mount || "") + "/" } });
    if (url.pathname === "/logout" || url.pathname === "/logout/") {
      // Only a real Access team domain can log you out. Anything else (for example the
      // site's own domain) lands on Cloudflare's "Unable to find your Access organization".
      const team = accessTeam(env);
      const returnTo = url.origin + (mount || "") + "/";
      if (!team) return new Response(null, { status: 302, headers: { ...SEC, Location: returnTo } });
      const dest = "https://" + team + "/cdn-cgi/access/logout?returnTo=" + encodeURIComponent(returnTo);
      const headers = new Headers({ ...SEC, Location: dest });
      for (const c of clearAccessCookies(req)) headers.append("Set-Cookie", c);
      return new Response(null, { status: 302, headers });
    }
    const v = await authenticate(req, env);
    if (!v.ok) {
      try { console.log("verifyAccess failed", v.why || "denied"); } catch (e) {}
      return new Response(lockedPage(mount, v.why), { status: 403, headers: { ...SEC, "Content-Type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/api/prefs" || url.pathname === "/api/prefs/") {
      return handlePrefs(req, env, v.email || "");
    }
    const asset = assetName(url.pathname);
    if (asset) {
      return new Response(ASSETS[asset], {
        headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "X-Robots-Tag": "noindex, nofollow",
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    }
    if (url.pathname === "/api/snapshot" || url.pathname === "/api/snapshot/") return snapshotApi(req, env);
    // Trip Mode's offline helper and home-screen manifest (cf/src/trip_sw.js). Both are
    // scoped to /budget/trip only, so the rest of the site works exactly as before.
    if (url.pathname === "/trip-sw.js") {
      return new Response(TRIP_SW, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow", "Service-Worker-Allowed": (mount || "") + "/trip" } });
    }
    if (url.pathname === "/trip.webmanifest") {
      return new Response(JSON.stringify(tripManifest(mount)), { headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow" } });
    }
    // Settings -> Trips -> "Open Trip Mode first": the home page goes to the trip page
    // (Back to Budget adds ?home=1 to get past it). Off unless he turns it on.
    if (barePath(url.pathname) === "/" && !url.searchParams.has("home")) {
      const settings = await loadSiteSettings(env).catch(() => null);
      if (settings && settings.trip_mode === true) return new Response(null, { status: 302, headers: { ...SEC, "Cache-Control": "no-store", Location: (mount || "") + "/trip" } });
    }
    if (isLivePage(url.pathname)) return new Response(SHELL_LIVE, { headers: { ...htmlHeaders(), "Content-Security-Policy": CSP_LIVE } });
    if (isGrokPage(url.pathname)) {
      const loaded = await loadCurrentBooks(env);
      if (!loaded.ok) return unavailableRes();
      return new Response(SHELL_SNAPSHOT, { headers: htmlHeaders() });
    }
    return new Response("Not found", { status: 404, headers: SEC });
  },
  // Cron trigger (owner approved 2026-12-07): the daily dollar-to-peso rate for Trip Mode.
  async scheduled(event, env, ctx) {
    // Settings first, so each trip's own currency is fetched too (pesos always are).
    const job = (async () => { try { await loadSiteSettings(env); } catch (e) {} return tripRefreshRates(env); })().catch((e) => { try { console.log("trip rates failed", String((e && e.message) || e)); } catch (x) {} });
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(job);
    else await job;
  },
};
