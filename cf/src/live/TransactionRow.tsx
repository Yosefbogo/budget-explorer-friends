import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, apiBase, explain } from "./api";
import { showToast } from "./toast";
import { hideCharges, unhideCharges, useHidden } from "./hidden";
import { invalidateActivity } from "./activity";
import { INCOME_SOURCES, applySiteSettings, rememberSiteSettings } from "./config";
import { accountDisplayName, amountLabel, prettyDate, usd } from "./format";
import { Banner, Cat, CategoryIcon, Icon, TAP, Txn, btn, field, linkBtn, primary } from "./ui";

// Row gestures (owner's choices, 2026-11-29):
//   * swipe left all the way (past a buzz) opens the category sheet, like Gmail's swipe
//     actions; a short swipe slides back. There is no swipe right (it fought Android's
//     Back gesture and archived too easily);
//   * a tap on any row opens Details in a bottom sheet (note, count-in month, income source,
//     email receipt, archive). The down arrow marks rows that have a note or an email receipt.
//     On a row with a note, the right side (amount and arrow) instead opens and closes the
//     note right under the row, and turns the arrow around; the rest of the row still opens Details;
//   * long-press still drags to reorder (useDayReorder).
// Sheets open on "click" (after the finger lifts) and ignore taps for a moment after opening,
// so the tap that opened a sheet can never land on a category inside it.
const GHOST_MS = 450;

const RECENT_KEY = "bx-recent-categories";
function recentCategories(): string[] {
  try { const v = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 6) : []; } catch { return []; }
}
function rememberCategory(name: string) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([name, ...recentCategories().filter((n) => n !== name)].slice(0, 6))); } catch {}
}

// A panel that slides up from the bottom. Keeps above the on-screen keyboard in Chrome
// (visualViewport) and in the Android app (which already shrinks the page).
export function BottomSheet(props: { title: string; wrapTitle?: boolean; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode }) {
  const openedAt = useRef(performance.now());
  const [shown, setShown] = useState(false);
  const [lift, setLift] = useState(0);
  const [room, setRoom] = useState(() => window.visualViewport?.height ?? window.innerHeight);
  useLayoutEffect(() => {
    const raf = requestAnimationFrame(() => setShown(true));
    const vv = window.visualViewport;
    const update = () => {
      const h = vv ? vv.height : window.innerHeight;
      setRoom(h);
      setLift(vv ? Math.max(0, window.innerHeight - (vv.height + vv.offsetTop)) : 0);
    };
    update();
    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") props.onClose(); };
    document.addEventListener("keydown", key);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      cancelAnimationFrame(raf);
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
      document.removeEventListener("keydown", key);
      document.body.style.overflow = prevOverflow;
    };
  }, []);
  const early = () => performance.now() - openedAt.current < GHOST_MS;
  return createPortal(
    <>
      <div onClick={() => { if (!early()) props.onClose(); }}
        style={{ position: "fixed", inset: 0, zIndex: 9998, background: "rgba(0,0,0,.35)", opacity: shown ? 1 : 0, transition: "opacity .18s" }} />
      <div role="dialog" aria-modal="true" aria-label={props.title}
        onClickCapture={(e) => { if (early()) { e.preventDefault(); e.stopPropagation(); } }}
        onTouchStart={(e) => e.stopPropagation()} onTouchMove={(e) => e.stopPropagation()} onTouchEnd={(e) => e.stopPropagation()}
        style={{ position: "fixed", left: 0, right: 0, bottom: lift, margin: "0 auto", maxWidth: 640, zIndex: 9999,
          maxHeight: Math.max(240, Math.min(room * 0.88, room - 24)), display: "flex", flexDirection: "column",
          background: "var(--bg)", color: "var(--text)", borderRadius: "16px 16px 0 0", boxShadow: "0 -8px 32px rgba(0,0,0,.25)",
          transform: shown ? "translateY(0)" : "translateY(100%)", transition: "transform .22s ease-out",
          paddingBottom: "env(safe-area-inset-bottom, 0px)" }}>
        <div aria-hidden="true" style={{ width: 40, height: 4, borderRadius: 2, background: "var(--hairline)", margin: "8px auto 0" }} />
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "4px 8px 4px 16px" }}>
          <h2 style={{ margin: 0, fontSize: 17, fontWeight: 650, minWidth: 0, ...(props.wrapTitle
            ? { overflowWrap: "anywhere" }
            : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }) }}>{props.title}</h2>
          <button type="button" aria-label="Close" onClick={props.onClose} style={{ ...linkBtn, minWidth: TAP, fontSize: 22, color: "var(--text2)", alignSelf: props.wrapTitle ? "flex-start" : undefined }}>×</button>
        </div>
        <div style={{ overflowY: "auto", overscrollBehavior: "contain", minHeight: 0, flex: "1 1 auto", padding: "0 16px 12px" }}>{props.children}</div>
        {props.footer ? <div style={{ borderTop: "1px solid var(--hairline)", padding: "0 16px" }}>{props.footer}</div> : null}
      </div>
    </>,
    document.body
  );
}

