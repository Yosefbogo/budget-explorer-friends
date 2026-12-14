#!/usr/bin/env node
// Runtime tests for the production Worker (built with --runtime-data).
// Uses a fake env. No live books, no real Access secrets, no network.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const workerSrc = join(root, "cf/dist/worker.js");
const tmpDir = join(root, "tests/tmp");
mkdirSync(tmpDir, { recursive: true });
const workerPath = join(tmpDir, "worker.mjs");
copyFileSync(workerSrc, workerPath);
const fixture = JSON.parse(readFileSync(join(root, "tests/fixtures/current.json"), "utf8"));

const failures = [];
function check(name, cond, detail) {
  if (cond) console.log("ok ", name);
  else {
    console.error("FAIL", name, detail || "");
    failures.push(name);
  }
}

const worker = await import(pathToFileURL(workerPath).href);
const { default: app, injectBooks, loadCurrentBooks } = worker;

check("exports helpers", typeof injectBooks === "function" && typeof loadCurrentBooks === "function" && typeof app.fetch === "function");

const htmlShell = readFileSync(join(root, "cf/dist/index.html"), "utf8");
check("snapshot shell does not inline the dataset", !htmlShell.includes("/*__BX_DATA_JSON__*/null") && !htmlShell.includes("Sample Grocery") && htmlShell.includes("/api/snapshot"));
check("production html has no compiled demo grocery", !htmlShell.includes("Sample Grocery"));
check("production html has no compiled demo paycheck", !htmlShell.includes("Sample Paycheck"));
check("snapshot shell points at a hashed asset", /\/assets\/snapshot\.[0-9a-f]{12}\.js/.test(htmlShell));

const bundle = readFileSync(workerSrc, "utf8");
check("the old sheet dashboard is not in this copy", !bundle.includes("Filter sections"));

const markerHtml = "<script>window.__BX_DATA__=/*__BX_DATA_JSON__*/null;</script>";
const injected = injectBooks(markerHtml, fixture);
check("injection removes marker", !injected.includes("/*__BX_DATA_JSON__*/null"));
check("injection includes demo row", injected.includes("Sample Grocery"));

// JSON that would break out of a script tag if not escaped
const nasty = { ...fixture, rows: [["2026-11-16", "</script><script>alert(1)</script>", -1, 0, 0, "", "s", 0, "x"]] };
const escaped = injectBooks(markerHtml, nasty);
check("escapes </script> in merchant names", !escaped.includes("</script><script>alert(1)</script>") && escaped.includes("\\u003c/script>"));

let r2Gets = 0;
const watchingR2 = {
  get: async (key) => {
    r2Gets += 1;
    throw new Error("R2 get must not run before Access passes: " + key);
  },
};

async function fetchPath(path, env, headers = {}) {
  const req = new Request("https://budget-explorer.example.test" + path, { headers });
  return app.fetch(req, env);
}

// No TEAM_DOMAIN / POLICY_AUD: fail closed, no R2 read
r2Gets = 0;
const r1 = await fetchPath("/", { BX_DATA: watchingR2 });
const b1 = await r1.text();
check("403 when Access is not configured", r1.status === 403);
check("locked body when Access is not configured", /Locked/i.test(b1));
check("no books in 403 body (unconfigured)", !b1.includes("Sample Grocery") && !b1.includes("Demo Checking"));
check("no R2 read when Access is not configured", r2Gets === 0);

// TEAM_DOMAIN + POLICY_AUD present but no JWT: still 403, still no R2
r2Gets = 0;
const r2 = await fetchPath("/", {
  TEAM_DOMAIN: "example.cloudflareaccess.com",
  POLICY_AUD: "test-aud-not-real",
  BX_DATA: watchingR2,
});
const b2 = await r2.text();
check("403 when JWT is missing", r2.status === 403);
check("no R2 read when JWT is missing", r2Gets === 0);
check("no books in 403 body (no jwt)", !b2.includes("Sample Grocery"));

// /budget path handling still works without JWT
const r3 = await fetchPath("/budget", { BX_DATA: watchingR2 });
check("/budget redirects to /budget/", r3.status === 301 && r3.headers.get("Location") === "/budget/");

const r4 = await fetchPath("/budget/", { BX_DATA: watchingR2 });
check("/budget/ is 403 without JWT", r4.status === 403);
check("no R2 read on /budget/ without JWT", r2Gets === 0);

