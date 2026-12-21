#!/usr/bin/env node
// Shared transaction row (cf/src/live/TransactionRow.tsx), used on Transactions, Stats and others:
// on a row with a note, the right side (amount and down arrow) opens and closes the note right
// under the row and turns the arrow around, without opening Details; the rest of the row opens
// Details. Rows without a note are one button, as before. Renders the real component with
// invented data; no network, no real transactions.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(join(root, "tests/tmp"), { recursive: true });
const out = join(root, "tests/tmp/transaction_row_note.cjs");
execFileSync(join(root, "cf/node_modules/.bin/esbuild"), [join(root, "tests/transaction_row_note_entry.jsx"),
  "--bundle", "--format=cjs", "--platform=node", "--jsx=automatic", "--log-level=warning", "--outfile=" + out],
  { env: { ...process.env, NODE_PATH: join(root, "cf/node_modules") } });
const { React, renderToStaticMarkup, Row, useTransactionActions } = createRequire(import.meta.url)(out);

let failed = 0;
function check(name, cond, detail) {
  if (cond) console.log("ok ", name);
  else { console.error("FAIL", name, detail === undefined ? "" : detail); failed++; }
}

function Harness({ tx, hideCategory }) {
  const actions = useTransactionActions(() => {});
  return React.createElement(Row, { tx, categories: [], actions, hideCategory });
}
const mk = (id, note, extra = {}) => ({ transaction_id: id, date: "2026-12-01", merchant: "Shop " + id, category: "Groceries", amount: 12.5, note, ...extra });
const html = (tx, hideCategory = false) => renderToStaticMarkup(React.createElement(Harness, { tx, hideCategory }));
const buttons = (h) => (h.match(/<button\b/g) || []).length;

const withNote = html(mk("a", "Paid by Zelle"));
const noNote = html(mk("b", ""));
const blankNote = html(mk("c", "   "));
const receiptOnly = html(mk("d", "", { receipt_match: { receipt_id: "r", status: "accepted" } }));
const statsNote = html(mk("e", "Stats note"), true);

check("note row: the right side (amount and arrow) is its own button", /<button[^>]*data-note-toggle="true"[^>]*aria-expanded="false"[^>]*>/.test(withNote));
check("note row: two buttons, left opens Details", buttons(withNote) === 2 && /aria-haspopup="dialog"/.test(withNote));
const toggle = withNote.slice(withNote.indexOf("data-note-toggle"));
check("note toggle holds the amount and the down arrow", /−\$12\.50/.test(toggle) && /m6 9 6 6 6-6/.test(toggle));
check("note toggle is a full-height, generous tap area", /align-self:stretch/.test(toggle) && /min-height:44px/.test(toggle) && /padding:3px 2px 3px 16px/.test(toggle));
check("note is closed at first", !withNote.includes("data-inline-note"));
check("note toggle is labeled for screen readers", /aria-label="Show note for Shop a"/.test(withNote));

check("no-note row: one button covers the whole row", buttons(noNote) === 1 && !noNote.includes("data-note-toggle"));
check("blank note counts as no note", buttons(blankNote) === 1 && !blankNote.includes("data-note-toggle"));
check("receipt-only row keeps its arrow but has no note toggle", buttons(receiptOnly) === 1 && !receiptOnly.includes("data-note-toggle") && /m6 9 6 6 6-6/.test(receiptOnly));
check("Stats (hideCategory) note row gets the same right-side toggle", /data-note-toggle="true"/.test(statsNote));

const src = readFileSync(join(root, "cf/src/live/TransactionRow.tsx"), "utf8");
check("right-side tap stops there (no Details) and toggles the note",
  /data-note-toggle[\s\S]{0,400}onClick=\{\(e\) => \{ e\.stopPropagation\(\); actions\.setSwipedId\(""\); setNoteOpen\(!noteOpen\); \}\}/.test(src));
