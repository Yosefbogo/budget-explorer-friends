#!/usr/bin/env node
// Gmail-style Receipts inbox helpers (cf/src/live/receipts_inbox.ts). Fake data only.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(join(root, "tests/tmp"), { recursive: true });
const out = join(root, "tests/tmp/receipts_inbox.mjs");
execFileSync(join(root, "cf/node_modules/.bin/esbuild"), [join(root, "cf/src/live/receipts_inbox.ts"), "--bundle", "--format=esm", "--log-level=warning", "--outfile=" + out]);
const m = await import(pathToFileURL(out).href);

let failed = 0;
function check(name, cond, detail) {
  if (cond) console.log("ok ", name);
  else { console.error("FAIL", name, detail === undefined ? "" : detail); failed++; }
}

check("parseFrom reads a display name and address",
  JSON.stringify(m.parseFrom('"Amazon.com" <auto-confirm@amazon.com>')) === JSON.stringify({ name: "Amazon.com", address: "auto-confirm@amazon.com" }));
check("parseFrom reads a bare address", m.parseFrom("no.reply@chase.com").address === "no.reply@chase.com" && m.parseFrom("no.reply@chase.com").name === "");

check("sender prefers the counterparty", m.senderName({ id: 1, counterparty: "Alex Taylor", merchant: "Zelle", from_addr: "no.reply@chase.com" }) === "Alex Taylor");
check("sender falls back to the merchant", m.senderName({ id: 1, merchant: "Zelle", from_addr: "no.reply@chase.com" }) === "Zelle");
check("sender guesses a name from the address", m.senderName({ id: 1, from_addr: "auto-confirm@amazon.com" }) === "Amazon", m.senderName({ id: 1, from_addr: "auto-confirm@amazon.com" }));
check("sender skips an email-looking merchant", m.senderName({ id: 1, merchant: "receipts@cornercafe.test", from_addr: "receipts@cornercafe.test" }) === "Cornercafe",
  m.senderName({ id: 1, merchant: "receipts@cornercafe.test", from_addr: "receipts@cornercafe.test" }));
check("initial", m.senderInitial("zelle") === "Z" && m.senderInitial("") === "?");
check("hue is stable", m.senderHue("Zelle") === m.senderHue("zelle") && m.senderHue("Zelle") >= 0 && m.senderHue("Zelle") < 360);

const now = new Date("2026-12-07T20:00:00Z"); // 3:00 PM ET
check("time today shows the clock", m.inboxTime("2026-12-07T18:41:00Z", now) === "1:41 PM", m.inboxTime("2026-12-07T18:41:00Z", now));
check("earlier this year shows month and day", m.inboxTime("2026-11-12T15:00:00Z", now) === "Nov 12", m.inboxTime("2026-11-12T15:00:00Z", now));
check("last year shows the year", m.inboxTime("2025-12-03T15:00:00Z", now) === "Dec 3, 2025", m.inboxTime("2025-12-03T15:00:00Z", now));
check("late-night UTC is still today in ET", m.inboxTime("2026-12-08T02:30:00Z", now) === "9:30 PM", m.inboxTime("2026-12-08T02:30:00Z", now));
check("bad date is blank", m.inboxTime("nope", now) === "");

check("matched chip", m.chipKind({ id: 1, matches: [{ status: "accepted" }] }) === "matched" && m.chipKind({ id: 1, match_status: "matched" }) === "matched");
check("suggested chip", m.chipKind({ id: 1, match_status: "suggested", matches: [{ status: "suggested" }] }) === "suggested");
check("rejected suggestions count as unmatched", m.chipKind({ id: 1, matches: [{ status: "rejected" }] }) === "unmatched");
check("gmail confirmation is not a receipt", m.chipKind({ id: 1, parse_status: "gmail_verify" }) === "not_receipt");
check("deleted wins", m.chipKind({ id: 1, dismissed: 1, matches: [{ status: "accepted" }] }) === "deleted");
check("bold when not matched", m.isBold({ id: 1, match_status: "unmatched" }) && m.isBold({ id: 1, matches: [{ status: "suggested" }] }));
check("not bold when matched", !m.isBold({ id: 1, matches: [{ status: "accepted" }] }) && !m.isBold({ id: 1, parse_status: "gmail_verify" }));

const zelle = { id: 1, subject: "You received money with Zelle", counterparty: "Alex Taylor", amount: 42.5, memo: "Thanks!" };
check("search matches sender", m.matchesQuery(zelle, "alex"));
check("search matches amount", m.matchesQuery(zelle, "42.50"));
check("search needs every word", m.matchesQuery(zelle, "alex zelle") && !m.matchesQuery(zelle, "alex venmo"));
check("empty search matches all", m.matchesQuery(zelle, "  "));

check("email id from search", m.emailIdFromSearch("?email=12") === 12 && m.emailIdFromSearch("") === null && m.emailIdFromSearch("?email=abc") === null);
check("search with email keeps other params", m.searchWithEmail("?section=x", 5) === "?section=x&email=5" && m.searchWithEmail("?email=5&section=x", null) === "?section=x");