// The one category picker used everywhere on the site (owner's request 2026-11-30: every place
// that picks a category looks like this sheet). Single mode picks one and closes; multi mode
// shows checkboxes and a Done button. Same rows, icons, search and Recent list either way.
export function CategoryPickerSheet(props: {
  categories: (Cat | string)[]; title?: string; current?: string; selected?: string[]; multi?: boolean;
  onPick?: (name: string) => void; onDone?: (names: string[]) => void; onClose: () => void;
  footer?: React.ReactNode; onBack?: () => void; backLabel?: string;
}) {
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<string[]>(props.selected || []);
  const all = props.categories.map((c) => (typeof c === "string" ? c : c.name));
  const names = new Set(all);
  const recent = query || props.multi ? [] : recentCategories().filter((n) => names.has(n));
  const options = all.filter((n) => n.toLowerCase().includes(query.trim().toLowerCase())).sort((a, b) => a.localeCompare(b));
  const pick = (name: string) => {
    if (props.multi) { setChosen((xs) => (xs.includes(name) ? xs.filter((x) => x !== name) : [...xs, name])); return; }
    rememberCategory(name);
    props.onPick?.(name);
  };
  const row = (name: string, key: string) => {
    const on = props.multi ? chosen.includes(name) : name === props.current;
    return (
      <button key={key} type="button" onClick={() => pick(name)} aria-pressed={on}
        style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", minHeight: 48, padding: "0 4px", textAlign: "left", background: "transparent", border: 0, borderBottom: "1px solid var(--hairline)", color: on && !props.multi ? "var(--accent)" : "var(--text)", font: "inherit", fontSize: 15, cursor: "pointer" }}>
        <CategoryIcon name={name} />
        <span style={{ flex: 1, minWidth: 0 }}>{name}</span>
        {props.multi
          ? <span aria-hidden="true" style={{ width: 22, height: 22, borderRadius: 6, border: on ? 0 : "2px solid var(--border)", background: on ? "var(--accent)" : "transparent", color: "var(--on-accent)", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 14, fontWeight: 800, boxSizing: "border-box" }}>{on ? "✓" : ""}</span>
          : on ? <span aria-hidden="true">✓</span> : null}
      </button>
    );
  };
  const footer = props.multi ? (
    <div style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 52 }}>
      <button type="button" style={linkBtn} disabled={!chosen.length} onClick={() => setChosen([])}>Clear</button>
      <span style={{ flex: 1, fontSize: 13, color: "var(--text2)" }}>{chosen.length ? chosen.length + " chosen" : "Any category"}</span>
      <button type="button" style={primary} onClick={() => props.onDone?.(chosen)}>Done</button>
    </div>
  ) : props.footer;
  return (
    <BottomSheet title={props.title || "Category"} onClose={props.onClose} footer={footer}>
      {props.onBack ? <button type="button" onClick={props.onBack} style={{ ...linkBtn, paddingLeft: 0 }}>‹ {props.backLabel || "Back"}</button> : null}
      {/* No autofocus: the keyboard opens only when he taps Search. */}
      <input type="search" aria-label="Search categories" placeholder="Search categories" value={query} onChange={(e) => setQuery(e.target.value)}
        style={{ ...field, margin: "4px 0 8px" }} />
      {recent.length ? <div style={{ fontSize: 12, fontWeight: 650, color: "var(--text2)", textTransform: "uppercase", letterSpacing: 0.4, margin: "6px 0 2px" }}>Recent</div> : null}
      {recent.map((n) => row(n, "recent:" + n))}
      {recent.length ? <div style={{ fontSize: 12, fontWeight: 650, color: "var(--text2)", textTransform: "uppercase", letterSpacing: 0.4, margin: "14px 0 2px" }}>All categories</div> : null}
      {options.map((n) => row(n, "all:" + n))}
      {!options.length ? <div style={{ padding: 14, color: "var(--text2)" }}>No matching categories</div> : null}
    </BottomSheet>
  );
}

// A form field that shows the chosen category like the Details sheet does and opens the picker.
export function CategoryField(props: { categories: (Cat | string)[]; value: string; onChange: (name: string) => void; placeholder?: string; label?: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" aria-label={(props.label || "Category") + ": " + (props.value || props.placeholder || "none")} disabled={props.disabled} onClick={() => setOpen(true)}
        style={{ ...btn, display: "flex", alignItems: "center", gap: 10, width: "100%", borderRadius: 10, justifyContent: "flex-start", boxSizing: "border-box" }}>
        {props.value ? <CategoryIcon name={props.value} /> : null}
        <span style={{ flex: 1, textAlign: "left", color: props.value ? "var(--text)" : "var(--text2)", fontWeight: props.value ? 600 : 400 }}>{props.value || props.placeholder || "Choose a category"}</span>
        <Icon size={14}><path d="m9 6 6 6-6 6" /></Icon>
      </button>
      {open ? <CategoryPickerSheet categories={props.categories} title={props.label} current={props.value} onPick={(n) => { setOpen(false); props.onChange(n); }} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function CategorySheet(props: { categories: Cat[]; current: string; merchant: string; onPick: (name: string, always: boolean) => void; onClose: () => void; onBack?: () => void }) {
  const [always, setAlways] = useState(false);
  return (
    <CategoryPickerSheet categories={props.categories} current={props.current} onClose={props.onClose} onBack={props.onBack} backLabel="Back to details"
      onPick={(name) => props.onPick(name, always)}
      footer={
        <label style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 52, fontSize: 14, color: "var(--text2)" }}>
          <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} style={{ width: 20, height: 20 }} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Always use for {props.merchant}</span>
        </label>
      } />
  );
}

// Income tab: the swipe picks where the money came from (the category is Income already).
function SourceSheet(props: { current: string; busy: boolean; error: string; onPick: (source: string, create?: boolean) => void; onNotIncome: () => void; onClose: () => void }) {
  const [custom, setCustom] = useState("");
  const known = INCOME_SOURCES.filter(Boolean);
  const row = (name: string) => (
    <button key={name} type="button" disabled={props.busy} onClick={() => props.onPick(name)} aria-pressed={name === props.current}
      style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", minHeight: 48, padding: "0 4px", textAlign: "left", background: "transparent", border: 0, borderBottom: "1px solid var(--hairline)", color: name === props.current ? "var(--accent)" : "var(--text)", font: "inherit", fontSize: 15, cursor: "pointer" }}>
      <span style={{ flex: 1, minWidth: 0 }}>{name}</span>
      {name === props.current ? <span aria-hidden="true">✓</span> : null}
    </button>
  );
  return (
    <BottomSheet title="Income source" onClose={props.onClose} footer={
      <button type="button" onClick={props.onNotIncome} style={{ ...linkBtn, paddingLeft: 0 }}>Not income? Pick a category</button>
    }>
      <Banner text={props.error} />
      {known.map(row)}
      {props.current && !known.includes(props.current) ? row(props.current) : null}
      <form onSubmit={(e) => { e.preventDefault(); if (custom.trim()) props.onPick(custom.trim(), true); }} style={{ display: "flex", gap: 8, marginTop: 12 }}>
        <input aria-label="Another source" placeholder="New income source" maxLength={40} value={custom} onChange={(e) => setCustom(e.target.value)} style={{ ...field, flex: 1 }} />
        <button type="submit" style={btn} disabled={props.busy || !custom.trim()}>Add and use</button>
      </form>
    </BottomSheet>
  );
}

// A short buzz when a swipe crosses its trigger point. In the Android app the page asks the app
// (bridge.js "haptic", needs app 1.0.1); in Chrome, navigator.vibrate. Silent where unsupported.
export function haptic(duration = 12) {
  try {
    const bridge = (window as any).bxNative;
    if (bridge && typeof bridge.postMessage === "function") { bridge.postMessage(JSON.stringify({ type: "haptic" })); return; }
    if (navigator.vibrate) navigator.vibrate(duration);
  } catch (e) {}
}