check("left side opens Details", /onKeyDown=\{reorderKeys\} onClick=\{openDetails\}/.test(src) && /const openDetails = \(\) => \{ actions\.setSwipedId\(""\); setSheet\("details"\); \};/.test(src));
check("Save note shows \"Note saved\" only after the save worked", /if \(await actions\.save\(tx, \{ note \}\)\) setNoteSaved\(true\)/.test(src) && /data-note-saved[\s\S]{0,300}"Note saved"/.test(src));
check("the saved message goes away after a few seconds or when typing again", /setTimeout\(\(\) => setNoteSaved\(false\), 2500\)/.test(src) && /setNote\(e\.target\.value\); setNoteSaved\(false\);/.test(src));
const toastSrc = readFileSync(join(root, "cf/src/live/toast.tsx"), "utf8");
const uiSrc = readFileSync(join(root, "cf/src/books_ui.tsx"), "utf8");
check("the Saved pop-up is mounted once in the app and fades on its own", /<Toaster \/>/.test(uiSrc) && /toast\.ms \|\| \(toast\.action \? 6000 : 2500\)/.test(toastSrc));
check("the pop-up sits above the tabs and above open sheets", /bottom: "calc\(var\(--bx-nav-h, 0px\) \+ 12px\)", zIndex: 10000/.test(toastSrc));
check("every save shows a pop-up that says what changed", /"Filed as " \+ change\.category/.test(src) && /"Counts in " \+ monthName\(change\.budget_month, true\)/.test(src) && /showToast\(said\);/.test(src));
check("the rule offer rides on the pop-up, only after a category change", /response\.rule_offer && change\.category !== undefined && !change\.always/.test(src) && /label: "Make it a rule", run: \(\) => \{ setRuleOffer\(null\); save\(offer\.tx, \{ category: offer\.category, always: true \}\); \}/.test(src));
check("archiving shows Undo in the pop-up", /showToast\(said, \{ label: "Undo", run: \(\) => \{ setArchived\(ids, false\); \} \}\)/.test(src));
check("a charge opened from Receipts or Ask shows the rule and income offers in its sheet", /notices=\{actions\.ruleOffer \|\| actions\.incomeOffer \? <ActionNotices actions=\{actions\} \/> : null\}/.test(src) && /data-sheet-notices/.test(src));
check("a note save keeps its own line and gets no pop-up", /change\.note !== undefined && Object\.keys\(change\)\.length === 1/.test(src));
check("the old sticky Saved banner is gone from lists", !/<Banner text=\{actions\.message\}/.test(src) && !/<Banner text=\{actions\.message\}/.test(readFileSync(join(root, "cf/src/live/ArchivePage.tsx"), "utf8")));
const sheetSrc = readFileSync(join(root, "cf/src/live/SheetView.tsx"), "utf8");
const txViewSrc = readFileSync(join(root, "cf/src/live/TransactionsPage.tsx"), "utf8");
check("Transactions has a Sheet view next to All, Spending and Income", /\["sheet", "Sheet"\]/.test(txViewSrc) && /if \(view === "sheet"\) return \(/.test(txViewSrc));
check("Sheet uses the same charges as Snapshot's Spent (server kinds, trips left out)", /afterStart\(it\) && isMonthlySpend\(it\)/.test(sheetSrc));
check("Sheet: a row per category, with the total of the cells shown", /\(it\.cat \|\| ""\)\.trim\(\) \|\| "Uncategorized"/.test(sheetSrc) && /const sum = \(list: Item\[\] \| undefined\) => round2\(\(list \|\| \[\]\)\.reduce\(\(t, it\) => t \+ spent\(it\)/.test(sheetSrc));
check("Sheet: × takes a charge out of the view only, kept for this visit, with Put back", /sessionStorage\.setItem\(REMOVED_KEY/.test(sheetSrc) && !/api\(/.test(sheetSrc) && /data-put-back/.test(sheetSrc));
check("Sheet: tapping a charge opens the usual transaction sheet", /<TransactionSheet transactionId=\{openId\}/.test(sheetSrc));
check("Sheet: each category is a row, its name pinned on the left", /data-sheet-row=/.test(sheetSrc) && /position: "sticky", left: 0/.test(sheetSrc) && !/data-sheet-col=/.test(sheetSrc));
check("Sheet: one column per month from the budget start to this month, with each month's total", /monthRange\(START_DATE\.slice\(0, 7\), now\)/.test(sheetSrc) && /data-sheet-month-total=/.test(sheetSrc) && /it\.d\.slice\(0, 7\)/.test(sheetSrc));
check("Sheet: tapping a month cell lists its charges, each with × (view only)", /data-sheet-cell-list/.test(sheetSrc) && /data-sheet-remove=\{it\.id\}/.test(sheetSrc));
const incomeSrc = readFileSync(join(root, "cf/src/live/IncomePage.tsx"), "utf8");
check("Income: a 'No source yet' filter shows only deposits still to sort", /const needsSource = \(t: Txn\) => !t\.category \|\| !t\.income_source;/.test(incomeSrc) && /data-income-todo/.test(incomeSrc) && /const listed = onlyTodo \? todo : rows;/.test(incomeSrc));
const pickerSrc = readFileSync(join(root, "cf/src/live/MonthPicker.tsx"), "utf8");
check("Month dial has visible ‹ › arrows, 44px round buttons", /data-month-prev/.test(pickerSrc) && /data-month-next/.test(pickerSrc) && /const ARROW_W = 44;/.test(pickerSrc) && !/style=\{hidden\}/.test(pickerSrc));
check("Transactions: in a month view just the count number sits right of the month arrows", /<MonthPicker month=\{viewMonth\}[^\n]*\/>\s*\{\/\*[^\n]*\*\/\}\s*<span data-tx-count[^>]*>\{loading \? "…" : facets\.total\}<\/span>/.test(txViewSrc));
check("Month dial sits snug between its arrows unless it shows a year", /const SNUG = 116;/.test(pickerSrc) && /width: winW/.test(pickerSrc));
const tripSrc = readFileSync(join(root, "cf/src/live/TripPage.tsx"), "utf8");
check("Trip: deleting test entries asks in the site's style, not the browser pop-up", !/window\.confirm/.test(tripSrc) && /data-confirm-delete-test/.test(tripSrc) && /onClick=\{\(\) => setConfirmDeleteTest\(true\)\}/.test(tripSrc));
check("arrow turns around while the note is open", /transform: hasNote && noteOpen \? "rotate\(180deg\)" : "none"/.test(src));
check("inline note shows under the row, aligned with the merchant name (44px past the icon, 0 on Stats)",
  /\{hasNote && noteOpen \? \(\s*<div data-inline-note style=\{\{ paddingLeft: hideCategory \? 0 : 44/.test(src));
check("long-press reorder still starts from anywhere on the row", /<div data-reorder-handle=\{reorder \? "" : undefined\}/.test(src));

if (failed) { console.error(failed + " failed"); process.exit(1); }
console.log("All transaction row note tests passed.");
