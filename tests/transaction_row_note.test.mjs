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
check("arrow turns around while the note is open", /transform: hasNote && noteOpen \? "rotate\(180deg\)" : "none"/.test(src));
check("inline note shows under the row, aligned with the merchant name (44px past the icon, 0 on Stats)",
  /\{hasNote && noteOpen \? \(\s*<div data-inline-note style=\{\{ paddingLeft: hideCategory \? 0 : 44/.test(src));
check("long-press reorder still starts from anywhere on the row", /<div data-reorder-handle=\{reorder \? "" : undefined\}/.test(src));

if (failed) { console.error(failed + " failed"); process.exit(1); }
console.log("All transaction row note tests passed.");