// Gmail-style swipe: drag a row left and the Category action shows underneath. Past the
// trigger point it buzzes once and the icon grows ("armed"); letting go then opens the
// category sheet. Letting go before that, or dragging back, just slides the row home.
function SwipeActions(props: { onCategory: () => void; label?: string; children: React.ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  const armedRef = useRef(false);
  const [drag, setDrag] = useState<number | null>(null);
  const [armed, setArmed] = useState(false);
  const trigger = () => Math.min(150, Math.max(96, (row.current?.offsetWidth || 360) * 0.38));
  const begin = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) return;
    start.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    moved.current = false;
    armedRef.current = false;
  };
  const move = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!start.current || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - start.current.x;
    const dy = e.touches[0].clientY - start.current.y;
    if (Math.abs(dy) > Math.abs(dx) && drag === null) { start.current = null; return; }
    if (Math.abs(dx) < 14 && drag === null) return;
    moved.current = true;
    const width = row.current?.offsetWidth || 360;
    const left = Math.min(0, dx);
    // Follows the finger, with a little resistance past the trigger point; never moves right.
    const t = trigger();
    const shown = -left <= t ? left : -(t + (-left - t) * 0.45);
    setDrag(Math.max(-width * 0.85, shown));
    const nowArmed = -left >= t;
    if (nowArmed !== armedRef.current) {
      armedRef.current = nowArmed;
      setArmed(nowArmed);
      if (nowArmed) haptic();
    }
  };
  const end = () => {
    const fire = drag !== null && armedRef.current;
    setDrag(null);
    setArmed(false);
    armedRef.current = false;
    start.current = null;
    if (moved.current) window.setTimeout(() => { moved.current = false; }, 80);
    if (fire) props.onCategory();
  };
  const offset = drag ?? 0;
  return (
    <div ref={row} data-swipe-row style={{ position: "relative", overflow: "hidden", borderRadius: 10, touchAction: "pan-y" }}
      onTouchStart={begin} onTouchMove={move} onTouchEnd={end} onTouchCancel={end}>
      <div aria-hidden="true" style={{ position: "absolute", inset: 0, zIndex: 0, display: offset < 0 ? "flex" : "none", alignItems: "center", justifyContent: "flex-end", gap: 8, paddingRight: 20,
        background: armed ? "var(--accent)" : "var(--surface)", color: armed ? "var(--on-accent)" : "var(--text2)", fontSize: 14, fontWeight: 650, transition: "background .12s, color .12s" }}>
        <span style={{ display: "inline-flex", transform: armed ? "scale(1.25)" : "scale(1)", transition: "transform .12s" }}>
          <Icon size={20}><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z" /><circle cx="7.5" cy="7.5" r="1.5" /></Icon>
        </span>
        {props.label || "Category"}
      </div>
      <div onClickCapture={(e) => { if (moved.current) { e.preventDefault(); e.stopPropagation(); moved.current = false; } }}
        style={{ transform: "translateX(" + offset + "px)", transition: drag === null ? "transform .2s ease-out" : "none", background: "var(--bg)", position: "relative", zIndex: 1, touchAction: "pan-y" }}>
        {props.children}
      </div>
    </div>
  );
}

// Income sources offered for Income rows. "" is Unspecified; anything else is a custom source.
// "Paycheck" is kept for paychecks filed before the sources existed.

type IncomeOffer = { transaction_id: string; payer: string; amount: number; source: string; count: number };
type TransactionChange = { income_source?: string; category?: string; note?: string; budget_month?: string; always?: boolean; expected?: { category: string; flagged: boolean } };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function shiftMonth(ym: string, by: number): string {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(5, 7)) - 1 + by;
  const yy = y + Math.floor(m / 12);
  const mm = ((m % 12) + 12) % 12;
  return yy + "-" + String(mm + 1).padStart(2, "0");
}
export function monthName(ym: string, long = false): string {
  const m = Number(ym.slice(5, 7));
  if (!/^\d{4}-\d{2}$/.test(ym) || m < 1 || m > 12) return ym;
  const names = long ? ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] : MONTHS;
  return names[m - 1] + " " + ym.slice(0, 4);
}

// "Count in month": the bank's month is the default. A rent check written early, or a
// paycheck that arrives weeks late, can be counted in the month it was really for.
// An Apple-style segmented control (owner's request, 2026-11-29): three months either side
// of the bank's month, a highlight that slides to the chosen month, saved on tap.
function CountInMonth({ tx, disabled, onPick }: { tx: Txn; disabled: boolean; onPick: (month: string) => Promise<boolean> | void }) {
  const posted = String(tx.date || "").slice(0, 7);
  const saved = tx.budget_month && tx.budget_month !== posted ? tx.budget_month : posted;
  const [chosen, setChosen] = useState(saved);
  useLayoutEffect(() => { setChosen(saved); }, [saved]);
  if (!/^\d{4}-\d{2}$/.test(posted)) return null;
  const months: string[] = [];
  for (let i = -3; i <= 3; i++) months.push(shiftMonth(posted, i));
  if (!months.includes(saved)) { months.push(saved); months.sort(); }
  const n = months.length;
  const idx = Math.max(0, months.indexOf(chosen));
  const choose = async (m: string) => {
    if (disabled || m === chosen) return;
    setChosen(m); // the highlight moves at once; it slides back if the save fails
    const ok = await onPick(m === posted ? "" : m);
    if (ok === false) setChosen(saved);
  };
  const short = (m: string) => MONTHS[Number(m.slice(5, 7)) - 1];
  return (
    <div>
      <div role="radiogroup" aria-label="Month this transaction counts in"
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const next = months[Math.min(n - 1, Math.max(0, idx + (e.key === "ArrowRight" ? 1 : -1)))];
          choose(next);
        }}
        style={{ position: "relative", display: "grid", gridTemplateColumns: "repeat(" + n + ", 1fr)", padding: 3, borderRadius: 12, background: "var(--surface)", opacity: disabled ? 0.7 : 1 }}>
        <div aria-hidden="true" style={{ position: "absolute", top: 3, bottom: 3, left: 3, width: "calc((100% - 6px) / " + n + ")",
          transform: "translateX(" + idx * 100 + "%)", transition: "transform .28s cubic-bezier(.3,.8,.3,1)",
          borderRadius: 9, background: "var(--bg)", boxShadow: "0 1px 4px rgba(0,0,0,.18)" }} />
        {months.map((m) => {
          const on = m === chosen;
          return (
            <button key={m} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1} disabled={disabled}
              aria-label={monthName(m, true) + (m === posted ? ", bank date" : "")}
              onClick={() => choose(m)}
              style={{ position: "relative", zIndex: 1, minHeight: 50, minWidth: 0, padding: 0, border: 0, background: "transparent", cursor: "pointer",
                display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 1,
                color: on ? "var(--text)" : "var(--text2)", font: "inherit", transition: "color .2s" }}>
              <span style={{ fontSize: 14, fontWeight: on ? 650 : 500 }}>{short(m)}</span>
              <span style={{ fontSize: 10, letterSpacing: 0.2, color: m === posted ? "var(--accent)" : "var(--text2)" }}>{m === posted ? "bank" : "'" + m.slice(2, 4)}</span>
            </button>
          );
        })}
      </div>
      <p style={{ margin: "6px 2px 0", fontSize: 13, color: "var(--text2)" }}>
        {chosen === posted ? "Counts in " + monthName(posted, true) + " (bank date)" : "Counts in " + monthName(chosen, true) + " (moved from " + monthName(posted, true).split(" ")[0] + ")"}
      </p>
    </div>
  );
}

type Suggestion = { category: string; expected: NonNullable<TransactionChange["expected"]> };
type TransactionUpdate = { tx: Txn; change: TransactionChange };

