// Export (More -> Import & export -> Export), redesigned 2026-11-30: quick date chips (calendars
// only for Custom), type and status chips, the rest behind "More filters", and one Download
// button pinned above the tab bar. Same /api/books/export parameters as before.
import { useEffect, useState } from "react";
import CalendarDatePicker from "./CalendarDatePicker";
import { api, apiBase, explain, ApiError } from "./api";
import { START_DATE, START_LABEL } from "./config";
import { lastDayOfMonth, prettyDate, shiftMonth, thisMonth, todayISO } from "./format";
import { Banner, Cat, CategoryIcon, btn, chip, field, linkBtn, muted, pageStyle, primary } from "./ui";
import { CategoryPickerSheet } from "./TransactionRow";

export const AMOUNT = /^\d+(\.\d{1,2})?$/;
type Range = "month" | "last" | "since" | "all" | "custom";

const label: React.CSSProperties = { fontSize: 12, fontWeight: 700, letterSpacing: ".05em", textTransform: "uppercase", color: "var(--text2)", margin: "4px 0 8px" };
const card: React.CSSProperties = { border: "1px solid var(--hairline)", borderRadius: 16, padding: "12px 14px", background: "var(--bg)" };
const chipRow: React.CSSProperties = { display: "flex", gap: 6, flexWrap: "wrap" };
// Smaller chips than the app default: this page has many of them.
const small = (on: boolean): React.CSSProperties => ({ ...chip(on), flex: "0 0 auto", minHeight: 34, padding: "5px 12px", fontSize: 14 });

function rangeDates(r: Range): [string, string] {
  const m = thisMonth();
  if (r === "month") return [m + "-01", todayISO()];
  if (r === "last") { const p = shiftMonth(m, -1); return [p + "-01", lastDayOfMonth(p)]; }
  if (r === "since") return [START_DATE, todayISO()];
  return ["", ""];
}