// Tabs (2026-12-18 revamp).
{
  const sug = { id: 1, matches: [{ transaction_id: "t1", status: "suggested" }] };
  const amb = { id: 2, matches: [{ transaction_id: "t1", status: "ambiguous" }, { transaction_id: "t2", status: "ambiguous" }] };
  const done = { id: 3, matches: [{ transaction_id: "t3", status: "accepted" }] };
  const none = { id: 4, matches: [] };
  const turnedDown = { id: 5, matches: [{ transaction_id: "t4", status: "rejected" }] };
  const setup = { id: 6, parse_status: "gmail_verify", matches: [] };
  check("tabs: suggested and several-charges rows wait in To review", m.tabOf(sug) === "review" && m.tabOf(amb) === "review");
  check("tabs: matched and no-match rows", m.tabOf(done) === "matched" && m.tabOf(none) === "none" && m.tabOf(turnedDown) === "none");
  check("tabs: setup mail is in no tab", m.tabOf(setup) === null && !m.inTab(setup, "review") && m.inTab(setup, "all"));
  const c = m.tabCounts([sug, amb, done, none, turnedDown]);
  check("tabs: counts", c.review === 2 && c.matched === 1 && c.none === 2 && c.all === 5, JSON.stringify(c));
  check("tabs: All counts only what the tabs show (not setup mail)", m.tabCounts([sug, { id: 50, parse_status: "gmail_verify" }]).all === 1);
  check("received day is the Eastern day", m.receivedDay("2026-12-18T03:30:00Z") === "2026-12-17" && m.receivedDay("2026-12-18") === "2026-12-18" && m.receivedDay("") === "");
}

{
  const now = new Date("2026-12-18T15:00:00Z");
  const both = m.rowDates({ id: 1, txn_date: "2026-12-12", received_at: "2026-12-15T20:41:00Z", direction: "out" }, now);
  check("row dates: charged and emailed", both === "Charged Dec 12 · Emailed Dec 15, 3:41 PM", both);
  const dep = m.rowDates({ id: 1, txn_date: "2026-12-12", received_at: "2026-12-15T20:41:00Z", direction: "in" }, now);
  check("row dates: money in says Deposited, never Bought", dep.startsWith("Deposited Dec 12"), dep);
  const same = m.rowDates({ id: 1, txn_date: "2026-12-15", received_at: "2026-12-15T20:41:00Z" }, now);
  check("row dates: same day shows only emailed", same === "Emailed Dec 15, 3:41 PM", same);
  check("row dates: last year shows the year", m.rowDates({ id: 1, txn_date: "2025-12-01" }, now) === "Dated Dec 1, 2025");
  check("no match text: no amount", /No amount/.test(m.noMatchText({ id: 1, parse_status: "no_amount" }, now)));
  check("no match text: too far", m.noMatchText({ id: 1, no_match: { code: "date_off", nearest_date: "2026-11-30" } }, now).includes("Nov 30"));
  check("no match text: before history", m.noMatchText({ id: 1, no_match: { code: "before_history", first_date: "2026-08-04" } }, now).includes("Aug 4"));
  check("no match text: unknown code falls back", m.noMatchText({ id: 1 }, now) === "No matching charge yet");
}

{
  // 2026-12-18: charges on Receipts open the same transaction view as Transactions, and
  // Match changes the row before the server answers.
  const { readFileSync } = await import("node:fs");
  const page = readFileSync(join(root, "cf/src/live/ReceiptsPage.tsx"), "utf8");
  const rowSrc = readFileSync(join(root, "cf/src/live/TransactionRow.tsx"), "utf8");
  check("Receipts opens charges in the shared TransactionSheet", /import \{ TransactionSheet \} from "\.\/TransactionRow"/.test(page) && /<TransactionSheet transactionId=\{chargeId\}/.test(page));
  check("TransactionSheet reuses the Transactions Details sheet", /export function TransactionSheet[\s\S]*<DetailsSheet /.test(rowSrc));
  const sm = page.slice(page.indexOf("const setMatch = async"), page.indexOf("const setMatch = async") + 1600);
  check("Receipts Match updates the row before the server call", sm.indexOf("setRows(") > -1 && sm.indexOf("setRows(") < sm.indexOf("await api("));
  const rm = rowSrc.slice(rowSrc.indexOf("const setReceiptMatch = async"), rowSrc.indexOf("const setReceiptMatch = async") + 1600);
  check("Transaction sheet Match updates before the server call", rm.indexOf("onChange()") > -1 && rm.indexOf("onChange()") < rm.indexOf("await api("));
  check("the email view labels where each detail comes from", /From the email/.test(page) && /From your bank/.test(page) && /What the site read from it/.test(page));
  check("the site never says Bought", !/Bought/.test(page) && !/"Bought/.test(readFileSync(join(root, "cf/src/live/receipts_inbox.ts"), "utf8")));
}

if (failed) { console.error(failed + " failed"); process.exit(1); }
console.log("\nAll receipts inbox tests passed.");