export function useTransactionActions(onChange: (update?: TransactionUpdate, archiveChanged?: boolean) => void) {
  const lock = useRef(false);
  const [openId, setOpenId] = useState("");
  const [swipedId, setSwipedId] = useState("");
  const [busy, setBusy] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [suggestions, setSuggestions] = useState<Record<string, Suggestion | null>>({});
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [dismissedId, setDismissedId] = useState("");
  const [dismissedRows, setDismissedRows] = useState<string[]>([]);
  // The rows last archived, so the page can offer Undo (archiving is no longer a swipe, but a
  // mistaken tap should still be one tap to reverse).
  const [archivedIds, setArchivedIds] = useState<string[]>([]);
  // "Always use this category?" after the owner filed a merchant the same way twice.
  const [ruleOffer, setRuleOffer] = useState<{ tx: Txn; merchant: string; category: string } | null>(null);
  // "File this automatically every time?" after the same exact deposit got the same income source twice.
  const [incomeOffer, setIncomeOffer] = useState<IncomeOffer | null>(null);

  const perform = async (action: () => Promise<void>) => {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
      return true;
    } catch (e) {
      setError(explain(e));
      return false;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  const save = (tx: Txn, change: TransactionChange, createSource = false) => perform(async () => {
    if (createSource && change.income_source) {
      const added = await api("/api/books/settings/income-sources", { name: change.income_source });
      applySiteSettings(added.settings);
      rememberSiteSettings(added.settings);
      change = { ...change, income_source: added.name };
    }
    const response = await api("/api/books/transactions/update", { transaction_id: tx.transaction_id, ...change });
    setSuggestions((known) => {
      const next = { ...known };
      delete next[tx.transaction_id];
      return next;
    });
    setSwipedId("");
    const said = change.always && response.rule_id == null
      ? "Category saved. The merchant rule could not be saved."
      : change.always ? "Category saved and remembered for this merchant."
      : change.category !== undefined ? "Filed as " + change.category + "."
      : change.budget_month !== undefined ? (change.budget_month ? "Counts in " + monthName(change.budget_month, true) + " now." : "Counts in the bank's month now.")
      : change.income_source !== undefined ? (change.income_source ? "Income source saved." : "Income source cleared.")
      : "Saved.";
    setMessage(said);
    const offer = response.rule_offer && change.category !== undefined && !change.always ? { tx, merchant: response.rule_offer.merchant, category: response.rule_offer.category } : null;
    const income: IncomeOffer | null = response.income_offer ? response.income_offer : null;
    setRuleOffer(offer);
    setIncomeOffer(income);
    // The pop-up carries the offer, so it is seen wherever the charge was opened from.
    if (offer) {
      showToast(said + " Always file " + offer.merchant + " as " + offer.category + "?", { label: "Make it a rule", run: () => { setRuleOffer(null); save(offer.tx, { category: offer.category, always: true }); } }, 8000);
    } else if (income) {
      showToast(income.count + " deposits of exactly " + usd(income.amount) + " from " + income.payer + " are " + income.source + ". File the next ones automatically?", { label: "Do it", run: () => { depositRule(income.transaction_id); } }, 8000);
    } else if (!(change.note !== undefined && Object.keys(change).length === 1)) {
      // A note shows its own "Note saved" line in the box, so it gets no pop-up.
      showToast(said);
    }
    invalidateActivity();
    onChange({ tx, change });
  });

  const setArchived = (ids: string[], archived: boolean, reason?: string) => perform(async () => {
    const result = await api("/api/books/transactions/" + (archived ? "archive" : "unarchive"), { ids, reason });
    setSwipedId("");
    setOpenId("");
    setArchivedIds(archived && result.changed ? ids : []);
    const said = archiveResultMessage(result.changed, archived);
    setMessage(said);
    if (archived && result.changed) showToast(said, { label: "Undo", run: () => { setArchived(ids, false); } });
    else showToast(said);
    invalidateActivity();
    onChange(undefined, true);
  });

  const dismiss = (id: string) => perform(async () => {
    await api("/api/books/review/skip", { transaction_id: id });
    setDismissedId(id);
    setDismissedRows((ids) => [...ids, id]);
    setMessage("Removed from Needs attention."); showToast("Removed from Needs attention.");
    onChange();
  });

  const undo = () => perform(async () => {
    await api("/api/books/review/unskip", { transaction_id: dismissedId });
    setDismissedRows((ids) => ids.filter((id) => id !== dismissedId));
    setDismissedId("");
    setMessage("Returned to Needs attention."); showToast("Returned to Needs attention.");
    onChange();
  });

  const restoreDismissed = () => perform(async () => {
    await api("/api/books/review/unskip", { all: true });
    setDismissedRows([]);
    setDismissedId("");
    setMessage("Dismissed transactions returned to Needs attention."); showToast("Dismissed transactions returned to Needs attention.");
    onChange();
  });

  const unsuggested = (rows: Txn[]) => rows.filter((tx) => !Object.prototype.hasOwnProperty.call(suggestions, tx.transaction_id));
  const suggest = async (rows: Txn[]) => {
    const ids = unsuggested(rows).slice(0, 10).map((tx) => tx.transaction_id);
    if (!ids.length || suggesting) return;
    setSuggesting(true);
    setError("");
    try {
      const data = await api("/api/books/transactions/suggestions", { ids });
      setSuggestions((known) => ({
        ...known,
        ...Object.fromEntries(ids.map((id) => [id, data.suggestions?.[id] || null])),
      }));
    } catch (e) {
      setError(explain(e));
    } finally {
      setSuggesting(false);
    }
  };

  // Optimistic: the row changes on tap; the server call follows, and a failure puts it back.
  const setReceiptMatch = async (tx: Txn, status: "accepted" | "rejected", match: any) => {
    if (!match || !match.receipt_id || !tx.transaction_id) return false;
    setError(""); setMessage("");
    const before = { list: tx.receipt_matches, one: tx.receipt_match };
    const next = (tx.receipt_matches || (tx.receipt_match ? [tx.receipt_match] : [])).map((m: any) => {
      if (m.receipt_id === match.receipt_id && (m.transaction_id || tx.transaction_id) === tx.transaction_id) return { ...m, status };
      if (status === "accepted" && m.receipt_id === match.receipt_id && (m.status === "suggested" || m.status === "ambiguous")) return { ...m, status: "rejected" };
      return m;
    }).filter((m: any) => m.status !== "rejected");
    tx.receipt_matches = next;
    tx.receipt_match = next.find((m: any) => m.status === "accepted") || next[0] || null;
    onChange();
    setMessage(status === "accepted" ? "Receipt matched." : "Receipt match dismissed.");
    showToast(status === "accepted" ? "Receipt matched." : "Receipt match dismissed.");
    try {
      await api("/api/books/receipts/matches", { receipt_id: match.receipt_id, transaction_id: tx.transaction_id, status });
      invalidateActivity();
      return true;
    } catch (e) {
      tx.receipt_matches = before.list;
      tx.receipt_match = before.one;
      onChange();
      setMessage("");
      setError(explain(e) || "Couldn't update the receipt match.");
      return false;
    }
  };
  const undoArchive = () => setArchived(archivedIds, false);
  // "Looks right" for several AI picks at once.
  const confirmAi = (ids: string[]) => perform(async () => {
    const result = await api("/api/books/ai-file/confirm", { ids });
    setRuleOffer(null);
    setMessage(result.changed === 1 ? "1 charge kept as filed." : result.changed + " charges kept as filed.");
    showToast(result.changed === 1 ? "1 charge kept as filed." : result.changed + " charges kept as filed.");
    invalidateActivity();
    onChange();
  });
  const acceptRule = () => {
    if (!ruleOffer) return;
    const offer = ruleOffer;
    setRuleOffer(null);
    return save(offer.tx, { category: offer.category, always: true });
  };
  // One rule for income that arrives the same way every time: same payer, same amount to the cent.
  const depositRule = (transactionId: string) => perform(async () => {
    setIncomeOffer(null);
    const r = await api("/api/books/rules/from-deposit", { transaction_id: transactionId });
    const filed = r.applied && r.applied.labeled ? " " + (r.applied.labeled === 1 ? "1 waiting deposit" : r.applied.labeled + " waiting deposits") + " filed now." : "";
    const said = "Done. Every deposit of exactly " + usd(r.amount) + " from " + r.payer + " will be filed as Income · " + r.source + " automatically." + filed;
    setMessage(said);
    showToast(said, undefined, 5000);
    if (r.applied && r.applied.labeled) { invalidateActivity(); onChange(undefined, true); }
  });
  return { openId, setOpenId, swipedId, setSwipedId, busy, error, message, dismissedId, dismissedRows, save, setArchived, archivedIds, undoArchive, dismiss, undo, restoreDismissed, suggesting, suggestions, unsuggested, suggest, setReceiptMatch, confirmAi, ruleOffer, setRuleOffer, acceptRule, incomeOffer, setIncomeOffer, depositRule };
}

export function archiveResultMessage(changed: number, archived: boolean) {
  return changed ? changed + (changed === 1 ? " transaction " : " transactions ") +
    (archived ? "archived." : "restored to the books.") : "No transactions changed.";
}

type Actions = ReturnType<typeof useTransactionActions>;


function receiptEmailLabel(m: any): string {
  const who = String((m && (m.counterparty || m.merchant)) || "").trim();
  const subject = String((m && m.subject) || "").trim();
  return subject || who || "Receipt email";
}

// Email receipts linked to this charge (receipt_matches joined with receipt_messages on the
// server; nothing is stored on the transaction itself). Rejected links are not shown.
function receiptMatchesOf(tx: Txn): any[] {
  return (tx.receipt_matches && tx.receipt_matches.length
    ? tx.receipt_matches
    : (tx.receipt_match ? [tx.receipt_match] : []))
    .filter((m: any) => m && m.status !== "rejected");
}

function ReceiptEmailChip(props: { tx: Txn; actions: Actions; openReceipt?: (receiptId: number) => void }) {
  const matches = receiptMatchesOf(props.tx);
  if (!matches.length) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {matches.map((m: any) => {
        const href = apiBase() + "/receipts?email=" + encodeURIComponent(String(m.receipt_id));
        const open = (e: React.MouseEvent) => { if (props.openReceipt) { e.preventDefault(); props.openReceipt(Number(m.receipt_id)); } };
        return (
          <div key={String(m.receipt_id) + ":" + String(m.status)} style={{ display: "flex", flexDirection: "column", gap: 8, padding: "10px 12px", borderRadius: 10, border: "1px solid var(--hairline)" }}>
            <a href={href} onClick={open} data-open-receipt={m.receipt_id}
              style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 32, color: "inherit", textDecoration: "none" }}>
              <Icon size={18}><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></Icon>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block", fontSize: 14, fontWeight: 600, overflowWrap: "anywhere" }}>{receiptEmailLabel(m)}</span>
                {m.memo && m.memo !== m.subject && !/^Not a receipt:/.test(m.memo) ? <span style={{ display: "block", fontSize: 13, color: "var(--text2)", overflowWrap: "anywhere" }}>{m.memo}</span> : null}
                <span style={{ display: "block", fontSize: 12, color: "var(--text2)" }}>
                  {m.status === "accepted" ? "Matched to this charge" : m.status === "ambiguous" ? "Could be this charge" : "Suggested for this charge"} · Open email
                </span>
              </span>
              <Icon size={14}><path d="m9 6 6 6-6 6" /></Icon>
            </a>
            {(m.status === "suggested" || m.status === "ambiguous") ? (
              <span style={{ display: "flex", gap: 8 }}>
                <button type="button" style={{ ...primary, flex: 1 }} onClick={() => props.actions.setReceiptMatch(props.tx, "accepted", m)}>Match</button>
                <button type="button" style={{ ...btn, flex: 1 }} onClick={() => props.actions.setReceiptMatch(props.tx, "rejected", m)}>Not it</button>
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function DetailsSheet({ tx, categories, account, actions, attention, archiveLabel, onCategory, onClose, openReceipt, notices }: {
  tx: Txn; categories: Cat[]; account?: string; actions: Actions; attention: boolean; archiveLabel?: string; onCategory: () => void; onClose: () => void;
  openReceipt?: (receiptId: number) => void;
  notices?: React.ReactNode; // the rule and income offers, when the sheet is opened outside a list (Receipts, Ask)
}) {
  const [note, setNote] = useState(tx.note || "");
  const hidden = useHidden().some((x) => x.id === tx.transaction_id);
  // "Note saved ✓" for a few seconds after Save note, so the button doesn't just vanish.
  const [noteSaved, setNoteSaved] = useState(false);
  useEffect(() => {
    if (!noteSaved) return;
    const t = setTimeout(() => setNoteSaved(false), 2500);
    return () => clearTimeout(t);
  }, [noteSaved]);
  const [sourceDraft, setSourceDraft] = useState<string | null>(null);
  const [customSource, setCustomSource] = useState(false);
  const sourceValue = sourceDraft ?? tx.income_source ?? "";
  const merchant = tx.merchant || tx.name || "Unknown";
  const category = tx.category || "Uncategorized";
  const amount = amountLabel(tx.amount);
  const label: React.CSSProperties = { display: "block", fontSize: 12, fontWeight: 650, color: "var(--text2)", textTransform: "uppercase", letterSpacing: 0.4, margin: "16px 0 6px" };
  return (
    <BottomSheet title={merchant} wrapTitle onClose={onClose}>
      {actions.error ? <Banner text={actions.error} /> : null}
      {notices ? <div data-sheet-notices style={{ display: "grid", gap: 8, marginBottom: 10 }}>{notices}</div> : null}
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "baseline" }}>
        <span style={{ color: "var(--text2)", fontSize: 14 }}>{[prettyDate(tx.date), account, tx.pending ? "Pending" : "", tx.archived ? "Archived" : ""].filter(Boolean).join(" · ")}</span>
        <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 650, fontSize: 18, color: amount.color, whiteSpace: "nowrap" }}>{amount.text}</span>
      </div>

      <span style={label}>Category</span>
      <button type="button" onClick={onCategory} style={{ ...btn, display: "flex", alignItems: "center", gap: 10, width: "100%", borderRadius: 10, justifyContent: "flex-start" }}>
        <CategoryIcon name={category} /><span style={{ flex: 1, textAlign: "left" }}>{category}</span><Icon size={14}><path d="m9 6 6 6-6 6" /></Icon>
      </button>
      {tx.category_source === "ai" && tx.category ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 8, flexWrap: "wrap" }}>
          <span style={{ color: "var(--text2)", fontSize: 14, flex: 1, minWidth: 0 }}>Filed by AI. Is that right?</span>
          <button type="button" style={primary} disabled={actions.busy} onClick={() => { actions.save(tx, { category: tx.category!, expected: { category: tx.category!, flagged: !!tx.flagged } }); onClose(); }}>Looks right</button>
        </div>
      ) : attention && tx.flagged && tx.category ? <button type="button" style={{ ...linkBtn, paddingLeft: 0 }} disabled={actions.busy} onClick={() => actions.save(tx, { category: tx.category! })}>Keep {tx.category}</button> : null}

      {receiptMatchesOf(tx).length ? <><span style={label}>Email receipt</span><ReceiptEmailChip tx={tx} actions={actions} openReceipt={openReceipt} /></> : null}

      <label style={label} htmlFor={"note-" + tx.transaction_id}>Note</label>
      <textarea id={"note-" + tx.transaction_id} value={note} maxLength={500} rows={3} placeholder="Add a note" onChange={(e) => { setNote(e.target.value); setNoteSaved(false); }}
        style={{ ...field, height: "auto", minHeight: 76, padding: "10px 12px", resize: "vertical" }} />
      {note !== (tx.note || "") ? (
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <button type="button" style={primary} disabled={actions.busy} onClick={async () => { if (await actions.save(tx, { note })) setNoteSaved(true); }}>Save note</button>
          <button type="button" style={linkBtn} onClick={() => setNote(tx.note || "")}>Cancel</button>
        </div>
      ) : noteSaved ? (
        <div role="status" data-note-saved style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 8, minHeight: 44, fontSize: 14, fontWeight: 600, color: "var(--success)" }}>
          <Icon size={16}><path d="m5 12.5 4.5 4.5L19 7.5" /></Icon>{note.trim() ? "Note saved" : "Note removed"}
        </div>
      ) : null}

      <span style={label}>Counts in month</span>
      <CountInMonth tx={tx} disabled={actions.busy} onPick={(month) => actions.save(tx, { budget_month: month })} />

      {tx.category === "Income" && <form style={{ display: "flex", gap: 6, flexWrap: "wrap" }} onSubmit={async (e) => { e.preventDefault(); if (await actions.save(tx, { income_source: (sourceDraft ?? tx.income_source ?? "").trim() }, true)) { setSourceDraft(null); setCustomSource(false); } }}>
        <span style={label}>Income source</span>
        {/* Picking a source saves it right away; only a custom source needs Save. */}
        <select aria-label="Income source" value={customSource || !["", ...INCOME_SOURCES].includes(sourceValue) ? "__custom" : sourceValue} disabled={actions.busy} onChange={async (e) => {
          const value = e.target.value;
          if (value === "__custom") { setCustomSource(true); setSourceDraft(""); return; }
          setCustomSource(false);
          setSourceDraft(value);
          if (await actions.save(tx, { income_source: value })) setSourceDraft(null);
        }} style={field}>
          <option value="">Unspecified</option>{INCOME_SOURCES.filter(Boolean).map((s) => <option key={s}>{s}</option>)}<option value="__custom">Add income source…</option>
        </select>
        {(customSource || !["", ...INCOME_SOURCES].includes(sourceValue)) && <input aria-label="Custom income source" placeholder="New income source" maxLength={40} value={sourceValue} onChange={(e) => setSourceDraft(e.target.value)} style={field} />}
        {customSource || !["", ...INCOME_SOURCES].includes(sourceValue) ? <button type="submit" style={btn} disabled={actions.busy || sourceDraft === null}>Save source</button> : null}
      </form>}
      {tx.category === "Income" && tx.income_source && Number(tx.amount) < 0 && !tx.pending ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 10, flexWrap: "wrap" }}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 13, color: "var(--text2)" }}>Same amount every time? File every deposit of exactly {usd(Math.abs(Number(tx.amount)))} from {merchant} as {tx.income_source}.</span>
          <button type="button" style={btn} disabled={actions.busy} onClick={async () => { if (await actions.depositRule(tx.transaction_id)) onClose(); }}>Do it automatically</button>
        </div>
      ) : null}

      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 20, paddingTop: 12, borderTop: "1px solid var(--hairline)" }}>
        {/* Hide for now: off this phone's lists and totals until Show all; the books don't change. */}
        {hidden ? (
          <button type="button" style={btn} data-hide-for-now="shown" onClick={() => { unhideCharges([tx.transaction_id]); showToast("Showing it again."); }}>Show again</button>
        ) : (
          <button type="button" style={btn} data-hide-for-now="hide" onClick={() => {
            const id = tx.transaction_id;
            if (!hideCharges([{ id, merchant, amount: Number(tx.amount) || 0, date: tx.date || "" }])) { showToast("Couldn't hide it: up to 300 charges can be hidden at once."); return; }
            onClose();
            showToast("Hidden for now. Totals leave it out until you tap Show all.", { label: "Undo", run: () => unhideCharges([id]) });
          }}>Hide for now</button>
        )}
        {archiveLabel ? <button type="button" style={btn} disabled={actions.busy} onClick={() => { actions.setArchived([tx.transaction_id], !tx.archived); onClose(); }}>{archiveLabel}</button> : null}
        {attention ? <button type="button" style={linkBtn} disabled={actions.busy} onClick={() => { actions.dismiss(tx.transaction_id); onClose(); }}>Remove from Needs attention</button> : null}
      </div>
    </BottomSheet>
  );
}

