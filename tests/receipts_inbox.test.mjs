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

if (failed) { console.error(failed + " failed"); process.exit(1); }
console.log("\nAll receipts inbox tests passed.");