const r5 = await fetchPath("/budget/api/prefs", { BX_DATA: watchingR2 });
check("/budget/api/prefs is 403 without JWT", r5.status === 403);

r2Gets = 0;
const oldPages = [
  // The Live app moved from /budget/live to /budget. Old links keep working.
  ["/budget/live", "/budget/"],
  ["/budget/live/", "/budget/"],
  ["/budget/live/snapshot", "/budget/snapshot"],
  ["/budget/live/review", "/budget/review"],
  ["/budget/live/transactions", "/budget/transactions"],
  ["/budget/live/transactions?category=Paris%20Trip", "/budget/transactions?category=Paris%20Trip"],
  ["/budget/live/transactions/", "/budget/transactions"],
  ["/budget/live/banks", "/budget/settings?section=accounts"],
  ["/budget/live/networth", "/budget/settings?section=accounts"],
  ["/budget/live/compare", "/budget/settings"],
  ["/budget/live/settings", "/budget/settings"],
  ["/budget/live/import", "/budget/import"],
  // Aliases still land on the right page, in one hop.
  // 2026-12-07: Accounts moved into Settings; Compare was removed and goes to Settings.
  ["/budget/networth", "/budget/settings?section=accounts"],
  ["/budget/banks", "/budget/settings?section=accounts"],
  ["/budget/compare", "/budget/settings"],
  ["/budget/compare?from=2026-11-01", "/budget/settings?from=2026-11-01"],
  ["/networth", "/settings?section=accounts"],
  ["/budget/ledger", "/budget/transactions"],
  ["/budget/live/ledger", "/budget/transactions"],
  // Same app at the workers.dev root, without the /budget mount.
  ["/live", "/"],
  ["/live/review", "/review"],
  ["/ledger", "/transactions"],
  // The removed password page goes to the app home.
  ["/budget/login", "/budget/"],
];
for (const [from, to] of oldPages) {
  const moved = await fetchPath(from, { BX_DATA: watchingR2 });
  const want = from.startsWith("/budget/login") ? 302 : 301;
  check(from + " redirects to " + to, moved.status === want && moved.headers.get("Location") === to, moved.status + " " + moved.headers.get("Location"));
}
check("old page redirects do not read R2", r2Gets === 0);
// Live slugs are served at /budget/<slug> now, not redirected into /live.
for (const path of ["/budget/review", "/budget/transactions", "/budget/rules", "/budget/budget", "/budget/export", "/budget/stats", "/budget/ask", "/budget/settings", "/review", "/transactions"]) {
  const res = await fetchPath(path, { BX_DATA: watchingR2 });
  check(path + " is a Live page (no redirect, 403 without JWT)", res.status === 403 && !res.headers.get("Location"), res.status + " " + res.headers.get("Location"));
}
const liveLocked = await fetchPath("/budget/transactions", { BX_DATA: watchingR2 });
check("/budget/transactions is 403 without JWT", liveLocked.status === 403);
const grokLocked = await fetchPath("/budget/grok", { BX_DATA: watchingR2 });
check("/budget/grok is 403 without JWT", grokLocked.status === 403 && !grokLocked.headers.get("Location"));
check("live page does not read R2 without JWT", r2Gets === 0);

// loadCurrentBooks / injection path with a fake R2 object
const fakeR2 = {
  get: async (key) => {
    if (key !== "current.json") return null;
    return { text: async () => JSON.stringify(fixture) };
  },
};
const loaded = await loadCurrentBooks({ BX_DATA: fakeR2 });
check("loadCurrentBooks reads fixture", loaded.ok === true && loaded.data.rows.length === 3);

const missing = await loadCurrentBooks({ BX_DATA: { get: async () => null } });
check("storage miss is not ok", missing.ok === false && missing.why === "data-missing");

const unbound = await loadCurrentBooks({});
check("unbound storage is not ok", unbound.ok === false && unbound.why === "data-unbound");

const bad = await loadCurrentBooks({ BX_DATA: { get: async () => ({ text: async () => "not-json" }) } });
check("bad json is not ok", bad.ok === false && bad.why === "data-error");

// Serve-page path after a successful Access check is not exercised with a real JWT
// (we do not mint tokens in tests). The 503 path is the load + inject functions above,
// which fetch() calls only after verifyAccess returns ok.

if (failures.length) {
  console.error("\n" + failures.length + " failed:", failures.join(", "));
  process.exit(1);
}
console.log("\nAll worker runtime tests passed.");