// The transaction view used everywhere a charge is shown outside a TransactionRow (Receipts).
// It loads the one transaction with its categories and opens the same Details sheet as the
// Transactions page, with the same category picker and save actions.
export function TransactionSheet(props: { transactionId: string; onClose: () => void; onChanged?: () => void; openReceipt?: (receiptId: number) => void }) {
  const [tx, setTx] = useState<Txn | null>(null);
  const [cats, setCats] = useState<Cat[]>([]);
  const [err, setErr] = useState("");
  const [view, setView] = useState<"details" | "category">("details");
  const [, bump] = useState(0);
  const load = () => api("/api/books/transactions?transaction_id=" + encodeURIComponent(props.transactionId) + "&include_archived=1&limit=1").then((data) => {
    const row = (data.transactions || []).find((t: Txn) => t.transaction_id === props.transactionId) || null;
    setCats(data.categories || []);
    setTx(row);
    if (!row) setErr("This charge is not in your transactions anymore.");
  }).catch((e) => setErr(explain(e)));
  useEffect(() => { load(); }, [props.transactionId]);
  const actions = useTransactionActions((update) => {
    if (update && update.tx && tx) { Object.assign(tx, update.change); }
    bump((n) => n + 1);
    if (props.onChanged) props.onChanged();
    if (update) load();
  });
  if (!tx) {
    return (
      <BottomSheet title="Charge" onClose={props.onClose}>
        {err ? <Banner text={err} /> : <p style={{ color: "var(--text2)", fontSize: 14 }}>Loading…</p>}
      </BottomSheet>
    );
  }
  const account = tx.account_name || tx.account_mask ? accountDisplayName(tx.account_name, tx.account_mask, (tx as any).account_nickname) : undefined;
  if (view === "category") {
    return <CategorySheet categories={cats} current={tx.category || ""} merchant={tx.merchant || tx.name || "Unknown"}
      onPick={(name, always) => { setView("details"); actions.save(tx, { category: name, always }); }}
      onClose={props.onClose} onBack={() => setView("details")} />;
  }
  return <DetailsSheet tx={tx} categories={cats} account={account} actions={actions} attention={false}
    archiveLabel={tx.archived !== undefined ? (tx.archived ? "Unarchive" : "Archive") : undefined}
    onCategory={() => setView("category")} onClose={props.onClose} openReceipt={props.openReceipt}
    notices={actions.ruleOffer || actions.incomeOffer ? <ActionNotices actions={actions} /> : null} />;
}

