// Sheet: spending laid out like a spreadsheet, to see each category over time. Each row is a
// category (name pinned on the left), each column a month (oldest on the left, this month on
// the right; swipe sideways for earlier months), and each cell is that category's spending
// that month. The top row is each month's total. Tapping a cell lists its charges; × takes a
// charge out of this view only (nothing is written) and "Put back" brings everything back.
// Rows and their money kind come from the shared activity (server money rules); the same
// charges as Snapshot's "Spent" (isMonthlySpend: spending and refunds, trips left out).
// Code adds up the cells shown. Text only, never HTML.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Item, afterStart, isMonthlySpend, round2, useActivity } from "./activity";
import { START_DATE } from "./config";
import { thisMonth, usd } from "./format";
import { BottomSheet, TransactionSheet } from "./TransactionRow";
import { Banner, CategoryIcon, Loading, linkBtn } from "./ui";
import { showToast } from "./toast";

const REMOVED_KEY = "bx-sheet-removed"; // this visit only (sessionStorage)
const HEAD_W = 124; // pinned category cell on the left
const CELL_W = 88; // one month
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function loadRemoved(): string[] {
  try { const v = JSON.parse(sessionStorage.getItem(REMOVED_KEY) || "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch (e) { return []; }
}
function saveRemoved(ids: string[]) {
  try { sessionStorage.setItem(REMOVED_KEY, JSON.stringify(ids.slice(-1000))); } catch (e) {}
}

// Spending sign for a cell: a charge is positive, a refund negative.
const spent = (it: Item) => -it.amt;
function money(n: number): string { return (n < 0 ? "+" : "") + usd(n); }
// Whole dollars in the grid so a month fits in one cell; the list under a cell shows cents.
function cellMoney(n: number): string {
  const s = Math.round(Math.abs(n)).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  return (n < 0 ? "+" : "") + s;
}
function monthLabel(ym: string): string { return (MONTHS[Number(ym.slice(5, 7)) - 1] || "") + " \u2019" + ym.slice(2, 4); }
function monthLong(ym: string): string { return (LONG[Number(ym.slice(5, 7)) - 1] || "") + " " + ym.slice(0, 4); }
function shortDay(d: string): string { return (MONTHS[Number(d.slice(5, 7)) - 1] || "") + " " + Number(d.slice(8, 10)); }
function nextMonth(ym: string): string {
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
  return m === 12 ? (y + 1) + "-01" : y + "-" + String(m + 1).padStart(2, "0");
}
// Every month from the budget start through this month, oldest first.
function monthRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let ym = from; ym <= to && out.length < 240; ym = nextMonth(ym)) out.push(ym);
  return out;
}
const catOf = (it: Item) => (it.cat || "").trim() || "Uncategorized";

