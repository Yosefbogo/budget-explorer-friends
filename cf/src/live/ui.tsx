// Shared types, styles, and small components for the live pages.
// Colors always come from the theme variables in cf/src/index.html, so the
// Light, Dark, and Paper themes all apply here.
import React, { useEffect, useRef } from "react";
import { categoryVisual, tileStyle, usd } from "./format";

export type Cat = { name: string; group?: string; sort?: number | null; income?: boolean; internal?: boolean };
export type Account = { account_id: string; name: string; mask: string; type?: string; institution?: string; nickname?: string; status?: string };
export type Txn = {
  transaction_id: string;
  date?: string | null;
  amount?: number | null;
  merchant?: string;
  merchant_name?: string;
  name?: string;
  category?: string;
  note?: string;
  income_source?: string;
  pending?: number;
  account_name?: string;
  account_mask?: string;
  account_id?: string | null;
  flagged?: number;
  category_source?: string | null; // "user", "rule", "ai" (filed by AI, not yet confirmed) or null
  budget_month?: string; // "Count in month" (YYYY-MM), "" = the bank's month
  archived?: number;     // 1 = filed away; listed only when search or the filter asks, never in totals
  moved_out?: number;    // 1 = happened in the range shown but counts in another month (not in totals)
  archived_at?: string | null;
  archive_reason?: string | null;
  receipt_match?: any;
  receipt_matches?: any[];
};

export const ACCENT = "var(--accent)";
export const ON_ACCENT = "var(--on-accent)";

// ---------------------------------------------------------------------------
// The live design system. Every page builds from these so the app looks like one
// person made it. Rules:
//   - Anything you can tap is at least TAP (44px) tall. Use btn, primary, chip or
//     linkBtn as they are; do not shrink them with a local minHeight.
//   - Every page starts with <PageHeader>; sections use <Section>.
//   - Loading, empty and error states use <Loading>, <Empty> and <Banner>.
//   - Categories are drawn with <CategoryIcon> and colored with categoryColor().
//   - Amounts are drawn with <Money>.
//   - Colors come from theme variables (cf/src/index.html), never hex values.
export const TAP = 44;
export const GAP = 16;          // space between blocks on a page
export const RADIUS = 12;       // cards, menus, sheets