// Rows "Looks right: keep all" confirms: an AI pick, or a flagged row that already has a category.
export function keepable(tx: Txn): boolean {
  return !!(tx.category && tx.category.trim()) && (tx.category_source === "ai" || !!tx.flagged);
}

// A refund in MONEY_RULES.md terms: money in with a spending category (not income, not a
// transfer, not unfiled). It lowers that category's spending.
export function isRefund(tx: Txn, categories: Cat[]): boolean {
  const name = (tx.category || "").trim();
  if (!name || !((tx.amount ?? 0) < 0)) return false;
  const low = name.toLowerCase();
  const cat = categories.find((c) => c.name.toLowerCase().trim() === low);
  if (cat && (cat.income || cat.internal)) return false;
  if (low === "income" || low.startsWith("income ") || low.startsWith("income–") || low.startsWith("income-") || low.startsWith("inflow")) return false;
  if (["transfer", "card payment", "savings (x money)", "to savings – outside budget"].includes(low)) return false;
  return true;
}

export default function TransactionRow({ tx, categories, account, detail, actions, reorder, attention = false, lastOfDay = false, allowArchive = attention, incomeMode = false, hideCategory = false, initialCategoryOpen = false }: {
  tx: Txn; categories: Cat[]; account?: string; detail?: string; actions: Actions; attention?: boolean; lastOfDay?: boolean; allowArchive?: boolean;
  incomeMode?: boolean; // Income tab: the row shows the source, and the swipe picks the source
  initialCategoryOpen?: boolean;
  hideCategory?: boolean; // Stats category list: every row is already that category, so no icon and no repeated name
  reorder?: (direction: -1 | 1) => void;
}) {
  const id = tx.transaction_id;
  const [sheet, setSheet] = useState<null | "details" | "category" | "category-from-details" | "source">(initialCategoryOpen ? "category" : null);
  const [noteOpen, setNoteOpen] = useState(false);
  const category = tx.category || "Uncategorized";
  const merchant = tx.merchant || tx.name || "Unknown";
  const amount = amountLabel(tx.amount);
  const posted = String(tx.date || "").slice(0, 7);
  const movedTo = tx.budget_month && tx.budget_month !== posted ? tx.budget_month : "";
  const archiveLabel = allowArchive && tx.archived !== undefined ? (tx.archived ? "Unarchive" : "Archive") : undefined;
  const savedSuggestion = attention ? actions.suggestions[id] : undefined;
  const suggestion = savedSuggestion && (savedSuggestion.expected.category !== (tx.category || "") ||
    savedSuggestion.expected.flagged !== !!tx.flagged) ? undefined : savedSuggestion;
  const hasNote = !!(tx.note && tx.note.trim());
  const hasReceipt = receiptMatchesOf(tx).length > 0;
  const refund = isRefund(tx, categories);
  const close = () => setSheet(null);
  const pick = (name: string, always = false) => { close(); actions.save(tx, { category: name, always }); };
  // A source belongs to the Income category (MONEY_RULES), so unfiled money in becomes Income too.
  const pickSource = async (source: string, create = false) => {
    if (await actions.save(tx, { income_source: source, ...(tx.category !== "Income" ? { category: "Income" } : {}) }, create)) close();
  };
  const label = incomeMode ? (tx.income_source || (tx.category && tx.category !== "Income" ? tx.category : "No source yet")) : category;

  const openDetails = () => { actions.setSwipedId(""); setSheet("details"); };
  const reorderKeys = (event: React.KeyboardEvent) => {
    if (!reorder || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    reorder(event.key === "ArrowUp" ? -1 : 1);
  };
  // The amount and the down arrow. The arrow turns around while the note is open under the row.
  const rightSide = (
    <>
      <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600, fontSize: 15, color: amount.color, whiteSpace: "nowrap" }}>{amount.text}</span>
      {/* The arrow marks a row with something extra to see (a note or an email receipt). */}
      {hasNote || hasReceipt
        ? <span aria-hidden="true" style={{ display: "inline-flex", flex: "0 0 14px", transition: "transform .15s", transform: hasNote && noteOpen ? "rotate(180deg)" : "none" }}><Icon size={14}><path d="m6 9 6 6 6-6" /></Icon></span>
        : <span aria-hidden="true" style={{ width: 14, flex: "0 0 14px" }} />}
    </>
  );

  return (
    <SwipeActions label={incomeMode ? "Source" : "Category"} onCategory={() => { actions.setSwipedId(""); setSheet(incomeMode ? "source" : "category"); }}>
      <div data-transaction-id={id} style={{ borderBottom: lastOfDay ? "none" : "1px solid var(--hairline)", padding: "3px 2px" }}>
        {/* With a note, the row is two tap areas side by side: the left opens Details, and the
            right side (amount and arrow, full row height) opens and closes the note in place.
            Without a note, one button covers the whole row, as before. */}
        <div data-reorder-handle={reorder ? "" : undefined}
          style={{ display: "flex", alignItems: "stretch", opacity: tx.archived ? 0.55 : tx.moved_out ? 0.45 : 1 }}>
          <button type="button" className="bx-ledger-touch" onContextMenu={(e) => e.preventDefault()} aria-haspopup="dialog"
            aria-label={merchant + ", " + amount.text + (hasNote ? ", has a note" : "") + (hasReceipt ? ", has an email receipt" : "")}
            aria-keyshortcuts={reorder ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
            onKeyDown={reorderKeys} onClick={openDetails}
            style={{ flex: "1 1 auto", minWidth: 0, minHeight: TAP, display: "flex", alignItems: "center", gap: 10, textAlign: "left", background: "transparent", border: 0, padding: 0, color: "inherit", font: "inherit", cursor: "pointer" }}>
          {hideCategory ? null : <CategoryIcon name={category} />}
          <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
            <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              <span style={{ fontSize: 15, fontWeight: 550, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0, color: tx.archived ? "var(--text2)" : "inherit" }}>{merchant}</span>
              {refund ? <span title="Money back on a spending category: it lowers that category's spending" style={{ flex: "0 0 auto", fontSize: 11, lineHeight: "16px", fontWeight: 700, letterSpacing: 0.3, color: "var(--success)", border: "1px solid var(--success)", borderRadius: 999, padding: "0 6px" }}>Refund</span> : null}
              {tx.category_source === "ai" ? <span title="Filed by AI. Tap to check it." style={{ flex: "0 0 auto", fontSize: 11, lineHeight: "16px", fontWeight: 700, letterSpacing: 0.3, color: "var(--accent)", border: "1px solid var(--accent)", borderRadius: 999, padding: "0 6px" }}>AI</span> : null}
              {tx.archived ? <span style={{ flex: "0 0 auto", fontSize: 11, lineHeight: "16px", fontWeight: 650, letterSpacing: 0.2, color: "var(--text2)", border: "1px solid var(--hairline)", borderRadius: 999, padding: "0 6px" }}>Archived</span> : null}
            </span>
            <span style={{ color: "var(--text2)", fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {[tx.moved_out && movedTo ? "Moved to " + monthName(movedTo) : "", hideCategory && !incomeMode ? "" : label, account, detail, tx.pending ? "Pending" : "", movedTo && !tx.moved_out ? "Counts in " + monthName(movedTo) : ""].filter(Boolean).join(" · ")}
            </span>
          </span>
            {hasNote ? null : rightSide}
          </button>
          {hasNote ? (
            <button type="button" className="bx-ledger-touch" data-note-toggle onContextMenu={(e) => e.preventDefault()} aria-expanded={noteOpen}
              aria-label={(noteOpen ? "Hide note for " : "Show note for ") + merchant}
              aria-keyshortcuts={reorder ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
              onKeyDown={reorderKeys}
              onClick={(e) => { e.stopPropagation(); actions.setSwipedId(""); setNoteOpen(!noteOpen); }}
              style={{ flex: "0 0 auto", alignSelf: "stretch", minHeight: TAP, display: "flex", alignItems: "center", gap: 10, background: "transparent", border: 0,
                margin: "-3px -2px -3px -6px", padding: "3px 2px 3px 16px", color: "inherit", font: "inherit", cursor: "pointer" }}>
              {rightSide}
            </button>
          ) : null}
        </div>
        {hasNote && noteOpen ? (
          <div data-inline-note style={{ paddingLeft: hideCategory ? 0 : 44, paddingRight: 24, paddingBottom: 8, marginTop: 2, fontSize: 13, lineHeight: "18px", color: "var(--text2)", overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
            {tx.note!.trim()}
          </div>
        ) : null}
        {attention && tx.category_source === "ai" && tx.category ? (
          <div style={{ paddingLeft: 42, minWidth: 0 }}>
            <button type="button" style={{ ...linkBtn, textAlign: "left" }} disabled={actions.busy}
              onClick={() => actions.save(tx, { category: tx.category!, expected: { category: tx.category!, flagged: !!tx.flagged } })}>
              Looks right
            </button>
          </div>
        ) : null}
        {attention && suggestion !== undefined && (
          <div style={{ paddingLeft: 42, minWidth: 0 }}>
            {suggestion
              ? <button type="button" style={{ ...linkBtn, textAlign: "left", overflowWrap: "anywhere" }} disabled={actions.busy}
                  onClick={() => actions.save(tx, { category: suggestion.category, expected: suggestion.expected })}>
                  Use {suggestion.category}
                </button>
              : <p style={{ margin: "4px 0 8px", color: "var(--text2)", fontSize: 13 }}>Needs more details</p>}
          </div>
        )}
      </div>
      {sheet === "details" ? <DetailsSheet tx={tx} categories={categories} account={account} actions={actions} attention={attention}
        archiveLabel={archiveLabel} onCategory={() => setSheet("category-from-details")} onClose={close} /> : null}
      {sheet === "source" ? <SourceSheet busy={actions.busy} error={actions.error} current={tx.income_source || ""} onPick={pickSource} onNotIncome={() => setSheet("category")} onClose={close} /> : null}
      {sheet === "category" || sheet === "category-from-details" ? <CategorySheet categories={categories} current={tx.category || ""} merchant={merchant}
        onPick={pick} onClose={close} onBack={sheet === "category-from-details" ? () => setSheet("details") : undefined} /> : null}
    </SwipeActions>
  );
}

// The save message, Undo archive, and the "always use this category" offer, for any page
// that lists transactions.
export function ActionNotices({ actions }: { actions: Actions }) {
  const offer = actions.ruleOffer;
  const income = actions.incomeOffer;
  return (
    <>
      {actions.archivedIds.length ? <button type="button" style={linkBtn} disabled={actions.busy} onClick={actions.undoArchive}>Undo archive</button> : null}
      {offer ? (
        <div role="status" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "10px 12px", border: "1px solid var(--hairline)", borderRadius: 12, background: "var(--surface)" }}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 14, overflowWrap: "anywhere" }}>Always file {offer.merchant} as {offer.category}?</span>
          <button type="button" style={primary} disabled={actions.busy} onClick={() => actions.acceptRule()}>Make it a rule</button>
          <button type="button" style={linkBtn} onClick={() => actions.setRuleOffer(null)}>Not now</button>
        </div>
      ) : null}
      {income ? (
        <div role="status" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "10px 12px", border: "1px solid var(--hairline)", borderRadius: 12, background: "var(--surface)" }}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 14, overflowWrap: "anywhere" }}>{income.count} deposits of exactly {usd(income.amount)} from {income.payer} are {income.source}. File the next ones automatically?</span>
          <button type="button" style={primary} disabled={actions.busy} onClick={() => actions.depositRule(income.transaction_id)}>Do it automatically</button>
          <button type="button" style={linkBtn} onClick={() => actions.setIncomeOffer(null)}>Not now</button>
        </div>
      ) : null}
    </>
  );
}
