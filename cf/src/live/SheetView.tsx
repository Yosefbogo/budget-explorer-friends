// Sheet: one month's spending laid out like a spreadsheet. Each category is a column (swipe
// sideways for more) with its total on top and its charges underneath. × takes a charge out
// of this view only: the column and the month total update, nothing is written, and "Put
// back" brings everything back. Tapping a charge opens the usual transaction sheet.
// Rows and their money kind come from the shared activity (server money rules); the same
// charges as Snapshot's "Spent" (isMonthlySpend: spending and refunds, trips left out).
// Code adds up the cells shown. Text only, never HTML.
import { useEffect, useMemo, useState } from "react";
import { Item, afterStart, isMonthlySpend, round2, useActivity } from "./activity";
import { START_DATE } from "./config";
import { thisMonth, usd } from "./format";
import MonthPicker from "./MonthPicker";
import { TransactionSheet } from "./TransactionRow";
import { Banner, CategoryIcon, Loading, linkBtn } from "./ui";
import { showToast } from "./toast";

const REMOVED_KEY = "bx-sheet-removed"; // this visit only (sessionStorage)
const COL_W = 156;

function loadRemoved(): string[] {
  try { const v = JSON.parse(sessionStorage.getItem(REMOVED_KEY) || "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch (e) { return []; }
}
function saveRemoved(ids: string[]) {
  try { sessionStorage.setItem(REMOVED_KEY, JSON.stringify(ids.slice(-1000))); } catch (e) {}
}

// Spending sign for a cell: a charge is positive, a refund negative.
const spent = (it: Item) => -it.amt;
function money(n: number): string { return (n < 0 ? "+" : "") + usd(n); }
function shortDay(d: string): string {
  const m = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(d.slice(5, 7)) - 1] || "";
  return m + " " + Number(d.slice(8, 10));
}

export default function SheetView() {
  const { data, err, loading, refresh } = useActivity();
  const [month, setMonth] = useState(thisMonth());
  const [removed, setRemoved] = useState<string[]>(loadRemoved);
  const [openId, setOpenId] = useState("");
  useEffect(() => { saveRemoved(removed); }, [removed]);

  const monthItems = useMemo(() => (data ? data.items.filter((it) => it.d.slice(0, 7) === month && afterStart(it) && isMonthlySpend(it)) : []), [data, month]);
  const gone = useMemo(() => new Set(removed), [removed]);
  const shown = monthItems.filter((it) => !gone.has(it.id));
  const removedHere = monthItems.length - shown.length;
  const columns = useMemo(() => {
    const groups = new Map<string, Item[]>();
    for (const it of shown) {
      const name = (it.cat || "").trim() || "Uncategorized";
      const list = groups.get(name) || [];
      list.push(it);
      groups.set(name, list);
    }
    return [...groups.entries()].map(([name, items]) => ({
      name,
      items: items.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : spent(b) - spent(a))),
      total: round2(items.reduce((t, it) => t + spent(it), 0)),
    })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  }, [shown.map((x) => x.id).join(",")]);
  const total = round2(shown.reduce((t, it) => t + spent(it), 0));

  const remove = (it: Item) => {
    setRemoved((r) => (r.includes(it.id) ? r : [...r, it.id]));
    showToast("Took " + (it.mer || "the charge") + " out of this view.", { label: "Undo", run: () => setRemoved((r) => r.filter((x) => x !== it.id)) });
  };
  const putBack = () => {
    const ids = new Set(monthItems.map((it) => it.id));
    setRemoved((r) => r.filter((x) => !ids.has(x)));
  };

  if (err) return <Banner text={err} />;
  if (loading && !data) return <Loading text="Loading the month…" />;

  return (
    <div data-sheet-view style={{ display: "grid", gap: 10, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 44 }}>
        <MonthPicker month={month} oldest={START_DATE.slice(0, 7)} onSelect={setMonth} />
        <span style={{ textAlign: "right", display: "grid" }}>
          <span style={{ fontSize: 12, fontWeight: 650, color: "var(--text2)", textTransform: "uppercase", letterSpacing: ".04em" }}>Spent</span>
          <strong data-sheet-total style={{ fontSize: 18, fontVariantNumeric: "tabular-nums" }}>{money(total)}</strong>
        </span>
      </div>
      {removedHere ? (
        <div role="status" style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 4px 4px 12px", borderRadius: 12, background: "var(--accent-subtle)", fontSize: 14 }}>
          <span style={{ flex: 1, minWidth: 0 }}>{removedHere === 1 ? "1 charge" : removedHere + " charges"} taken out of this view.</span>
          <button type="button" data-put-back onClick={putBack} style={{ ...linkBtn, fontWeight: 700 }}>Put back</button>
        </div>
      ) : null}
      {!columns.length ? (
        <p style={{ margin: "24px 0", textAlign: "center", color: "var(--text2)", fontSize: 15 }}>{monthItems.length ? "Every charge is taken out of this view." : "No spending this month."}</p>
      ) : (
        <div role="table" aria-label={"Spending by category, " + month} style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", margin: "0 -16px", padding: "0 16px 8px", scrollSnapType: "x proximity" }}>
          <div role="rowgroup" style={{ display: "flex", gap: 0, width: "max-content", border: "1px solid var(--hairline)", borderRadius: 12, overflow: "hidden" }}>
            {columns.map((c, ci) => (
              <div key={c.name} role="row" data-sheet-col={c.name} style={{ width: COL_W, flex: "0 0 " + COL_W + "px", borderLeft: ci ? "1px solid var(--hairline)" : 0, scrollSnapAlign: "start", display: "flex", flexDirection: "column" }}>
                <div role="columnheader" style={{ padding: "10px 10px 8px", background: "var(--surface)", borderBottom: "1px solid var(--hairline)", display: "grid", gap: 4 }}>
                  <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    <CategoryIcon name={c.name} size={22} />
                    <span style={{ fontSize: 13, fontWeight: 650, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.name}</span>
                  </span>
                  <strong style={{ fontSize: 16, fontVariantNumeric: "tabular-nums" }}>{money(c.total)}</strong>
                  <span style={{ fontSize: 11.5, color: "var(--text2)" }}>{c.items.length === 1 ? "1 charge" : c.items.length + " charges"}</span>
                </div>
                {c.items.map((it, i) => (
                  <div key={it.id} role="cell" data-sheet-cell={it.id} style={{ display: "flex", alignItems: "stretch", borderTop: i ? "1px solid var(--hairline)" : 0, minHeight: 52 }}>
                    <button type="button" onClick={() => setOpenId(it.id)} aria-label={"Open " + (it.mer || "charge") + ", " + money(spent(it))}
                      style={{ flex: 1, minWidth: 0, display: "grid", alignContent: "center", gap: 1, padding: "6px 0 6px 10px", border: 0, background: "transparent", color: "var(--text)", font: "inherit", textAlign: "left", cursor: "pointer" }}>
                      <span style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{it.mer || "(no name)"}</span>
                      <span style={{ display: "flex", justifyContent: "space-between", gap: 4, fontSize: 12, color: "var(--text2)" }}>
                        <span>{shortDay(it.d)}{it.pending ? " · pending" : ""}</span>
                        <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600, color: spent(it) < 0 ? "var(--success)" : "var(--text)" }}>{money(spent(it))}</span>
                      </span>
                    </button>
                    <button type="button" data-sheet-remove={it.id} onClick={() => remove(it)} aria-label={"Take " + (it.mer || "charge") + " out of this view"}
                      style={{ width: 40, flex: "0 0 40px", border: 0, background: "transparent", color: "var(--text2)", fontSize: 18, cursor: "pointer" }}>×</button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
      <p style={{ margin: 0, fontSize: 12, color: "var(--text2)" }}>× takes a charge out of this view only. Your books don't change. Swipe sideways for more categories.</p>
      {openId ? <TransactionSheet transactionId={openId} onClose={() => setOpenId("")} onChanged={refresh} /> : null}
    </div>
  );
}
