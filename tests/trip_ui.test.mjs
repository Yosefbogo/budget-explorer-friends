#!/usr/bin/env node
// Keypad math for the Trip Mode add-spend screen (cf/src/live/trip_calc.ts). No network, no data.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(join(root, "tests/tmp"), { recursive: true });
const out = join(root, "tests/tmp/trip_calc.mjs");
execFileSync(join(root, "cf/node_modules/.bin/esbuild"), [join(root, "cf/src/live/trip_calc.ts"), "--bundle", "--format=esm", "--log-level=warning", "--outfile=" + out]);
const { calcDisplay, calcPress, calcValue, hasMath } = await import(pathToFileURL(out).href);

let failed = 0;
function check(name, cond, detail) {
  if (cond) console.log("ok ", name);
  else { console.error("FAIL", name, detail === undefined ? "" : detail); failed++; }
}
const run = (keys) => { let e = ""; for (const k of keys) e = calcPress(e, k); return e; };
const val = (keys) => calcValue(run(keys));

check("20000+15000 = 35000", val([..."20000+15000"]) === 35000);
check("× before +", val([..."2+3×4"]) === 14);
check("÷", val([..."100÷4"]) === 25);
check("chained", val([..."1000+500−300×2"]) === 900 || val([..."1000+500-300×2"]) === 900);
check("decimals", val([..."1.5×2"]) === 3);
check("dot first becomes 0.", run([".", "5"]) === "0.5");
check("one dot per number", run([..."1.2.3"]) === "1.23");
check("trailing operator ignored", val([..."50+"]) === 50);
check("operator replaces operator", run([..."5+-3"]) === "5-3");
check("backspace", run([..."1+2", "back"]) === "1+");
check("no leading zeros", run(["0", "5"]) === "5");
check("000 appends three zeros", val(["1", "0", "0", "000"]) === 100000);
check("000 appends to the current operand", val(["1", "000", "+", "2", "000"]) === 3000);
check("000 needs a nonzero whole operand", ["", "0", "3+", "1.5"].every((expr) => calcPress(expr, "000") === expr));
check("000 respects the digit limit without partially appending", calcPress("12345678", "000") === "12345678000" && calcPress("123456789", "000") === "123456789");
check("negative result is not an amount", val([..."50-80"]) === null);
check("divide by zero is not an amount", val([..."1÷0"]) === null);
check("hasMath", hasMath("20000+1") && !hasMath("20000"));
check("display adds thousands separators", calcDisplay("20000+1500.5") === "20,000+1,500.5", calcDisplay("20000+1500.5"));


// One-screen Trip add-spend entry (layout only): the page does not scroll, it opens straight
// on the entry with the amount focused, the keypad is pinned to the bottom and never collapses,
// and only the fields the owner uses are on the screen. The rest of the trip page is behind "More".
import { readFileSync } from "node:fs";
const trip = readFileSync(join(root, "cf/src/live/TripPage.tsx"), "utf8");
const live = readFileSync(join(root, "cf/src/live.tsx"), "utf8");
const between = (text, from, to) => { const a = text.indexOf(from); const b = text.indexOf(to, a + 1); return a < 0 || b < 0 ? "" : text.slice(a, b); };
const fixed = between(trip, "  if (fixedEntry) {", "\n  return (\n    <Shell test={test}>");
const parts = readFileSync(join(root, "cf/src/live/TripParts.tsx"), "utf8");
const transactionList = between(trip, '  if (!full && mode === "spend" && !adding) {', "  if (fixedEntry) {");
const keypadBlock = fixed.slice(fixed.indexOf("aria-label=\"Save\" onClick={onCheck}") - 400);

check("trip route is a 100dvh flex column that does not scroll", /height: "100dvh", maxHeight: "100dvh", display: "flex", flexDirection: "column", overflow: "hidden"/.test(live));
check("entry shell is a flex column with overflow hidden", /flex: "1 1 auto", minHeight: 0, width: "100%", overflow: "hidden"/.test(trip) && /data-trip-layout=\{props.fixed \? "fixed" : "full"\}/.test(trip));
check("Trip opens to the transaction list and the plus opens the entry form",
  trip.includes("const [adding, setAdding] = useState(false)") &&
  trip.includes('const fixedEntry = !full && mode === "spend" && adding;') &&
  transactionList.includes("transactions.map") && /aria-label="Add expense"[\s\S]*?setAdding\(true\)/.test(transactionList));
check("trip ledger groups newest-first transactions under date headings", trip.includes('(b.e.date || "").localeCompare(a.e.date || "")') &&
  transactionList.includes("e.date !== visible[index - 1].e.date") && transactionList.includes("prettyDate(e.date)") && transactionList.includes("dayTotals.get("));
check("trip ledger shows spending and both wallet balances above the list", transactionList.indexOf("<TripLedgerSummary") < transactionList.indexOf("visible.map") &&
  trip.includes("test ? summary.cash_usd : summary.total_usd") && trip.includes("wallets.cash.cop_left") && trip.includes("wallets.free.left"));
