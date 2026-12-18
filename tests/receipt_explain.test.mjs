#!/usr/bin/env node
// Why a receipt has no suggested charge (shared/receipt_matching.js explainReceiptNoMatch).
// Invented data only.
import { explainReceiptNoMatch as why, chooseMatches } from "../shared/receipt_matching.js";

let failed = 0;
function check(name, cond, detail) {
  if (cond) console.log("ok ", name);
  else { console.error("FAIL", name, detail === undefined ? "" : detail); failed++; }
}

const rec = { id: 7, amount: 42.5, txn_date: "2026-11-10", direction: "out", parse_status: "ok" };
const tx = (id, date, amount, extra = {}) => ({ transaction_id: id, date, amount, pending: 0, removed: 0, ...extra });

check("no amount", why({ ...rec, amount: null }, []).code === "no_amount");
check("no_amount status", why({ ...rec, parse_status: "no_amount" }, []).code === "no_amount");
check("no date", why({ ...rec, txn_date: null }, []).code === "no_date");
const old = why(rec, [], {}, "2026-12-01");
check("before bank history", old.code === "before_history" && old.first_date === "2026-12-01", JSON.stringify(old));
check("nothing with that amount", why(rec, [tx("a", "2026-11-10", 42.49 + 0.5)]).code === "none");
const off = why(rec, [tx("a", "2026-11-25", 42.5), tx("b", "2026-11-01", 42.5)]);
check("same amount but too many days away gives the nearest date", off.code === "date_off" && off.nearest_date === "2026-11-01", JSON.stringify(off));
check("same amount more than 30 days away is just none", why(rec, [tx("a", "2027-01-20", 42.5)]).code === "none");
check("pending", why(rec, [tx("a", "2026-11-11", 42.5, { pending: 1 })]).code === "pending");
check("wrong direction", why(rec, [tx("a", "2026-11-11", -42.5)]).code === "direction");
check("turned down", why(rec, [tx("a", "2026-11-11", 42.5)], { rejectedPairs: new Set(["7::a"]) }).code === "rejected");
check("taken by an accepted match", why(rec, [tx("a", "2026-11-11", 42.5)], { acceptedTx: new Set(["a"]) }).code === "taken");
check("held by another receipt's suggestion", why(rec, [tx("a", "2026-11-11", 42.5)], { claimedTx: new Set(["a"]) }).code === "taken");
check("removed charges do not count", why(rec, [tx("a", "2026-11-11", 42.5, { removed: 1 })]).code === "none");
// Agreement with chooseMatches: when explain says "waiting", matching does suggest it.
const free = [tx("a", "2026-11-11", 42.5)];
check("waiting means matching will suggest it",
  why(rec, free).code === "waiting" && chooseMatches([rec], free).some((m) => m.receipt_id === 7 && m.transaction_id === "a"));

if (failed) { console.error(failed + " failed"); process.exit(1); }
console.log("\nAll receipt explain tests passed.");
