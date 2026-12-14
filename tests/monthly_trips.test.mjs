// Trip categories (Settings -> Trips) are left out of a month's spending, the "usual"
// comparison and the net on Snapshot and Stats (cf/src/live/monthly.ts). Invented data only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// cf/ is CommonJS, so compile the page's TypeScript with the site's own esbuild first.
const root = new URL("..", import.meta.url).pathname;
const esbuild = createRequire(join(root, "cf/package.json"))("esbuild");
const out = esbuild.transformSync(readFileSync(join(root, "cf/src/live/monthly.ts"), "utf8"), { loader: "ts", format: "esm" });
const file = join(mkdtempSync(join(tmpdir(), "monthly-")), "monthly.mjs");
writeFileSync(file, out.code);
const { setTrips, spendThrough, catSpendThrough, isMonthlySpend, tripTotals } = await import(pathToFileURL(file).href);

// Old-dashboard sign: negative = money out.
const items = [
  { d: "2026-08-05", amt: -100, kind: "spend", cat: "Groceries" },
  { d: "2026-08-20", amt: -900, kind: "spend", cat: "Paris Trip" },
  { d: "2026-08-22", amt: 40, kind: "refund", cat: "Paris Trip" },
  { d: "2026-08-25", amt: -50, kind: "spend", cat: "Dining Out" },
  { d: "2026-08-26", amt: 10, kind: "refund", cat: "Dining Out" },
  { d: "2026-08-28", amt: 2000, kind: "income", cat: "Income" },
  { d: "2026-08-29", amt: -300, kind: "transfer", cat: "Credit card payment" },
  { d: "2026-09-02", amt: -60, kind: "spend", cat: "paris trip" },
  { d: "2026-12-10", amt: -400, kind: "spend", cat: "Colombia Trip" },
];

test("a month's spending total excludes trip categories", () => {
  setTrips([{ category: "Paris Trip", from: "2026-08-19", to: "2026-08-26" }, { category: "Colombia Trip", from: "2026-12-09", to: "2026-12-13" }]);
  // Groceries 100 + Dining Out 50 - 10 refund. The Paris charge and its refund are not in it.
  assert.equal(spendThrough(items, "2026-08", 31), 140);
  assert.equal(spendThrough(items, "2026-09", 30), 0, "a trip charge in a later month is left out too (any capitalization)");
  assert.equal(spendThrough(items, "2026-12", 31), 0);
  const cats = catSpendThrough(items, "2026-08", 31);
  assert.deepEqual([...cats.keys()].sort(), ["Dining Out", "Groceries"]);
  assert.equal(isMonthlySpend(items[1]), false);
});

test("each trip's total to date covers all months, net of refunds", () => {
  setTrips([{ category: "Paris Trip", from: "2026-08-19", to: "2026-08-26" }, { category: "Colombia Trip", from: "2026-12-09", to: "2026-12-13" }]);
  const totals = Object.fromEntries(tripTotals(items).map((t) => [t.category, t]));
  assert.equal(totals["Paris Trip"].total, 920);
  assert.equal(totals["Paris Trip"].count, 3);
  assert.equal(totals["Colombia Trip"].total, 400);
});

test("with no trips set, trip-named categories count as normal spending", () => {
  setTrips([]);
  assert.equal(spendThrough(items, "2026-08", 31), 1000);
});