check("saving an expense returns to the list", /resetEntry\(\);\s*setAdding\(false\);/.test(trip));
check("the amount is focused when the entry appears", /const amountRef = useCallback\(\(el: HTMLDivElement \| null\) => \{\s*if \(!el\) return;\s*try \{ el\.focus\(\{ preventScroll: true \}\); \}/.test(trip) && trip.includes("amountRef={fixedEntry ? amountRef : undefined}"));
check("the fixed entry block was found", fixed.length > 500);
check("keypad is always shown (no collapse toggle)", !/keypadOpen|KEYPAD_KEY|Hide keypad|Show keypad/.test(trip) && /<Keypad onPress=\{press\} currency=\{cur\} fill \/>/.test(fixed));
check("keypad and check sit at the bottom of the column, after the fields", fixed.indexOf("<Keypad onPress={press} currency={cur} fill />") > fixed.indexOf('aria-label="Paid with"') && /flex: "0 0 auto"[^\n]*borderTop: "1px solid var\(--hairline\)"/.test(keypadBlock));
check("both spend layouts pass the currency to the 000 key (whole-number currencies like pesos only)", trip.includes("<Keypad onPress={press} currency={cur} />") && trip.includes('if (props.currency !== "USD" && isWhole(props.currency)) bottom.splice(2, 0, "000");'));
check("check button stays next to the keypad", /aria-label="Save" onClick=\{onCheck\}/.test(keypadBlock));
check("check with no category still opens the category picker", /if \(category\) saveSpend\(category\);\s*else setPickerFor\("save"\);/.test(trip));
check("big amount with the COP/USD chip is on top, then subcategories, then the name", fixed.indexOf("{spendHeader}") < fixed.indexOf("<CategoryGrid") && fixed.indexOf("<CategoryGrid") < fixed.indexOf('aria-label="Name"') && /showCategory=\{!fixedEntry\}/.test(trip));
check("subcategories are icons to tap, More opens the full picker, and a name is required", fixed.includes("<CategoryGrid cats={cats} current={category}") && fixed.includes('onMore={() => setPickerFor("pick")}') &&
  trip.includes('role="radio" aria-checked={props.current === c}') && fixed.includes('required placeholder="What was it?"') && trip.includes('if (!name.trim()) return "Enter a name for this expense.";'));
check("the subcategory grid never shows a cut-off row", trip.includes("Math.floor((el.clientHeight + 4) / GRID_ROW)") && trip.includes("gridTemplateRows: `repeat(${space.rows}, ${GRID_ROW - 4}px)`"));
check("date is a small chip that holds spread across days", /Change date or spread across days/.test(fixed) && /<BottomSheet title="Date"/.test(trip) && /Spread across days\{days > 1/.test(trip));
check("paid with uses the two cash pool labels, plus Card", /role="radiogroup" aria-label="Paid with"/.test(fixed) && fixed.includes("{paidWith(pill)}") && trip.includes("ATM cash</button>") && trip.includes("Cash I brought</button>") && trip.includes(">Card</button>"));
check("no Note field or note button on the entry", !/Note/.test(fixed));
check("no Title/Date/Paid-with cards on the entry", !/groupCard|cardRow|recentNames/.test(fixed));
check("trip utilities are behind More", /aria-expanded=\{moreOpen\}/.test(transactionList) && /<BottomSheet title="Trip options"/.test(transactionList) && transactionList.includes("{!pooled && dashboard}") && /\{recentSection\}/.test(transactionList) && /\{importCsv\}/.test(transactionList) && transactionList.includes("{!pooled && modeTabs}"));
check("all trip rows (card and cash) open the edit sheet, saved through /trip/edit", transactionList.includes("<TripRow ") && transactionList.includes("onOpen={() => setSelection") &&
  parts.includes('aria-haspopup="dialog" aria-label={"Details for " + tripTitle(e)} onClick={props.onOpen}') &&
  parts.includes('e.kind === "spend" && e.category !== "Cash count adjustment"') && trip.includes('path: "/api/books/trip/edit"') && trip.includes("<TripEditSheet"));
check("the list filters by cash/card, subcategory, day and search through slide-up sheets", transactionList.includes('<FilterPill label={subFilter || "Subcategory"}') && transactionList.includes('<PickSheet title="Paid with"') && transactionList.includes('<PickSheet title="Sort"') && transactionList.includes('kindFilter === "card"') && transactionList.includes("onDay(e, dayFilter)") && /aria-label="Search trip"|placeholder="Search/.test(transactionList));
check("the header keeps the server's total and adds the daily chart and Expenses/Stats tabs", transactionList.includes("<TripLedgerSummary") && transactionList.includes("<DayStrip ") && transactionList.includes("<TabSwitch ") && transactionList.includes("<TripStatsTab ") && trip.includes("<Hero total={total} data={data}") && trip.includes("<Hero total={spent}"));
check("pooled peso spending offers only Cash or Card", fixed.includes('{(!pooled || data?.card_ready) && (\n              <div role="radiogroup" aria-label="Paid with"') && trip.includes('const cur: Currency = byCard ? picked : (pooled || wallet === "cash" ? LOC() : picked)') && trip.includes('{pooled ? <button type="button" role="radio" aria-checked={!byCard}'));
check("typed card charges are labeled until the bank row matches, with Unlink", parts.includes('"Card · waiting for bank"') && parts.includes("Unlink · not the same charge") && trip.includes('path: "/api/books/trip/unlink-card"') && trip.includes('path: "/api/books/trip/link-card"'));
check("pesos rows can be edited (dollars locked while linked)", trip.includes('path: "/api/books/trip/cash-funding/edit"') && trip.includes("disabled={linked && Boolean(init)}") && parts.includes("Edit {localWord()}, dollars, date or withdrawal"));
check("trip currency: the Trip page uses the trip's own currency (pesos when unset)", trip.includes("setLocalCurrency(tripCurrencyOf(trip));") && !/"COP"/.test(trip.replace(/\/\/.*$/gm, "")) && !/"COP"/.test(parts));
check("Settings -> Trips has a local currency picker", readFileSync(join(root, "cf/src/live/SettingsPage.tsx"), "utf8").includes('aria-label="Trip currency"'));
check("hero total is the server's pool total (cards + dollars paid for pesos); ATM fee refunds lower the dollars paid", trip.includes("const total = summary.total_usd;") && trip.includes("is taken off") && !trip.includes("came back separately and is not taken off") && !trip.includes("ledger.net_funded_usd ??"));
check("the ledger shows the cash rate, pesos left with its dollars, and a clear shortfall; no flat 3,500 conversion", trip.includes("ledger.left_cop") && trip.includes("ledger.pool_rate") && trip.includes("ledger.left_usd") && trip.includes("role=\"alert\"") && trip.includes("Short {cop(short)}") && !trip.includes("ledger.spent_cop / ledger.reference_rate") && transactionList.includes("CashFundingSheet"));
check("saved toast does not cover the top strip", /bottom: "calc\(clamp\(196px, 34dvh, 280px\)/.test(trip));

// Daily chart and Stats sums (cf/src/live/trip_stats.ts).
{
  const so = join(root, "tests/tmp/trip_stats.mjs");
  execFileSync(join(root, "cf/node_modules/.bin/esbuild"), [join(root, "cf/src/live/trip_stats.ts"), "--bundle", "--format=esm", "--log-level=warning", "--outfile=" + so]);
  const { daySeries, dayAverage, groupBy, biggest } = await import(pathToFileURL(so).href);
  const rows = [
    { id: "a", kind: "spend", date: "2026-01-02", usd: 30, days: 3, category: "Lodging" },
    { id: "b", kind: "card", date: "2026-01-02", usd: 12.5, category: "Food" },
    { id: "c", kind: "card", date: "2026-01-03", usd: -2.5, category: "Food" },
    { id: "d", kind: "spend", date: "2026-01-06", usd: 4, category: "" },
    { id: "e", kind: "funding", date: "2026-01-01", usd: 100, category: "" },
    { id: "f", kind: "topup", date: "2026-01-01", usd: 50, category: "" },
  ];
  const s = daySeries(rows, "2026-01-01", "2026-01-04", "Not sorted");
  const day = (d) => s.find((x) => x.date === d);
  check("series covers every trip day plus days outside it", s.map((x) => x.date).join() === "2026-01-01,2026-01-02,2026-01-03,2026-01-04,2026-01-06" && day("2026-01-06").inTrip === false);
  check("money coming in is not spending", day("2026-01-01").total === 0);
  check("a 3-day cash spend is split over its days", day("2026-01-02").total === 22.5 && day("2026-01-04").total === 10);
  check("a refund lowers its day", day("2026-01-03").total === 7.5);
  check("day parts are by subcategory, unsorted named", day("2026-01-06").parts[0].key === "Not sorted" && day("2026-01-02").parts[0].key === "Food");
  check("average over trip days so far", dayAverage(s, "2026-01-02") === 11.25 && dayAverage(s, "2026-02-01") === 10);
  const subs = groupBy(rows, (e) => e.category || "Not sorted");
  check("groups add up spending only, largest first", subs.map((g) => g.key + ":" + g.usd + ":" + g.count).join() === "Lodging:30:1,Food:10:2,Not sorted:4:1");
  const kinds = groupBy(rows, (e) => (e.kind === "card" ? "card" : "cash"));
  check("cash or card", kinds.map((g) => g.key + ":" + g.usd).join() === "cash:34,card:10");
  check("biggest skips refunds and money in", biggest(rows, 3).map((e) => e.id).join() === "a,b,d");
}

if (failed) { console.error(failed + " failed"); process.exit(1); }
console.log("\nAll trip UI tests passed.");