export default function ExportPage() {
  const [range, setRange] = useState<Range>("month");
  const [from, setFrom] = useState(() => thisMonth() + "-01");
  const [to, setTo] = useState(() => todayISO());
  const [kind, setKind] = useState("");
  const [pending, setPending] = useState("");
  const [more, setMore] = useState(false);
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [categories, setCategories] = useState<string[]>([]);
  const [pickCats, setPickCats] = useState(false);
  const [exact, setExact] = useState("");
  const [min, setMin] = useState("");
  const [max, setMax] = useState("");
  const [cats, setCats] = useState<Cat[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => { api("/api/books/meta").then((r) => setCats(r.categories || [])).catch(() => {}); }, []);
  const pickRange = (r: Range) => {
    setRange(r); setCount(null);
    if (r !== "custom") { const [f, t] = rangeDates(r); setFrom(f); setTo(t); }
  };
  const extraCount = [name, note, exact, min, max].filter((v) => v.trim()).length + (categories.length ? 1 : 0);

  const params = () => {
    const p = new URLSearchParams();
    p.set("from", from || "1900-01-01");
    p.set("to", to || todayISO());
    for (const [k, v] of Object.entries({ name, note, exact, min, max, kind, pending })) if (v.trim()) p.set(k, v.trim());
    for (const c of categories) p.append("category", c);
    return p;
  };
  const download = async () => {
    setErr(""); setCount(null);
    if (from && to && from > to) { setErr("The start date is after the end date."); return; }
    for (const value of [exact, min, max]) if (value.trim() && !AMOUNT.test(value.trim())) { setErr("Amounts must be positive numbers with up to two decimals."); return; }
    if (min && max && Number(min) > Number(max)) { setErr("The minimum is more than the maximum."); return; }
    setBusy(true);
    try {
      const res = await fetch(apiBase() + "/api/books/export?" + params(), { cache: "no-store", redirect: "manual" });
      if (res.type === "opaqueredirect") throw new ApiError("signed-out");
      if (!res.ok) {
        let data: any = null;
        try { data = await res.json(); } catch {}
        if (data?.error === "range-too-large") throw new Error("Too many matching transactions. Pick a shorter range and try again.");
        throw new ApiError(data?.error || "request-failed", data);
      }
      const csv = await (await res.blob()).text();
      setCount(Math.max(0, csv.trimEnd().split(/\r?\n/).length - 1));
      const href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = href; a.download = "budget-export-" + (from || "all") + "-to-" + (to || todayISO()) + ".csv";
      document.body.appendChild(a); a.click(); a.remove();
      window.setTimeout(() => URL.revokeObjectURL(href), 10000);
    } catch (e) { setErr(e instanceof ApiError ? explain(e) : e instanceof Error ? e.message : "Export failed."); }
    finally { setBusy(false); }
  };
  const input = (text: string, value: string, set: (v: string) => void, placeholder: string, mode?: "decimal") => (
    <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13, minWidth: 0 }}>
      <span style={{ color: "var(--text2)" }}>{text}</span>
      <input value={value} inputMode={mode} onChange={(e) => { set(e.target.value); setCount(null); }} placeholder={placeholder} style={{ ...field, width: "100%", boxSizing: "border-box" }} />
    </label>
  );
  const rangeText = !from && !to ? "All dates" : (from ? prettyDate(from) : "the beginning") + " – " + (to ? prettyDate(to) : "today");
  const reset = () => { pickRange("month"); setKind(""); setPending(""); setName(""); setNote(""); setCategories([]); setExact(""); setMin(""); setMax(""); setCount(null); setErr(""); };

  return (
    <div data-screen="export" style={{ ...pageStyle, gap: 12, paddingTop: 8 }}>
      <section style={card} aria-label="Dates">
        <div style={label}>Dates</div>
        <div style={chipRow}>
          {([["month", "This month"], ["last", "Last month"], ["since", START_LABEL], ["all", "All time"], ["custom", "Custom"]] as [Range, string][]).map(([r, text]) => (
            <button key={r} type="button" aria-pressed={range === r} onClick={() => pickRange(r)} style={small(range === r)}>{text}</button>
          ))}
        </div>
        {range === "custom" ? (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10, marginTop: 10 }}>
            <CalendarDatePicker label="From" value={from} onChange={(v) => { setFrom(v); setCount(null); }} />
            <CalendarDatePicker label="To" value={to} onChange={(v) => { setTo(v); setCount(null); }} />
          </div>
        ) : <p style={{ ...muted, marginTop: 8 }}>{rangeText}</p>}
      </section>

      <section style={card} aria-label="What to include">
        <div style={label}>What to include</div>
        <div style={chipRow}>
          {[["", "Everything"], ["spend", "Spending"], ["income", "Income"], ["refund", "Refunds"], ["transfer", "Transfers"], ["unfiled", "Unfiled money in"]].map(([v, text]) => (
            <button key={text} type="button" aria-pressed={kind === v} onClick={() => { setKind(v); setCount(null); }} style={small(kind === v)}>{text}</button>
          ))}
        </div>
        <div style={{ ...chipRow, marginTop: 10 }}>
          {[["", "Posted and pending"], ["0", "Posted only"], ["1", "Pending only"]].map(([v, text]) => (
            <button key={text} type="button" aria-pressed={pending === v} onClick={() => { setPending(v); setCount(null); }} style={small(pending === v)}>{text}</button>
          ))}
        </div>
      </section>

      <section style={card} aria-label="More filters">
        <button type="button" aria-expanded={more} onClick={() => setMore(!more)}
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", minHeight: 36, padding: 0, border: 0, background: "transparent", color: "var(--text)", font: "inherit", cursor: "pointer" }}>
          <span style={{ ...label, margin: 0 }}>More filters{extraCount ? " · " + extraCount : ""}</span>
          <span aria-hidden="true" style={{ color: "var(--text2)" }}>{more ? "▴" : "▾"}</span>
        </button>
        {more ? (
          <div style={{ display: "grid", gap: 10, marginTop: 8 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13 }}>
              <span style={{ color: "var(--text2)" }}>Categories</span>
              <button type="button" onClick={() => setPickCats(true)} aria-label={"Categories: " + (categories.length ? categories.join(", ") : "any")}
                style={{ ...btn, display: "flex", alignItems: "center", gap: 10, width: "100%", borderRadius: 10, justifyContent: "flex-start", boxSizing: "border-box" }}>
                {categories.length === 1 ? <CategoryIcon name={categories[0]} /> : null}
                <span style={{ flex: 1, textAlign: "left", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: categories.length ? "var(--text)" : "var(--text2)", fontWeight: categories.length ? 600 : 400 }}>
                  {categories.length ? (categories.length <= 2 ? categories.join(", ") : categories.slice(0, 2).join(", ") + " +" + (categories.length - 2)) : "Any category"}
                </span>
                <span aria-hidden="true" style={{ color: "var(--text2)" }}>›</span>
              </button>
            </div>
            {pickCats ? <CategoryPickerSheet multi title="Categories to include" categories={cats} selected={categories}
              onDone={(names) => { setCategories(names); setPickCats(false); setCount(null); }} onClose={() => setPickCats(false)} /> : null}
            {input("Name contains", name, setName, "e.g. Amazon")}
            {input("Note contains", note, setNote, "Any note text")}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
              {input("Exact $", exact, setExact, "10.00", "decimal")}
              {input("Min $", min, setMin, "Any", "decimal")}
              {input("Max $", max, setMax, "Any", "decimal")}
            </div>
            <p style={{ ...muted, fontSize: 12 }}>Amounts ignore direction, so $10 matches a charge and a refund.</p>
          </div>
        ) : null}
      </section>

      <Banner text={err} />
      <p style={{ ...muted, fontSize: 12, textAlign: "center" }}>A CSV spreadsheet with every column (date, counts-in month, merchant, amount, category, account, note…). Opens in Google Sheets or Excel.</p>

      <div style={{ position: "sticky", bottom: "var(--bx-nav-h, 0px)", display: "flex", alignItems: "center", gap: 10, padding: "10px 0 12px", background: "var(--bg)", borderTop: "1px solid var(--hairline)" }}>
        <button type="button" disabled={busy} onClick={download} style={{ ...primary, flex: 1 }}>{busy ? "Preparing…" : "Download CSV"}</button>
        <button type="button" onClick={reset} style={{ ...linkBtn, fontSize: 13 }}>Reset</button>
      </div>
      {count !== null ? <p role="status" style={{ margin: "-6px 0 0", fontSize: 13, textAlign: "center" }}>{count === 1 ? "1 transaction" : count + " transactions"} downloaded.</p> : null}
    </div>
  );
}
