import React, { useEffect, useState } from "react";
import { todayISO } from "./format";
import { TAP, field } from "./ui";

const iso = (d: Date) => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
const parse = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10))) : null;
const pretty = (s: string) => { const d = parse(s); return d ? d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : ""; };

// Date range calendar (owner's rules, 2026-11-30): the first tap picks a day, a second tap picks
// the other end and highlights every day between, and nothing is applied until OK. OK with one
// day picked shows just that day. A third tap starts a new range. Cancel changes nothing.
// `open` / `onOpenChange` let a page open it directly (Filters' Custom chip does).
export default function CalendarRangePicker({ from, to, onChange, open: openProp, onOpenChange, hideField }: {
  from: string; to: string; onChange: (from: string, to: string) => void; open?: boolean; onOpenChange?: (open: boolean) => void; hideField?: boolean;
}) {
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const setOpen = (v: boolean) => { if (onOpenChange) onOpenChange(v); else setOpenState(v); };
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [month, setMonth] = useState(() => { const d = parse(from) || new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  useEffect(() => {
    if (!open) return;
    setStart(""); setEnd("");
    const d = parse(from) || new Date();
    setMonth(new Date(d.getFullYear(), d.getMonth(), 1));
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [open]);
  const offset = month.getDay(), count = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells = Array.from({ length: Math.ceil((offset + count) / 7) * 7 }, (_, i) => i - offset + 1);
  const move = (n: number) => setMonth((m) => new Date(m.getFullYear(), m.getMonth() + n, 1));
  const pick = (date: string) => {
    if (!start || end) { setStart(date); setEnd(""); return; }
    if (date < start) { setEnd(start); setStart(date); } else setEnd(date);
  };
  const ok = () => {
    if (start) onChange(start, end || start);
    setOpen(false);
  };
  // Before any tap, show the current range so it's clear what's selected.
  const showStart = start || from;
  const showEnd = start ? (end || start) : (to || from);
  const hint = !start ? "Tap a day" : !end ? pretty(start) + " · tap another day for a range, or OK" : pretty(start) + " – " + pretty(end);
  const label = from ? pretty(from) + (to && to !== from ? " – " + pretty(to) : "") : "Choose dates";
  return <div style={{ width: "100%", fontSize: 14 }}>
    {hideField ? null : <button type="button" aria-label="Choose transaction date range" aria-expanded={open} onClick={() => setOpen(true)} style={{ ...field, width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center", textAlign: "left", color: "var(--text)", fontFamily: "inherit", cursor: "pointer" }}><span>{label}</span><span aria-hidden="true">▦</span></button>}
    {open && <div style={{ position: "fixed", inset: 0, zIndex: 200, background: "rgba(0,0,0,.35)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }} onClick={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
      <div role="dialog" aria-modal="true" aria-label="Choose date range" style={{ width: "min(340px,100%)", boxSizing: "border-box", padding: 12, border: "1px solid var(--hairline)", borderRadius: 16, background: "var(--surface)", color: "var(--text)", boxShadow: "0 12px 36px rgba(0,0,0,.2)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
          <button type="button" aria-label="Previous month" onClick={() => move(-1)} style={nav}>‹</button><strong style={{ fontSize: 14 }}>{month.toLocaleDateString("en-US", { month: "long", year: "numeric" })}</strong><button type="button" aria-label="Next month" onClick={() => move(1)} style={nav}>›</button>
        </div>
        <p role="status" style={{ fontSize: 12, textAlign: "center", color: "var(--text2)", margin: "0 0 10px", minHeight: 16 }}>{hint}</p>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(7,minmax(0,1fr))", gap: 3, textAlign: "center" }}>
          {["S", "M", "T", "W", "T", "F", "S"].map((d, i) => <span key={i} style={{ fontSize: 11, padding: "6px 0", opacity: .6 }}>{d}</span>)}
          {cells.map((day, i) => {
            const valid = day > 0 && day <= count;
            if (!valid) return <span key={i} />;
            const date = iso(new Date(month.getFullYear(), month.getMonth(), day));
            const selected = !!showStart && (date === showStart || date === showEnd);
            const between = !!showStart && date > showStart && date < showEnd;
            return <button type="button" key={i} aria-label={date} aria-pressed={selected || between} onClick={() => pick(date)}
              style={{ border: date === todayISO() && !selected ? "1px solid var(--border)" : "1px solid transparent", background: selected ? "var(--accent)" : between ? "var(--accent-subtle)" : "transparent", color: selected ? "var(--on-accent)" : "var(--text)", borderRadius: 999, width: "100%", aspectRatio: "1", fontSize: 13, fontWeight: selected ? 700 : 400, cursor: "pointer", opacity: start ? 1 : (selected || between ? 0.85 : 1) }}>{day}</button>;
          })}
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", marginTop: 10 }}>
          <button type="button" onClick={() => setOpen(false)} style={foot}>Cancel</button>
          <button type="button" onClick={ok} style={{ ...foot, background: "var(--accent)", color: "var(--on-accent)", borderRadius: 999, padding: "0 20px" }}>OK</button>
        </div>
      </div>
    </div>}
  </div>;
}
const nav: React.CSSProperties = { border: 0, background: "transparent", color: "var(--text)", width: TAP, height: TAP, fontSize: 24, cursor: "pointer", borderRadius: 10 };
const foot: React.CSSProperties = { border: 0, background: "transparent", color: "var(--accent)", minHeight: TAP, padding: "0 10px", cursor: "pointer", font: "600 14px var(--font)" };