export const btn: React.CSSProperties = {
  minHeight: 44, padding: "0 14px", borderRadius: 999, border: "1px solid var(--hairline)",
  background: "transparent", color: "var(--text)", font: "500 14px var(--font)", cursor: "pointer",
};
export const primary: React.CSSProperties = {
  ...btn, background: ACCENT, color: ON_ACCENT, borderColor: ACCENT, fontWeight: 650,
};
export const linkBtn: React.CSSProperties = {
  minHeight: TAP, border: 0, background: "transparent", color: ACCENT, cursor: "pointer",
  padding: "0 4px", font: "600 14px var(--font)",
};
// Buttons that sit on top of a danger action.
export const dangerBtn: React.CSSProperties = { ...btn, color: "var(--danger)", borderColor: "var(--danger)" };
export function chip(on: boolean): React.CSSProperties {
  return {
    minHeight: TAP, padding: "0 14px", borderRadius: 999, flex: "0 0 auto", whiteSpace: "nowrap",
    border: "1px solid " + (on ? ACCENT : "var(--hairline)"),
    background: on ? ACCENT : "transparent", color: on ? ON_ACCENT : "var(--text)",
    font: (on ? "650 " : "500 ") + "14px var(--font)", cursor: "pointer", textAlign: "left",
  };
}
export const field: React.CSSProperties = {
  width: "100%", minHeight: 44, boxSizing: "border-box", borderRadius: 10,
  border: "1px solid var(--hairline)", background: "var(--bg)", color: "var(--text)",
  font: "400 16px var(--font)", padding: "0 12px",
};
export const card: React.CSSProperties = {
  border: "1px solid var(--hairline)", borderRadius: RADIUS, padding: 14, background: "var(--bg)", minWidth: 0,
};
export const muted: React.CSSProperties = { margin: 0, fontSize: 13, lineHeight: "18px", color: "var(--text2)" };
// A page: one column, the same spacing everywhere.
export const pageStyle: React.CSSProperties = { display: "flex", flexDirection: "column", gap: GAP, paddingTop: 12, minWidth: 0 };
// A horizontally scrolling row of chips (months, filters).
export const chipRow: React.CSSProperties = { display: "flex", gap: 8, overflowX: "auto", scrollbarWidth: "none", padding: "2px 0", minWidth: 0 };
// One line in a list: icon, text, amount.
export const listRow: React.CSSProperties = { display: "flex", alignItems: "center", gap: 10, minHeight: 52, padding: "8px 2px", borderBottom: "1px solid var(--hairline)" };
export const rowTitle: React.CSSProperties = { display: "block", fontSize: 15, fontWeight: 550, overflowWrap: "anywhere" };
export const rowMeta: React.CSSProperties = { display: "block", fontSize: 13, color: "var(--text2)", overflowWrap: "anywhere" };
export const amountStyle: React.CSSProperties = { fontSize: 15, fontWeight: 600, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flex: "0 0 auto" };
// Small capitalized label over a number (totals strips, stat cards).
export const statLabel: React.CSSProperties = { fontSize: 12, fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase", color: "var(--text2)" };

// Page title. Also names the browser tab, so you can tell which page you are on.
export function PageHeader(props: { title: string; sub?: React.ReactNode; actions?: React.ReactNode }) {
  useEffect(() => {
    const before = document.title;
    document.title = props.title + " · Budget";
    return () => { document.title = before; };
  }, [props.title]);
  if (!props.sub && !props.actions) return null;
  return (
    <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
      {props.sub ? <p style={{ ...muted, margin: 0, minWidth: 0, fontSize: 13, lineHeight: "18px" }}>{props.sub}</p> : null}
      {props.actions ? <div style={{ display: "flex", gap: 8, flex: "0 0 auto" }}>{props.actions}</div> : null}
    </div>
  );
}

export function Section(props: { title: string; hint?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <h3 style={{ margin: 0, fontSize: 17, lineHeight: "22px", fontWeight: 700 }}>{props.title}</h3>
        {props.actions}
      </div>
      {props.hint ? <p style={muted}>{props.hint}</p> : null}
      {props.children}
    </section>
  );
}

export function Loading(props: { text?: string }) {
  return <p role="status" style={{ ...muted, fontSize: 14, padding: "8px 0" }}>{props.text || "Loading…"}</p>;
}

export function Empty(props: { text: string }) {
  return <p style={{ ...muted, fontSize: 14, padding: "8px 0" }}>{props.text}</p>;
}

// One category icon for every page: a rounded tile with the category's symbol and hue.
export function CategoryIcon(props: { name: string; size?: number }) {
  const s = props.size || 34;
  const vis = categoryVisual(props.name || "Uncategorized");
  return (
    <span aria-hidden="true" style={{ width: s, height: s, flex: "0 0 " + s + "px", borderRadius: Math.round(s / 3), ...tileStyle(vis.hue), display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: Math.round(s * 0.5), lineHeight: 1 }}>
      {vis.symbol}
    </span>
  );
}

// The one color for a category (bars, donut slices). Same hue as its icon on every page.
export function categoryColor(name: string): string {
  return "hsl(" + categoryVisual(name || "Uncategorized").hue + " 60% var(--bar-l, 48%))";
}

// Amounts. kind "bank" takes Plaid's sign (positive = money out): −$12.00 or +$12.00 in green.
// kind "plain" shows the number as it is, with a minus when below zero.
export function Money(props: { value: number; kind?: "bank" | "plain"; style?: React.CSSProperties }) {
  const v = Number(props.value) || 0;
  let text: string, color = "var(--text)";
  if (props.kind === "plain") text = (v < 0 ? "−" : "") + usd(v);
  else if (v > 0) text = "−" + usd(v);
  else if (v < 0) { text = "+" + usd(v); color = "var(--success)"; }
  else text = usd(0);
  return <span style={{ ...amountStyle, color, ...props.style }}>{text}</span>;
}

export function Banner(props: { text: string; tone?: "danger" | "quiet" | "warn" }) {
  if (!props.text) return null;
  const color = props.tone === "quiet" ? "var(--text2)" : props.tone === "warn" ? "var(--dv1)" : "var(--danger)";
  return (
    <p role={props.tone === "quiet" ? "status" : "alert"} style={{ margin: 0, fontSize: 14, lineHeight: "20px", color, overflowWrap: "anywhere" }}>
      {props.text}
    </p>
  );
}

export function sortCategories(cats: Cat[]): Cat[] {
  return cats.slice().sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

// A native select is easier on phones than a long list of chips.
export function CategorySelect(props: { categories: Cat[]; label: string; placeholder: string; disabled?: boolean; onPick: (name: string) => void; style?: React.CSSProperties }) {
  return (
    <select
      aria-label={props.label}
      value=""
      disabled={props.disabled}
      onChange={(e) => { const name = e.target.value; if (name) props.onPick(name); }}
      style={{ ...field, color: ACCENT, fontWeight: 650, cursor: "pointer", ...props.style }}
    >
      <option value="">{props.placeholder}</option>
      {sortCategories(props.categories).map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
    </select>
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Modal behavior for a dialog: Escape closes, Tab stays inside, and focus goes
// back to whatever opened the dialog when it closes.
export function useDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    const first = ref.current && ref.current.querySelector<HTMLElement>(FOCUSABLE);
    if (first) first.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); closeRef.current(); return; }
      if (e.key !== "Tab" || !ref.current) return;
      const items = Array.from(ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const firstEl = items[0], lastEl = items[items.length - 1];
      if (e.shiftKey && document.activeElement === firstEl) { e.preventDefault(); lastEl.focus(); }
      else if (!e.shiftKey && document.activeElement === lastEl) { e.preventDefault(); firstEl.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (opener && typeof opener.focus === "function") opener.focus();
    };
  }, [open]);
  return ref;
}

export function Icon(props: { children: React.ReactNode; size?: number }) {
  const s = props.size || 21;
  return (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {props.children}
    </svg>
  );
}