export default function SheetView() {
  const { data, err, loading, refresh } = useActivity();
  const [removed, setRemoved] = useState<string[]>(loadRemoved);
  const [cell, setCell] = useState<{ cat: string; ym: string } | null>(null);
  const [openId, setOpenId] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { saveRemoved(removed); }, [removed]);

  const now = thisMonth();
  const items = useMemo(() => (data ? data.items.filter((it) => afterStart(it) && isMonthlySpend(it) && it.d.slice(0, 7) <= now) : []), [data, now]);
  const months = useMemo(() => monthRange(START_DATE.slice(0, 7), now), [now]);
  const gone = useMemo(() => new Set(removed), [removed]);
  const shown = items.filter((it) => !gone.has(it.id));
  const removedCount = items.length - shown.length;

  const grid = useMemo(() => {
    const cells = new Map<string, Map<string, Item[]>>(); // category -> month -> charges
    for (const it of shown) {
      const cat = catOf(it), ym = it.d.slice(0, 7);
      const byMonth = cells.get(cat) || new Map<string, Item[]>();
      const list = byMonth.get(ym) || [];
      list.push(it);
      byMonth.set(ym, list);
      cells.set(cat, byMonth);
    }
    const sum = (list: Item[] | undefined) => round2((list || []).reduce((t, it) => t + spent(it), 0));
    const rows = [...cells.entries()].map(([name, byMonth]) => {
      const perMonth = months.map((ym) => ({ ym, total: sum(byMonth.get(ym)), count: (byMonth.get(ym) || []).length }));
      return { name, byMonth, perMonth, total: round2(perMonth.reduce((t, c) => t + c.total, 0)) };
    }).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    const monthTotals = months.map((_, i) => round2(rows.reduce((t, r) => t + r.perMonth[i].total, 0)));
    return { rows, monthTotals };
  }, [shown.map((x) => x.id).join(","), months.join(",")]);

  // Open on this month: scroll the grid to its right end once it has drawn.
  const scrolled = useRef(false);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && !scrolled.current && grid.rows.length) { el.scrollLeft = el.scrollWidth; scrolled.current = true; }
  }, [grid.rows.length]);

  const remove = (it: Item) => {
    setRemoved((r) => (r.includes(it.id) ? r : [...r, it.id]));
    showToast("Took " + (it.mer || "the charge") + " out of this view.", { label: "Undo", run: () => setRemoved((r) => r.filter((x) => x !== it.id)) });
  };
  const putBack = () => {
    const ids = new Set(items.map((it) => it.id));
    setRemoved((r) => r.filter((x) => !ids.has(x)));
  };

  if (err) return <Banner text={err} />;
  if (loading && !data) return <Loading text="Loading your months…" />;

  const cellItems = cell ? (grid.rows.find((r) => r.name === cell.cat)?.byMonth.get(cell.ym) || []).slice().sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : spent(b) - spent(a))) : [];
  const cellTotal = round2(cellItems.reduce((t, it) => t + spent(it), 0));
  const headStyle: React.CSSProperties = { position: "sticky", left: 0, zIndex: 1, width: HEAD_W, flex: "0 0 " + HEAD_W + "px", padding: "8px 10px", background: "var(--surface)", borderRight: "1px solid var(--hairline)", display: "flex", alignItems: "center", gap: 6, minWidth: 0, boxSizing: "border-box" };
  const numStyle = (ym: string): React.CSSProperties => ({ width: CELL_W, flex: "0 0 " + CELL_W + "px", minHeight: 48, padding: "0 10px", display: "flex", alignItems: "center", justifyContent: "flex-end", fontVariantNumeric: "tabular-nums", fontSize: 14, borderLeft: "1px solid var(--hairline)", background: ym === now ? "var(--accent-subtle)" : "transparent", boxSizing: "border-box" });

  return (
    <div data-sheet-view style={{ display: "grid", gap: 10, minWidth: 0 }}>
      {removedCount ? (
        <div role="status" style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 4px 4px 12px", borderRadius: 12, background: "var(--accent-subtle)", fontSize: 14 }}>
          <span style={{ flex: 1, minWidth: 0 }}>{removedCount === 1 ? "1 charge" : removedCount + " charges"} taken out of this view.</span>
          <button type="button" data-put-back onClick={putBack} style={{ ...linkBtn, fontWeight: 700 }}>Put back</button>
        </div>
      ) : null}
      {!grid.rows.length ? (
        <p style={{ margin: "24px 0", textAlign: "center", color: "var(--text2)", fontSize: 15 }}>{items.length ? "Every charge is taken out of this view." : "No spending yet."}</p>
      ) : (
        <div ref={scroller} role="table" aria-label="Spending by category and month" style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", border: "1px solid var(--hairline)", borderRadius: 12 }}>
          <div role="rowgroup" style={{ width: "max-content", minWidth: "100%" }}>
            <div role="row" style={{ display: "flex", borderBottom: "1px solid var(--hairline)" }}>
              <div role="columnheader" style={{ ...headStyle, fontSize: 12, fontWeight: 650, color: "var(--text2)", textTransform: "uppercase", letterSpacing: ".04em" }}>Category</div>
              {months.map((ym) => (
                <div key={ym} role="columnheader" data-sheet-month={ym} style={{ ...numStyle(ym), minHeight: 40, fontSize: 12, fontWeight: 650, color: ym === now ? "var(--text)" : "var(--text2)" }}>{monthLabel(ym)}</div>
              ))}
            </div>
            <div role="row" data-sheet-totals style={{ display: "flex", borderBottom: "2px solid var(--hairline)" }}>
              <div role="rowheader" style={{ ...headStyle, fontSize: 14, fontWeight: 700 }}>Spent</div>
              {months.map((ym, i) => (
                <div key={ym} role="cell" data-sheet-month-total={ym} style={{ ...numStyle(ym), fontWeight: 700 }}>{cellMoney(grid.monthTotals[i])}</div>
              ))}
            </div>
            {grid.rows.map((r, ri) => (
              <div key={r.name} role="row" data-sheet-row={r.name} style={{ display: "flex", borderTop: ri ? "1px solid var(--hairline)" : 0 }}>
                <div role="rowheader" style={headStyle}>
                  <CategoryIcon name={r.name} size={20} />
                  <span style={{ fontSize: 13, fontWeight: 650, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.name}</span>
                </div>
                {r.perMonth.map((c) => c.count ? (
                  <button key={c.ym} type="button" role="cell" data-sheet-cell={r.name + "|" + c.ym} onClick={() => setCell({ cat: r.name, ym: c.ym })}
                    aria-label={r.name + ", " + monthLong(c.ym) + ": " + money(c.total) + ", " + (c.count === 1 ? "1 charge" : c.count + " charges")}
                    style={{ ...numStyle(c.ym), border: 0, borderLeft: "1px solid var(--hairline)", color: c.total < 0 ? "var(--success)" : "var(--text)", font: "inherit", fontSize: 14, fontVariantNumeric: "tabular-nums", cursor: "pointer" }}>{cellMoney(c.total)}</button>
                ) : (
                  <div key={c.ym} role="cell" style={{ ...numStyle(c.ym), color: "var(--text2)" }}>–</div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
      <p style={{ margin: 0, fontSize: 12, color: "var(--text2)" }}>Each row is a category, each column a month. Swipe sideways for earlier months. Tap an amount to see its charges; × takes one out of this view only. Your books don't change.</p>
      {cell ? (
        <BottomSheet title={cell.cat + " · " + monthLong(cell.ym)} onClose={() => setCell(null)}>
          <div data-sheet-cell-list style={{ display: "grid" }}>
            <div style={{ display: "flex", justifyContent: "space-between", padding: "0 0 8px", fontSize: 14, color: "var(--text2)" }}>
              <span>{cellItems.length === 1 ? "1 charge" : cellItems.length + " charges"}</span>
              <strong style={{ color: "var(--text)", fontVariantNumeric: "tabular-nums" }}>{money(cellTotal)}</strong>
            </div>
            {!cellItems.length ? <p style={{ margin: "12px 0", color: "var(--text2)", fontSize: 14 }}>Nothing left here.</p> : null}
            {cellItems.map((it) => (
              <div key={it.id} data-sheet-charge={it.id} style={{ display: "flex", alignItems: "stretch", borderTop: "1px solid var(--hairline)", minHeight: 52 }}>
                <button type="button" onClick={() => { setCell(null); setOpenId(it.id); }} aria-label={"Open " + (it.mer || "charge") + ", " + money(spent(it))}
                  style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 8, padding: "6px 0", border: 0, background: "transparent", color: "var(--text)", font: "inherit", textAlign: "left", cursor: "pointer" }}>
                  <span style={{ flex: 1, minWidth: 0, display: "grid" }}>
                    <span style={{ fontSize: 15, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{it.mer || "(no name)"}</span>
                    <span style={{ fontSize: 13, color: "var(--text2)" }}>{shortDay(it.d)}{it.pending ? " · pending" : ""}</span>
                  </span>
                  <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600, color: spent(it) < 0 ? "var(--success)" : "var(--text)" }}>{money(spent(it))}</span>
                </button>
                <button type="button" data-sheet-remove={it.id} onClick={() => remove(it)} aria-label={"Take " + (it.mer || "charge") + " out of this view"}
                  style={{ width: 44, flex: "0 0 44px", border: 0, background: "transparent", color: "var(--text2)", fontSize: 20, cursor: "pointer" }}>×</button>
              </div>
            ))}
          </div>
        </BottomSheet>
      ) : null}
      {openId ? <TransactionSheet transactionId={openId} onClose={() => setOpenId("")} onChanged={refresh} /> : null}
    </div>
  );
}
