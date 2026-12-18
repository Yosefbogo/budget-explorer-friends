#!/usr/bin/env node
// Source checks for the Stats default month and the Settings layout (2026-12-18).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stats = readFileSync(join(root, "cf/src/live/StatsPage.tsx"), "utf8");
const settings = readFileSync(join(root, "cf/src/live/SettingsPage.tsx"), "utf8");
const head = readFileSync(join(root, "cf/src/worker_head.js"), "utf8");
const failures = [];
function check(name, cond) {
  if (cond) console.log("ok ", name);
  else { console.error("FAIL", name); failures.push(name); }
}

check("Stats opens on this month", stats.includes("const month = sel || thisM;") && !stats.includes("prevMonth(thisM)"));
const labels = [...settings.matchAll(/<Group label="([^"]+)">/g)].map((m) => m[1]);
check("Settings groups in order: Your money, Budget, Trips, AI, Data, Advanced", JSON.stringify(labels) === JSON.stringify(["Your money", "Budget", "Trips", "AI", "Data", "Advanced"]));
check("Net worth and Banks are their own rows; Net worth opens without a second toggle", settings.includes('item={item("networth")}') && settings.includes('item={item("banks")}') && settings.includes("<NetWorthPage inline />"));
check("the AI test sits under Advanced", /<Group label="Advanced">\s*<LinkRow item=\{item\("ai-test"\)\}/.test(settings));
check("old ?section=accounts links still open Net worth and Banks", settings.includes('accounts: ["networth", "banks"]'));
check("/networth and /banks go to their own sections", head.includes('"/networth": "/settings?section=networth"') && head.includes('"/banks": "/settings?section=banks"'));
check("rows show what is set (trips, AI filing, budget start)", settings.includes('" · Trip Mode " + (s.trip_mode ? "on" : "off")') && settings.includes('"Auto-filing " + (s.ai_auto_file ? "on" : "off")') && settings.includes('"Since " + (s.start_name'));

if (failures.length) { console.error("\n" + failures.length + " failed"); process.exit(1); }
console.log("\nAll settings/stats checks passed.");
