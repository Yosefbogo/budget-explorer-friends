import CalendarRangePicker from "./CalendarRangePicker";
import IncomePage from "./IncomePage";
import MonthPicker from "./MonthPicker";
// Transactions: search, filters, sorting, totals, and per-row category/note edits.
// The server does all filtering, sorting, counting, and paging; this page only
// shows what /api/books/transactions returns.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { api, apiBase, explain } from "./api";
import { hiddenIds, hideCharges, unhideCharges, useHidden } from "./hidden";
import { showToast } from "./toast";
import TransactionRow, { ActionNotices, keepable, useTransactionActions } from "./TransactionRow";
import { DayMove, useDayReorder } from "./useDayReorder";
import { amountLabel, MONTHS, accountDisplayName, addDays, lastDayOfMonth, prettyDate, shiftMonth, thisMonth, tileStyle, todayISO, usd } from "./format";
import { BEFORE_LABEL, START_DATE, START_LABEL } from "./config";
import { ACCENT, Account, Banner, Cat, CategoryIcon, Empty, Icon, ON_ACCENT, PageHeader, TAP, Txn, btn, chip, field, linkBtn, pageStyle, primary, rowMeta, useDialog } from "./ui";

type Summary = { spent: number; income: number; net: number; unfiled_in?: number; refunds?: number; trips?: number };
const noSummary: Summary = { spent: 0, income: 0, net: 0 };
function summaryOf(data: any): Summary {
  const s = data && data.summary;
  if (!s) return noSummary;
  return { spent: Number(s.spent) || 0, income: Number(s.income ?? s.received) || 0, net: Number(s.net) || 0, unfiled_in: Number(s.unfiled_in) || 0, refunds: Number(s.refunds) || 0, trips: Number(s.trips) || 0 };
}

type Filters = {
  preset: string;
  from: string;
  to: string;
  types: string[];
  cats: string[];
  accts: string[];
  min: string;
  max: string;
  pending: string;
  uncategorized: boolean;
  includeInternal: boolean;
  includeArchived: boolean;
  attention: boolean;
  transactionId?: string;
};
type Facets = { categories: Record<string, number>; accounts: Record<string, number>; types: Record<string, number>; total: number };

// Open on the current month; clearing filters falls back to "Since the start".
const DEFAULT_PRESET = "since-start";
const blank = (): Filters => ({ preset: DEFAULT_PRESET, from: "", to: "", types: [], cats: [], accts: [], min: "", max: "", pending: "", uncategorized: false, includeInternal: false, includeArchived: false, attention: false });
const initialFilters = (): Filters => {
  const query = new URLSearchParams(window.location.search);
  const transactionId = query.get("transaction_id");
  if (transactionId) return { ...blank(), transactionId, preset: "all", includeInternal: true };
  const category = query.get("category");
  if (category) return { ...blank(), cats: [category], preset: "all", includeInternal: true };
  const attention = new URLSearchParams(window.location.search).get("attention") === "1" ||
    window.location.pathname.replace(/\/+$/, "").endsWith("/review");
  const spending = !attention && startView() === "spending";
  return { ...blank(), attention, preset: attention ? "since-start" : "month", types: spending ? ["s", "r"] : [] };
};

// All · Spending · Income switch (2026-12-01: the Income tab moved in here). Income is its own
// view (swipe picks the source); Spending is the Spending + Refunds type filter. The last
// choice is remembered on this device; /income and ?view=income open Income.
type View = "all" | "spending" | "income";
const VIEW_KEY = "bx-tx-view";
function startView(): View {
  try {
    const qs = new URLSearchParams(window.location.search);
    if (qs.get("transaction_id") || qs.get("category") || qs.get("attention") === "1" || /\/review\/?$/.test(window.location.pathname)) return "all";
    if (qs.get("view") === "income" || /\/income\/?$/.test(window.location.pathname)) return "income";
    const v = localStorage.getItem(VIEW_KEY);
    return v === "spending" || v === "income" ? v : "all";
  } catch (e) { return "all"; }
}
const isSpendingOnly = (f: Filters) => f.types.length === 2 && f.types.includes("s") && f.types.includes("r");
const ACCT_FOLD = 6;
const ACCT_TYPES: Record<string, string> = { credit: "Credit card", depository: "Bank account", investment: "Investment", loan: "Loan" };
// One steady color per bank for the account badge.
const BANK_HUES: Record<string, number> = { "capital one": 0, chase: 215, "american express": 200, amex: 200, "bank of america": 265, marcus: 160 };
function bankHue(bank: string): number {
  const k = bank.toLowerCase();
  for (const [name, hue] of Object.entries(BANK_HUES)) if (k.includes(name)) return hue;
  let h = 0;
  for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}
const emptyFacets: Facets = { categories: {}, accounts: {}, types: {}, total: 0 };
const PAGE = 100;

// A function, not a constant: the start labels come from Settings.
const datePresets = (): [string, string][] => [
  ["month", "This month"], ["last", "Last month"], ["30d", "Last 30 days"], ["year", "This year"],
  ["since-start", START_LABEL], ["before-start", BEFORE_LABEL], ["all", "All dates"], ["custom", "Custom"],
];
// Kinds come from the money rules (MONEY_RULES.md). Transfers only show with "Include transfers".
const TYPES: [string, string][] = [["s", "Spending"], ["r", "Refunds"], ["i", "Money in"], ["t", "Transfers"]];
const SORTS: [string, string][] = [["newest", "Date"], ["largest", "Amount"], ["merchant", "Merchant"], ["category", "Category"]];
const SECTIONS: [string, string][] = [["dates", "Dates"], ["categories", "Categories"], ["type", "Type"], ["accounts", "Accounts"], ["amount", "Amount"], ["status", "Status"]];

// Date ranges use Eastern time, the same clock the Worker uses.
function dateRange(f: Filters): [string, string] {
  const today = todayISO();
  const month = thisMonth();
  switch (f.preset) {
    case "custom": return [f.from, f.to];
    // A real end date, so a charge moved to next month ("Count in month") leaves this one.
    case "month": return [month + "-01", lastDayOfMonth(month)];
    case "last": { const m = shiftMonth(month, -1); return [m + "-01", lastDayOfMonth(m)]; }
    case "30d": return [addDays(today, -29), ""];
    case "year": return [today.slice(0, 4) + "-01-01", today.slice(0, 4) + "-12-31"];
    case "since-start": return [START_DATE, ""];
    case "before-start": return ["", addDays(START_DATE, -1)];
    default:
      if (f.preset.startsWith("m:")) { const m = f.preset.slice(2); return [m + "-01", lastDayOfMonth(m)]; }
      return ["", ""];
  }
}

function amountProblem(f: Filters): string {
  const bad = (v: string) => v.trim() !== "" && !/^\$?\d+(\.\d{1,2})?$/.test(v.trim());
  if (bad(f.min) || bad(f.max)) return "Amounts must be numbers, like 25 or 25.50.";
  if (f.min && f.max && Number(f.min.replace("$", "")) > Number(f.max.replace("$", ""))) return "The minimum amount is above the maximum.";
  if (f.preset === "custom" && f.from && f.to && f.from > f.to) return "The start date is after the end date.";
  return "";
}

function searchesAllDates(f: Filters, search: string): boolean {
  return !!search.trim() && f.preset === "month";
}

function buildParams(f: Filters, search: string, sort: string): URLSearchParams {
  const p = new URLSearchParams();
  // A search looks through all dates unless you picked dates yourself: the page's default
  // "this month" view doesn't limit it (owner's request 2026-11-30).
  const [from, to] = searchesAllDates(f, search) ? ["", ""] : dateRange(f);
  if (search.trim()) p.set("q", search.trim());
  if (from) p.set("from", from);
  if (to) p.set("to", to);
  if (f.min.trim()) p.set("min", f.min.trim().replace("$", ""));
  if (f.max.trim()) p.set("max", f.max.trim().replace("$", ""));
  f.cats.forEach((x) => p.append("category", x));
  f.accts.forEach((x) => p.append("account_id", x));
  if (f.pending) p.set("pending", f.pending);
  if (f.uncategorized) p.set("uncategorized", "1");
  if (f.includeInternal) p.set("include_internal", "1");
  if (f.includeArchived) p.set("include_archived", "1");
  if (f.attention && f.preset !== "before-start") p.set("attention", "1");
  f.types.forEach((x) => p.append("type_filter", x));
  if (f.transactionId) p.set("transaction_id", f.transactionId);
  // Charges hidden for now on this phone (hidden.ts) leave the list and the totals.
  const hide = hiddenIds();
  if (hide.length && !f.transactionId) p.set("hide", hide.join(","));
  p.set("sort", sort);
  return p;
}

function facetsOf(data: any): Facets {
  const map = (list: any[]) => Object.fromEntries((list || []).map((r: { name: string; count: number }) => [r.name, r.count]));
  return { categories: map(data.categoryCounts), accounts: map(data.accountCounts), types: map(data.typeCounts), total: Number(data.total) || 0 };
}

function activeCount(f: Filters): number {
  return (f.preset === DEFAULT_PRESET ? 0 : 1) + f.types.length + f.cats.length + f.accts.length + (f.min || f.max ? 1 : 0) + (f.pending ? 1 : 0) + (f.uncategorized ? 1 : 0) + (f.includeInternal ? 1 : 0) + (f.includeArchived ? 1 : 0) + (f.attention ? 1 : 0);
}

async function dayRows(path: string, params: URLSearchParams): Promise<Txn[]> {
  const rows: Txn[] = [];
  params.set("limit", "100");
  for (;;) {
    params.set("offset", String(rows.length));
    const page = await api(path + "?" + params);
    rows.push(...(page.transactions || []));
    if (!page.hasMore || !page.transactions?.length) return rows;
  }
}

function DayHistory({ day, query, renderMoved }: {
  day: string; query: string; renderMoved: (tx: Txn) => React.ReactNode;
}) {
  const [rows, setRows] = useState<Txn[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    const params = new URLSearchParams(query);
    params.set("rows", "1");
    params.set("detail_day", day);
    Promise.all([
      dayRows("/api/books/transactions", params),
      dayRows("/api/books/archive", new URLSearchParams({ from: day, to: day })),
    ]).then(([moved, archived]) => {
      if (current) setRows([...moved, ...archived]);
    }).catch((e) => { if (current) setError(explain(e)); });
    return () => { current = false; };
  }, [day, query]);
  return <section aria-label={"Hidden transactions for " + prettyDate(day)} style={{ borderLeft: "2px solid var(--hairline)", paddingLeft: 10, color: "var(--text2)" }}>
    {error ? <Banner text={error} /> : !rows ? <span role="status">Loading day details…</span> : rows.length === 0
      ? <span>No hidden transactions for this day.</span>
      : rows.map((tx) => tx.archived ? <div key={tx.transaction_id} style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "8px 0" }}>
        <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>{tx.merchant || tx.name}<div style={rowMeta}>Archived{tx.archive_reason ? " · " + tx.archive_reason : ""}</div></div>
        <span>{amountLabel(tx.amount).text}</span>
      </div> : <React.Fragment key={tx.transaction_id}>{renderMoved(tx)}</React.Fragment>)}
  </section>;
}

export default function TransactionsPage() {
  const [openDay, setOpenDay] = useState("");
  const [hiddenDays, setHiddenDays] = useState<Set<string>>(new Set());
  const [txns, setTxns] = useState<Txn[]>([]);
  const [selecting, setSelecting] = useState(false);
  const [selection, setSelection] = useState<string[]>([]);
  const [archiveReason, setArchiveReason] = useState("");
  const [showTop, setShowTop] = useState(false);
  useEffect(() => {
    const update = () => setShowTop(window.scrollY > 550);
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);
  const [dismissedCount, setDismissedCount] = useState(0);
  const [cats, setCats] = useState<Cat[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [months, setMonths] = useState<string[]>([]);
  const [facets, setFacets] = useState<Facets>(emptyFacets);
  const [summary, setSummary] = useState<Summary>(noSummary);
  const [q, setQ] = useState("");
  const [filters, setFilters] = useState<Filters>(initialFilters);
  const [view, setViewState] = useState<View>(startView);
  const [sort, setSort] = useState("newest");
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [ready, setReady] = useState(false);
  const [canReorder, setCanReorder] = useState(false);
  const [orderStatus, setOrderStatus] = useState("");
  // The drag tip shows until it is dismissed or a row is reordered once (remembered on this device).
  const [dragTipSeen, setDragTipSeen] = useState(() => { try { return localStorage.getItem("bx-drag-tip-seen") === "1"; } catch (e) { return false; } });
  const hideDragTip = () => { setDragTipSeen(true); try { localStorage.setItem("bx-drag-tip-seen", "1"); } catch (e) {} };
  const [savingOrder, setSavingOrder] = useState(false);
  const orderLock = useRef(false);
  const [err, setErr] = useState("");
  const requestId = useRef(0);
  const lastQuery = useRef("");
  const firstSearch = useRef(true);
  const prevSearch = useRef("");

  // keep: a re-sort keeps the selection and loads as many rows as were showing (Load more).
  const load = async (f: Filters, search: string, sortBy: string, keep?: { count: number }) => {
    if (!keep) setSelection([]);
    setOpenDay("");
    const mine = ++requestId.current;
    setLoading(true); setErr(""); setOrderStatus("");
    try {
      const params = buildParams(f, search, sortBy);
      params.set("limit", String(PAGE));
      params.set("offset", "0");
      lastQuery.current = params.toString();
      const data = await api("/api/books/transactions?" + params.toString());
      if (mine !== requestId.current) return;
      let rows: Txn[] = data.transactions || [];
      let more = !!data.hasMore;
      while (keep && more && rows.length < keep.count) {
        const next = new URLSearchParams(lastQuery.current);
        next.set("rows", "1");
        next.set("offset", String(rows.length));
        const page = await api("/api/books/transactions?" + next.toString());
        if (mine !== requestId.current) return;
        const seen = new Set(rows.map((x) => x.transaction_id));
        const add = (page.transactions || []).filter((x: Txn) => !seen.has(x.transaction_id));
        if (!add.length) break;
        rows = [...rows, ...add];
        more = !!page.hasMore;
      }
      setTxns(rows);
      setHiddenDays(new Set<string>(data.hiddenDays || []));
      setCanReorder(!!data.canReorder);
      setDismissedCount(Number(data.dismissed) || 0);
      setFacets(facetsOf(data));
      setSummary(summaryOf(data));
      setHasMore(more);
      setCats(data.categories || []);
      setAccounts(data.accounts || []);
      setMonths(data.months || []);
    } catch (e) {
      if (mine === requestId.current) setErr(explain(e));
    } finally {
      if (mine === requestId.current) { setReady(true); setLoading(false); }
    }
  };

  const refreshTotals = async () => {
    const mine = requestId.current;
    try {
      const params = new URLSearchParams(lastQuery.current);
      params.set("summary", "1");
      params.delete("offset");
      const data = await api("/api/books/transactions?" + params.toString());
      if (mine !== requestId.current) return;
      setFacets(facetsOf(data));
      setSummary(summaryOf(data));
    } catch (e) {
      if (mine === requestId.current) setErr(explain(e));
    }
  };

  const loadMore = async () => {
    if (loadingMore || orderLock.current || !hasMore) return;
    const mine = requestId.current;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams(lastQuery.current);
      params.set("rows", "1");
      params.set("offset", String(txns.length));
      const data = await api("/api/books/transactions?" + params.toString());
      if (mine !== requestId.current) return;
      setHiddenDays((days) => new Set([...days, ...(data.hiddenDays || [])]));
      // A sync between pages can shift rows; never show the same one twice.
      setTxns((xs) => {
        const seen = new Set(xs.map((x) => x.transaction_id));
        return [...xs, ...(data.transactions || []).filter((x: Txn) => !seen.has(x.transaction_id))];
      });
      setHasMore(!!data.hasMore);
    } catch (e) {
      if (mine === requestId.current) setErr(explain(e));
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => { load(filters, "", "newest"); }, []);
  useEffect(() => {
    if (firstSearch.current) { firstSearch.current = false; prevSearch.current = q; return; }
    const timer = window.setTimeout(() => {
      const had = prevSearch.current.trim();
      const now = q.trim();
      prevSearch.current = q;
      // Search turns the toggle on; clearing the search turns it off. A manual
      // flip in between stays until the search box goes empty or gets a new term.
      let next = filters;
      if (!had && now) next = { ...filters, includeArchived: true };
      else if (had && !now) next = { ...filters, includeArchived: false };
      if (next !== filters) setFilters(next);
      load(next, q, sort);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [q]);

  const apply = (f: Filters, search = q, sortBy = sort) => {
    setFilters({ ...f });
    load(f, search, sortBy);
  };
  const changeSort = (next: string) => {
    setSort(next);
    load(filters, q, next, { count: Math.max(PAGE, txns.length) });
  };

  const [filtersOpen, setFiltersOpen] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  const attention = filters.attention && filters.preset !== "before-start";
  const actions = useTransactionActions((update) => {
    if (!update) { load(filters, q, sort); return; }
    const { tx, change } = update;
    // A charge moved to another month can leave this month's list and totals.
    if (change.budget_month !== undefined) { load(filters, q, sort); refreshTotals(); return; }
    if (change.category !== undefined) {
      load(filters, q, sort);
      return;
    }
    if (change.note !== undefined && q.trim()) { load(filters, q, sort); return; }
    setTxns((rows) => rows.map((row) => row.transaction_id !== tx.transaction_id ? row : {
      ...row, ...(change.category === undefined ? {} : { category: change.category, flagged: 0 }),
      ...(change.note === undefined ? {} : { note: change.note }),
      ...(change.income_source === undefined ? {} : { income_source: change.income_source }),
    }));
    if (change.category !== undefined) refreshTotals();
  });
  const visibleTxns = attention ? txns.filter((tx) => !actions.dismissedRows.includes(tx.transaction_id)) : txns;
  const dateSort = sort === "newest" || sort === "oldest";
  const reorderRows = visibleTxns.filter((row) => !row.moved_out);
  const reorderIndices = new Map(reorderRows.map((row, i) => [row.transaction_id, i]));
  const reorderEnabled = canReorder && dateSort && !loading && !loadingMore && !actions.busy;
  const saveOrder = async (move: DayMove) => {
    if (!reorderEnabled || orderLock.current) return;
    const mine = requestId.current;
    const from = reorderRows.findIndex((tx) => tx.transaction_id === move.id);
    const to = reorderRows.findIndex((tx) => tx.transaction_id === move.anchor);
    if (from < 0 || to < 0 || (move.side === "before" ? from === to - 1 : from === to + 1)) return;
    orderLock.current = true;
    setSavingOrder(true);
    setOrderStatus("");
    setErr("");
    setTxns((rows) => {
      const moved = rows.find((tx) => tx.transaction_id === move.id);
      const rest = rows.filter((tx) => tx.transaction_id !== move.id);
      const anchor = rest.findIndex((tx) => tx.transaction_id === move.anchor);
      if (!moved || anchor < 0) return rows;
      rest.splice(anchor + (move.side === "after" ? 1 : 0), 0, moved);
      return rest;
    });
    try {
      await api("/api/books/transactions/reorder", { ...move, sort });
      if (mine !== requestId.current) return;
      setOrderStatus("Order saved.");
      hideDragTip();
    } catch (e) {
      if (mine === requestId.current) {
        const prior = new Map(txns.map((row, index) => [row.transaction_id, index]));
        setTxns((rows) => [...rows].sort((a, b) =>
          (prior.get(a.transaction_id) ?? Infinity) - (prior.get(b.transaction_id) ?? Infinity)));
        setErr(explain(e));
      }
    } finally {
      orderLock.current = false;
      setSavingOrder(false);
    }
  };
  const { list, drag } = useDayReorder(reorderEnabled && !savingOrder, saveOrder);

  // Hide for now: the selected charges leave this list and its totals on this phone only.
  const hideSelected = () => {
    const picked = txns.filter((t) => selection.includes(t.transaction_id));
    const n = hideCharges(picked.map((t) => ({ id: t.transaction_id, merchant: t.merchant || t.name || "", amount: Number(t.amount) || 0, date: t.date || "" })));
    setSelecting(false);
    setSelection([]);
    const ids = picked.map((t) => t.transaction_id);
    if (n) showToast((n === 1 ? "1 charge" : n + " charges") + " hidden for now.", { label: "Undo", run: () => unhideCharges(ids) });
    else showToast("Couldn't hide more: up to 300 charges can be hidden at once. Show some again first.");
  };
  // Reload when charges are hidden or shown again (here, from a sheet, or from the bar).
  const hiddenNow = useHidden();
  const hiddenKey = hiddenNow.map((x) => x.id).join(",");
  const firstHidden = useRef(true);
  useEffect(() => {
    if (firstHidden.current) { firstHidden.current = false; return; }
    load(filters, q, sort);
  }, [hiddenKey]);

  const archiveSelected = async () => {
    if (await actions.setArchived(selection, true, archiveReason)) {
      setSelecting(false);
      setSelection([]);
      setArchiveReason("");
    }
  };

  const accountName = (id: string) => {
    const a = accounts.find((x) => x.account_id === id);
    return a ? accountDisplayName(a.name, a.mask, a.nickname) : "Account";
  };
  const active = activeCount(filters);
  const sortLabel = sort === "newest" || sort === "oldest" ? "Date" : sort === "largest" || sort === "smallest" ? "Amount" : sort === "merchant" ? "Merchant" : "Category";
  // What the sort button reads: the order itself, in words.
  const sortShort = ({ newest: "Newest", oldest: "Oldest", largest: "Largest", smallest: "Smallest", merchant: "Merchant", category: "Category" } as Record<string, string>)[sort] || sortLabel;
  const sortDirLabel = { newest: "Newest first", oldest: "Oldest first", largest: "Largest first", smallest: "Smallest first", merchant: "Merchant A to Z", category: "Category A to Z" }[sort] || "";
  const flip: Record<string, string> = { newest: "oldest", oldest: "newest", largest: "smallest", smallest: "largest", merchant: "merchant", category: "category" };

  const removeChip = (p: Partial<Filters>) => apply({ ...filters, ...p });
  const appliedChip: React.CSSProperties = { ...chip(false), background: "var(--surface)", display: "inline-flex", alignItems: "center", justifyContent: "center", boxSizing: "border-box", flex: "0 0 auto", whiteSpace: "nowrap" };
  // Sum of the rows shown under each date heading, computed once per list.
  const dailyTotals = useMemo(() => {
    const m = new Map<string, number>();
    // A charge moved to another month is listed on its day but not added in.
    for (const x of visibleTxns) if (!x.moved_out && !x.archived) m.set(x.date || "", (m.get(x.date || "") || 0) + (Number(x.amount) || 0));
    return m;
  }, [visibleTxns]);
  const chipFor = (key: string, label: string, onRemove: () => void) => (
    <button key={key} type="button" onClick={onRemove} aria-label={"Remove filter " + label} style={appliedChip}>{label} ×</button>
  );
  const typeName = (x: string) => (TYPES.find((t) => t[0] === x) || ["", x])[1];
  const datePresetLabel = (f: Filters) => {
    if (f.preset === "custom") {
      const pretty = (s: string) => { const [y, m, d] = s.split("-"); return y && m && d ? MONTHS[Number(m) - 1] + " " + Number(d) + ", " + y : ""; };
      if (f.from && f.to) return f.from === f.to ? pretty(f.from) : pretty(f.from) + " – " + pretty(f.to);
      return f.from ? "From " + pretty(f.from) : f.to ? "Through " + pretty(f.to) : "All dates";
    }
    if (f.preset === "month") { const m = thisMonth(); return MONTHS[Number(m.slice(5, 7)) - 1] + " " + m.slice(0, 4); }
    if (f.preset.startsWith("m:")) return MONTHS[Number(f.preset.slice(7, 9)) - 1] + " " + f.preset.slice(2, 6);
    return (datePresets().find((d) => d[0] === f.preset) || ["", "Date"])[1];
  };

  // The month switcher: shown when the dates are one calendar month.
  const [totalsInfo, setTotalsInfo] = useState(false);
  // The filter badge leaves out the dates: they're shown in the month header.
  const spendingOnly = isSpendingOnly(filters);
  const extraActive = active - (filters.preset !== DEFAULT_PRESET ? 1 : 0) - (spendingOnly ? 2 : 0);
  const shownView: View | "" = view === "income" ? "income" : spendingOnly ? "spending" : filters.types.length ? "" : "all";
  const pickView = (v: View) => {
    try { localStorage.setItem(VIEW_KEY, v); } catch (e) {}
    setViewState(v);
    if (v === "all" && filters.types.length) apply({ ...filters, types: [] });
    if (v === "spending" && !spendingOnly) apply({ ...filters, types: ["s", "r"] });
    window.scrollTo({ top: 0 });
  };
  const viewSwitch = (
    <div role="tablist" aria-label="Show" style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 2, padding: 3, borderRadius: 12, background: "var(--surface)" }}>
      {([["all", "All"], ["spending", "Spending"], ["income", "Income"]] as [View, string][]).map(([v, label]) => {
        const on = shownView === v;
        return (
          <button key={v} type="button" role="tab" aria-selected={on} onClick={() => pickView(v)}
            style={{ minHeight: 36, border: 0, borderRadius: 9, font: "inherit", fontSize: 14, fontWeight: on ? 700 : 550, cursor: "pointer",
              background: on ? "var(--bg)" : "transparent", color: on ? "var(--text)" : "var(--text2)", boxShadow: on ? "0 1px 3px rgba(0,0,0,.12)" : "none", transition: "background .15s" }}>{label}</button>
        );
      })}
    </div>
  );
  const searchingAll = searchesAllDates(filters, q);
  const viewMonth = searchingAll ? "" : filters.preset === "month" ? thisMonth() : filters.preset === "last" ? shiftMonth(thisMonth(), -1) : filters.preset.startsWith("m:") ? filters.preset.slice(2) : "";
  const oldestMonth = months.length ? [...months].sort()[0] : START_DATE.slice(0, 7);
  const goMonth = (m: string) => apply({ ...filters, preset: m === thisMonth() ? "month" : "m:" + m, from: "", to: "" });
  const headerLabel = searchingAll ? "All dates" : datePresetLabel(filters);
  const extraChips = [
    ...(spendingOnly ? [] : filters.types.map((x) => chipFor("t" + x, typeName(x), () => removeChip({ types: filters.types.filter((y) => y !== x) })))),
    ...filters.cats.map((x) => chipFor("c" + x, x, () => removeChip({ cats: filters.cats.filter((y) => y !== x) }))),
    ...filters.accts.map((x) => chipFor("a" + x, accountName(x), () => removeChip({ accts: filters.accts.filter((y) => y !== x) }))),
    ...(filters.min || filters.max ? [chipFor("amt", "Amount", () => removeChip({ min: "", max: "" }))] : []),
    ...(filters.pending ? [chipFor("pend", filters.pending === "1" ? "Pending only" : "Posted only", () => removeChip({ pending: "" }))] : []),
    ...(attention ? [chipFor("att", "Needs attention", () => removeChip({ attention: false }))] : []),
    ...(filters.uncategorized ? [chipFor("unc", "Uncategorized", () => removeChip({ uncategorized: false }))] : []),
    ...(filters.includeInternal ? [chipFor("int", "With transfers", () => removeChip({ includeInternal: false }))] : []),
    ...(filters.includeArchived ? [chipFor("arch", "Include archived", () => removeChip({ includeArchived: false }))] : []),
  ];

  if (view === "income") return (
    <div data-screen="ledger" style={{ ...pageStyle, gap: 10 }}>
      <PageHeader title="Income" />
      {viewSwitch}
      <IncomePage embedded />
    </div>
  );

  return (
    <div data-screen="ledger" style={{ ...pageStyle, gap: 10 }}>
      <PageHeader title="Transactions" />
      {filters.transactionId ? <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={rowMeta}>Transaction from your email</span>
        <a href={apiBase() + "/transactions"} style={linkBtn}>See all transactions</a>
      </div> : null}
      {viewSwitch}
      {/* Top (redesigned 2026-11-30): slim search, a month switcher with count and sort,
          extra filters only when set, one-line totals. */}
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <div style={{ position: "relative", flex: 1, minWidth: 0 }}>
          <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="var(--text2)" strokeWidth="2.2" strokeLinecap="round" style={{ position: "absolute", left: 13, top: 12 }}><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.6-3.6" /></svg>
          <input aria-label="Search" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { load(filters, q, sort); window.scrollTo({ top: 0, behavior: "smooth" }); } }}
            style={{ ...field, height: 42, minHeight: 42, borderRadius: 21, paddingLeft: 38, paddingRight: q ? 40 : 14, background: "var(--surface)", border: "1px solid transparent" }} />
          {q ? (
            <button type="button" aria-label="Clear search" title="Clear search" onClick={() => setQ("")}
              style={{ position: "absolute", right: 2, top: 0, display: "flex", alignItems: "center", justifyContent: "center", width: 40, height: 42, padding: 0, border: 0, background: "transparent", color: "var(--text2)", fontSize: 20, cursor: "pointer" }}>×</button>
          ) : null}
        </div>
        <button type="button" onClick={() => setFiltersOpen(true)} aria-label={"Filter transactions" + (extraActive ? ", " + extraActive + " applied" : "")} title="Filter transactions"
          style={{ position: "relative", display: "inline-flex", alignItems: "center", justifyContent: "center", width: 42, height: 42, flex: "0 0 42px", padding: 0, border: 0, borderRadius: 21, background: extraActive ? "var(--accent-subtle)" : "var(--surface)", color: extraActive ? ACCENT : "var(--text)", cursor: "pointer" }}>
          <Icon><path d="M4 7h16M7 12h10M10 17h4" /></Icon>
          {extraActive > 0 ? <span style={{ position: "absolute", top: -3, right: -3, minWidth: 17, height: 17, padding: "0 3px", borderRadius: 10, background: ACCENT, color: ON_ACCENT, fontSize: 10, fontWeight: 700, lineHeight: "17px", boxSizing: "border-box", border: "1px solid var(--bg)" }}>{extraActive}</span> : null}
        </button>
        {visibleTxns.some((tx) => tx.archived !== undefined) && !selecting && (
          <div style={{ position: "relative", flex: "0 0 auto" }}>
            <button type="button" aria-label="More transaction actions" aria-expanded={moreOpen} onClick={() => setMoreOpen(!moreOpen)}
              style={{ border: 0, background: "transparent", color: "var(--text)", width: 32, height: 44, padding: 0, display: "grid", placeItems: "center", cursor: "pointer" }}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
            </button>
            {moreOpen && <>
              <button type="button" aria-label="Close transaction actions" onClick={() => setMoreOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 19, border: 0, background: "transparent" }} />
              <div style={{ position: "absolute", top: "100%", right: 0, zIndex: 20, padding: 4, width: 184, borderRadius: 10, background: "var(--bg)", border: "1px solid var(--hairline)", boxShadow: "0 4px 16px rgba(0,0,0,.18)" }}>
                <button type="button" autoFocus onKeyDown={e => { if (e.key === "Escape") setMoreOpen(false); }} onClick={() => { setMoreOpen(false); setSelecting(true); setSelection([]); }}
                  style={{ width: "100%", minHeight: 44, textAlign: "left", padding: "0 10px", border: 0, borderRadius: 6, background: "transparent", color: "var(--text)", font: "inherit", cursor: "pointer" }}>Select to hide or archive</button>
              </div>
            </>}
          </div>
        )}
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, minHeight: 44 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 2, minWidth: 0 }}>
          {viewMonth ? <MonthPicker month={viewMonth} oldest={oldestMonth} onSelect={goMonth} /> : <>
            <button type="button" onClick={() => setFiltersOpen(true)} aria-label={"Dates: " + headerLabel + ". Change dates"}
              style={{ border: 0, background: "transparent", color: "var(--text)", font: "700 17px var(--font)", padding: "0 4px", minHeight: 40, cursor: "pointer", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: 0 }}>{headerLabel}</button>
            {searchingAll ? <span style={{ fontSize: 12, color: "var(--text2)", whiteSpace: "nowrap" }}>while searching</span>
              : <button type="button" aria-label="Back to this month" onClick={() => goMonth(thisMonth())} style={{ ...linkBtn, fontSize: 13 }}>This month</button>}
          </>}
        </div>
        <div style={{ display: "flex", alignItems: "center", flex: "0 0 auto" }}>
          <span style={{ fontSize: 13, color: "var(--text2)", marginRight: 4, whiteSpace: "nowrap" }} aria-live="polite">{loading ? "…" : facets.total === 1 ? "1 transaction" : facets.total + " transactions"}</span>
        <div style={{ position: "relative", display: "inline-flex", alignItems: "center", flex: "0 0 auto" }}>
          <button type="button" aria-haspopup="menu" aria-expanded={sortOpen} aria-label={"Sort by " + sortLabel} onClick={() => setSortOpen(!sortOpen)}
            style={{ border: 0, background: "transparent", color: "var(--text)", font: "600 13px var(--font)", padding: "0 6px", minHeight: TAP, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 5 }}>
            {sortShort} <span style={{ fontSize: 10, opacity: 0.7 }}>▾</span>
          </button>
          {sort !== "merchant" && sort !== "category" ? (
            <button type="button" aria-label={sortDirLabel + ". Reverse order"} onClick={() => changeSort(flip[sort])}
              style={{ border: 0, background: "transparent", color: "var(--text)", width: TAP, minHeight: TAP, fontSize: 19, cursor: "pointer" }}>{sort === "oldest" || sort === "smallest" ? "↑" : "↓"}</button>
          ) : null}
          {sortOpen ? (
            <>
              <button type="button" aria-label="Close sort menu" onClick={() => setSortOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 19, border: 0, background: "transparent", cursor: "default" }} />
              <div role="menu" aria-label="Sort by" onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setSortOpen(false); } }} style={{ position: "absolute", right: 0, top: "100%", zIndex: 20, minWidth: 165, padding: 6, borderRadius: 12, background: "var(--surface)", border: "1px solid var(--hairline)", boxShadow: "0 8px 24px rgba(0,0,0,.15)" }}>
                {SORTS.map(([id, label]) => {
                  const on = sort === id || (id === "newest" && sort === "oldest") || (id === "largest" && sort === "smallest");
                  return (
                    <button key={id} type="button" role="menuitemradio" aria-checked={on} autoFocus={on} onClick={() => { changeSort(id); setSortOpen(false); }}
                      style={{ display: "block", width: "100%", minHeight: 44, padding: "0 12px", textAlign: "left", border: 0, borderRadius: 8, background: on ? "var(--hairline)" : "transparent", color: on ? ACCENT : "var(--text)", fontSize: 14, fontWeight: on ? 650 : 450, cursor: "pointer" }}>{label}</button>
                  );
                })}
              </div>
            </>
          ) : null}
        </div>
        </div>
      </div>

      {extraChips.length ? (
        <div style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 4, scrollbarWidth: "thin" }}>
          {extraChips}
          {extraChips.length > 1 ? <button type="button" onClick={() => { setQ(""); apply({ ...blank(), preset: filters.preset, from: filters.from, to: filters.to }, ""); }} style={linkBtn}>Clear</button> : null}
        </div>
      ) : null}

      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        {attention && visibleTxns.some(keepable) && (
          <button type="button" style={btn} disabled={actions.busy || loading} onClick={() => actions.confirmAi(visibleTxns.filter(keepable).map((tx) => tx.transaction_id))}>
            Looks right: keep all {visibleTxns.filter(keepable).length}
          </button>
        )}
        {attention && actions.unsuggested(visibleTxns).length > 0 && (
          <button type="button" style={btn} disabled={actions.suggesting || loading} onClick={() => actions.suggest(visibleTxns)}>
            {actions.suggesting ? "Getting suggestions…" : "Suggest categories"}
          </button>
        )}

        {attention && dismissedCount > 0 && <button type="button" style={linkBtn} disabled={actions.busy} onClick={actions.restoreDismissed}>Restore dismissed</button>}
        {filters.preset === "before-start" && <a style={{ ...appliedChip, textDecoration: "none" }} href={apiBase() + "/api/books/export?to=" + addDays(START_DATE, -1)}>Export {BEFORE_LABEL.toLowerCase()} CSV</a>}
      </div>
      {selecting && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <button type="button" style={linkBtn} onClick={() => { setSelecting(false); setSelection([]); }}>Cancel</button>
          <input aria-label="Archive reason (optional)" placeholder="Reason (optional)" value={archiveReason} maxLength={160}
            onChange={(e) => setArchiveReason(e.target.value)} style={{ ...field, flex: "1 1 150px", minWidth: 0 }} />
          <button type="button" style={primary} disabled={!selection.length || loading || actions.busy} onClick={archiveSelected}>
            Archive selected{selection.length ? " (" + selection.length + ")" : ""}
          </button>
          <button type="button" style={btn} data-hide-selected disabled={!selection.length || loading} onClick={hideSelected}>
            Hide for now{selection.length ? " (" + selection.length + ")" : ""}
          </button>
          <button type="button" style={linkBtn} disabled={loading} onClick={() => setSelection(visibleTxns.filter((t) => !t.moved_out).slice(0, 200).map((t) => t.transaction_id))}>Select all shown</button>
        </div>
      )}
      {filtersOpen ? (
        <FilterPanel
          initial={filters}
          search={q}
          sort={sort}
          categories={cats}
          accounts={accounts}
          months={months}
          accountName={accountName}
          onClose={() => setFiltersOpen(false)}
          onApply={(f) => { setFiltersOpen(false); apply(f); }}
        />
      ) : null}

      <div role="group" aria-label="Totals for these filters" style={{ position: "relative", display: "flex", alignItems: "center", gap: 4, padding: "8px 6px 8px 12px", borderRadius: 14, background: "var(--surface)" }}>
        {([[summary.spent < 0 ? "Refunds" : "Spent", Math.abs(summary.spent)], ["In", summary.income], ["Net", summary.net]] as [string, number][]).map(([label, value]) => (
          <div key={label} style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 11, fontWeight: 650, letterSpacing: ".04em", textTransform: "uppercase", color: "var(--text2)" }}>{label === "In" ? "Money in" : label}</div>
            <div style={{ fontSize: 15, fontWeight: 700, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: label === "Net" ? (value >= 0 ? "var(--success)" : "var(--danger)") : "var(--text)" }}>
              {label === "Net" ? (value >= 0 ? "+" : "−") : value < 0 ? "−" : ""}{usd(Math.abs(value))}
            </div>
          </div>
        ))}
        <button type="button" aria-label="How these totals work" aria-expanded={totalsInfo} onClick={() => setTotalsInfo(!totalsInfo)}
          style={{ position: "relative", width: 32, height: 32, flex: "0 0 auto", border: 0, borderRadius: 16, background: totalsInfo ? "var(--hairline)" : "transparent", color: "var(--text2)", cursor: "pointer", fontSize: 15 }}>
          ⓘ{summary.unfiled_in ? <span aria-hidden="true" style={{ position: "absolute", top: 4, right: 4, width: 7, height: 7, borderRadius: 4, background: "var(--accent)" }} /> : null}
        </button>
        {totalsInfo ? <>
          <button type="button" aria-label="Close" onClick={() => setTotalsInfo(false)} style={{ position: "fixed", inset: 0, zIndex: 29, border: 0, background: "transparent", cursor: "default" }} />
          <div role="dialog" aria-label="How these totals work" style={{ position: "absolute", top: "calc(100% + 6px)", right: 0, zIndex: 30, width: "min(320px, 100%)", padding: "12px 14px", borderRadius: 14, background: "var(--bg)", border: "1px solid var(--hairline)", boxShadow: "0 8px 28px rgba(0,0,0,.18)", fontSize: 14, lineHeight: "20px", display: "grid", gap: 6 }}>
            <span>{summary.spent < 0 ? "Refunds exceed spending by " + usd(-summary.spent) + "." : "Spent is net of refunds" + (summary.refunds ? " (" + usd(summary.refunds) + " back)" : "") + "."}</span>
            <span style={{ color: "var(--text2)" }}>Transfers and card payments never count. Trips (Settings, Trips) are left out of Spent and Net, as on Stats and Snapshot.</span>
            {summary.unfiled_in ? <span style={{ color: "var(--text2)" }}>{usd(summary.unfiled_in)} of money in has no category yet, so it isn't counted as income.</span> : null}
          </div>
        </> : null}
      </div>
      {summary.trips && Math.abs(summary.trips) >= 0.005 ? (
        <div style={{ fontSize: 12, color: "var(--text2)", padding: "0 12px", marginTop: -4 }}>{(summary.trips > 0 ? "+ " : "− ") + usd(Math.abs(summary.trips))} trips not counted</div>
      ) : null}

      <Banner text={err} />
      <Banner text={actions.error} />
      <ActionNotices actions={actions} />
      {actions.dismissedId && <button type="button" style={linkBtn} disabled={actions.busy} onClick={actions.undo}>Undo dismissal</button>}
      {ready && !loading && !visibleTxns.length ? <Empty text={filters.transactionId ? "This transaction is no longer available. See all transactions for its latest version." : attention ? "Nothing needs attention." : "No transactions match."} /> : null}

      {canReorder && dateSort && (savingOrder || orderStatus || !dragTipSeen) && visibleTxns.some((tx, i) => tx.date && tx.date === visibleTxns[i + 1]?.date) ? (
        <p role="status" style={{ ...rowMeta, margin: 0, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span>{savingOrder ? "Saving order…" : orderStatus || "Tip: press and hold a row, then drag it within its day."}</span>
          {!savingOrder && !orderStatus ? <button type="button" onClick={hideDragTip} style={{ ...linkBtn, fontSize: 13, minHeight: 32 }}>Got it</button> : null}
        </p>
      ) : null}
      <div ref={list} style={{ isolation: "isolate", display: "flex", flexDirection: "column", gap: 10 }}>
        {visibleTxns.map((tx, index) => {
          const previous = visibleTxns[index - 1];
          const next = visibleTxns[index + 1];
          const lastOfDay = dateSort && (!next || next.date !== tx.date);
          const dateChanged = dateSort && (!previous || previous.date !== tx.date);
          const reorderIndex = reorderIndices.get(tx.transaction_id) ?? -1;
          const neighborAt = (direction: number) => reorderRows[reorderIndex + direction];
          const movable = !selecting && canReorder && dateSort && !!tx.date && reorderIndex >= 0 &&
            (neighborAt(-1)?.date === tx.date || neighborAt(1)?.date === tx.date);
          const moving = drag?.id === tx.transaction_id;
          const marker = drag?.anchor === tx.transaction_id ? drag.side : "";
          const daily = dateChanged ? dailyTotals.get(tx.date || "") || 0 : 0;
          const dateTitle = tx.date ? new Date(tx.date + "T12:00:00").toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", year: "numeric" }) : "Undated";
          const hasHidden = !!tx.date && hiddenDays.has(tx.date);
          return (
            <React.Fragment key={tx.transaction_id}>
              {dateChanged ? (
                <button type="button" className="bx-ledger-touch" onContextMenu={(e) => e.preventDefault()} disabled={!hasHidden} aria-expanded={hasHidden ? openDay === tx.date : undefined}
                  onClick={() => { if (hasHidden) setOpenDay(openDay === tx.date ? "" : tx.date || ""); }}
                  style={{ minHeight: 32, font: "inherit", cursor: hasHidden ? "pointer" : "default", opacity: 1, border: 0, textAlign: "left", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, background: "var(--surface)", color: openDay === tx.date ? ACCENT : "var(--text2)", padding: "3px 16px", marginInline: -16, fontSize: 13, fontWeight: 600, marginTop: index === 0 ? 0 : 4 }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>{dateTitle}{hasHidden && <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={openDay === tx.date ? "M6 15l6-6 6 6" : "M6 9l6 6 6-6"} /></svg>}</span>
                  <span style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{daily > 0 ? "−" : daily < 0 ? "+" : ""}{usd(daily)}</span>
                </button>
              ) : null}
              {dateChanged && hasHidden && tx.date && openDay === tx.date && <DayHistory key={tx.date + lastQuery.current}
                day={tx.date} query={lastQuery.current} renderMoved={(row) => <TransactionRow tx={txns.find((t) => t.transaction_id === row.transaction_id) || row} categories={cats}
                  account={row.account_id ? accountName(row.account_id) : row.account_name} actions={actions} allowArchive />} />}
              {(!dateSort || !tx.moved_out) && <div data-reorder-id={movable ? tx.transaction_id : undefined} data-reorder-date={movable ? tx.date : undefined}
                style={{ position: "relative", display: "flex", zIndex: moving ? 1 : 0 }}>
              {selecting && (
                <label style={{ width: TAP, minHeight: TAP, display: "grid", placeItems: "center", flexShrink: 0 }}>
                  <input type="checkbox" aria-label={"Select " + (tx.merchant || tx.name || "transaction")}
                    checked={selection.includes(tx.transaction_id)} disabled={loading || actions.busy || (selection.length >= 200 && !selection.includes(tx.transaction_id))}
                    onChange={(e) => setSelection((ids) => e.target.checked ? [...ids, tx.transaction_id] : ids.filter((id) => id !== tx.transaction_id))} />
                </label>
              )}

                {marker ? <div aria-hidden="true" style={{ position: "absolute", insetInline: 0, [marker === "before" ? "top" : "bottom"]: -6, height: 3, background: "var(--accent)", borderRadius: 3 }} /> : null}
                <div style={{ flex: 1, minWidth: 0, ...(moving ? { transform: "translate3d(0,var(--drag-y, 0px),0)", borderRadius: 10, boxShadow: "0 3px 12px var(--hairline)", background: "var(--bg)" } : {}) }}>
                  <TransactionRow tx={tx} categories={cats} account={tx.account_id ? accountName(tx.account_id) : tx.account_name}
                    detail={dateSort ? "" : prettyDate(tx.date)} actions={actions} attention={attention} lastOfDay={lastOfDay} allowArchive initialCategoryOpen={filters.transactionId === tx.transaction_id && !tx.pending}
                    reorder={movable ? (direction) => {
                      const neighbor = neighborAt(direction);
                      if (neighbor?.date === tx.date && tx.date) {
                        saveOrder({ id: tx.transaction_id, anchor: neighbor.transaction_id, date: tx.date, side: direction < 0 ? "before" : "after" });
                      }
                    } : undefined} />
                </div>
              </div>}
            </React.Fragment>
          );
        })}
      </div>
      {showTop ? <button type="button" aria-label="Back to top" onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
        style={{ position: "fixed", bottom: "calc(var(--bx-nav-h, 0px) + 16px)", right: 16, zIndex: 90, borderRadius: 999, padding: "10px 14px", border: "1px solid var(--hairline)", background: "var(--surface)", color: "var(--text)", boxShadow: "0 3px 14px rgba(0,0,0,.18)", fontSize: 13, fontWeight: 650, cursor: "pointer" }}>↑ Top</button> : null}
      {hasMore ? (
        <button type="button" disabled={loadingMore || savingOrder} onClick={loadMore} style={btn}>
          {loadingMore ? "Loading…" : "Load more (" + txns.length + " of " + facets.total + " shown)"}
        </button>
      ) : null}
    </div>
  );
}

function FilterPanel(props: {
  initial: Filters;
  search: string;
  sort: string;
  categories: Cat[];
  accounts: Account[];
  months: string[];
  accountName: (id: string) => string;
  onClose: () => void;
  onApply: (f: Filters) => void;
}) {
  const [draft, setDraft] = useState<Filters>({ ...props.initial });
  const [facets, setFacets] = useState<Facets | null>(null);
  const [categoryQuery, setCategoryQuery] = useState("");
  const [expandedCats, setExpandedCats] = useState(false);
  const [expandedAccts, setExpandedAccts] = useState(false);
  // The category search hides behind a small icon by the "Categories" heading, to save space.
  const [catSearchOpen, setCatSearchOpen] = useState(false);
  const [calOpen, setCalOpen] = useState(false);
  const [activeSection, setActiveSection] = useState("dates");
  const filterScrollRef = useRef<HTMLDivElement>(null);
  const scrollToSection = (id: string) => {
    const scroller = filterScrollRef.current;
    const section = scroller?.querySelector<HTMLElement>("#live-filter-" + id);
    if (!scroller || !section) return;
    scroller.scrollTo({ top: section.offsetTop - scroller.offsetTop, behavior: "smooth" });
    setActiveSection(id);
  };
  const syncActiveSection = () => {
    const scroller = filterScrollRef.current;
    if (!scroller) return;
    let current = "dates";
    for (const [id] of SECTIONS) {
      const section = scroller.querySelector<HTMLElement>("#live-filter-" + id);
      if (section && section.getBoundingClientRect().top <= scroller.getBoundingClientRect().top + 55) current = id;
    }
    setActiveSection(current);
  };
  const [narrow, setNarrow] = useState(typeof window !== "undefined" ? window.innerWidth < 740 : true);
  const ref = useDialog(true, props.onClose);
  // Lock the document behind the modal, including mobile Safari/Chrome touch scrolling.
  useEffect(() => {
    const y = window.scrollY;
    const body = document.body;
    const previous = { position: body.style.position, top: body.style.top, left: body.style.left, right: body.style.right, width: body.style.width, overflow: body.style.overflow };
    body.style.position = "fixed";
    body.style.top = "-" + y + "px";
    body.style.left = "0";
    body.style.right = "0";
    body.style.width = "100%";
    body.style.overflow = "hidden";
    return () => {
      Object.assign(body.style, previous);
      window.scrollTo(0, y);
    };
  }, []);

  const patch = (p: Partial<Filters>) => setDraft((d) => ({ ...d, ...p }));
  const toggle = (xs: string[], x: string) => xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x];
  const problem = amountProblem(draft);

  useEffect(() => {
    const fn = () => setNarrow(window.innerWidth < 740);
    window.addEventListener("resize", fn);
    return () => window.removeEventListener("resize", fn);
  }, []);

  // Counts follow the draft. Ask for the summary only, not a page of rows, on each change.
  useEffect(() => {
    if (problem) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const params = buildParams(draft, props.search, props.sort);
      params.set("summary", "1");
      api("/api/books/transactions?" + params.toString()).then((data) => { if (!cancelled) setFacets(facetsOf(data)); }).catch(() => {});
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [JSON.stringify(draft)]);

  const f = facets || emptyFacets;
  const header = (label: string, clear?: () => void) => (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 8 }}>
      <strong style={{ fontSize: 14 }}>{label}</strong>
      {clear ? <button type="button" onClick={clear} style={linkBtn}>Clear</button> : null}
    </div>
  );
  const checkRow = (key: string, label: string, checked: boolean, count: number | null, onToggle: () => void, onOnly: () => void, icon = false) => (
    <div key={key} style={{ display: "flex", alignItems: "center", minHeight: icon ? 48 : 44, gap: 10, borderBottom: "1px solid var(--hairline)" }}>
      <label style={{ display: "flex", alignItems: "center", gap: 10, flex: 1, minWidth: 0, cursor: "pointer", fontSize: icon ? 15 : 14 }}>
        <input type="checkbox" checked={checked} onChange={onToggle} style={{ width: 19, height: 19, accentColor: ACCENT }} />
        {icon ? <CategoryIcon name={label} /> : null}
        <span style={{ overflowWrap: "anywhere" }}>{label}</span>
      </label>
      <button type="button" onClick={onOnly} aria-label={"Only " + label} style={linkBtn}>Only</button>
      <span style={{ fontSize: 12, color: "var(--text2)", minWidth: 22, textAlign: "right" }}>{count == null ? "" : count}</span>
    </div>
  );
  const sectionCount: Record<string, number> = {
    dates: draft.preset !== DEFAULT_PRESET && draft.preset !== "month" ? 1 : 0,
    type: draft.types.length,
    categories: draft.cats.length,
    accounts: draft.accts.length,
    amount: draft.min || draft.max ? 1 : 0,
    status: Number(draft.attention) + Number(draft.uncategorized) + Number(draft.includeInternal) + Number(draft.includeArchived) + (draft.pending ? 1 : 0),
  };
  const facetCount = (map: Record<string, number>, key: string) => (facets ? map[key] || 0 : null);
  // Accounts (2026-11-30): grouped by bank, busiest first, the rest folded like Categories.
  const acctCount = (id: string) => (facets ? f.accounts[id] || 0 : 0);
  const busiest = props.accounts.slice().sort((a, b) => acctCount(b.account_id) - acctCount(a.account_id) || props.accountName(a.account_id).localeCompare(props.accountName(b.account_id)));
  const keepAcct = new Set(expandedAccts ? busiest.map((a) => a.account_id) : busiest.filter((a, i) => i < ACCT_FOLD || draft.accts.includes(a.account_id)).map((a) => a.account_id));
  const acctHidden = props.accounts.length - keepAcct.size;
  const acctGroups: [string, Account[]][] = [];
  for (const a of busiest) {
    if (!keepAcct.has(a.account_id)) continue;
    const bank = (a.institution || "").trim() || "Other";
    const g = acctGroups.find(([b]) => b === bank);
    if (g) g[1].push(a); else acctGroups.push([bank, [a]]);
  }
  const acctRow = (a: Account) => {
    const id = a.account_id, name = props.accountName(id), checked = draft.accts.includes(id);
    const count = facetCount(f.accounts, id);
    const sub = [ACCT_TYPES[(a.type || "").toLowerCase()] || "", a.mask ? "…" + a.mask : ""].filter(Boolean).join(" · ");
    const bank = (a.institution || "").trim();
    return (
      <div key={id} style={{ display: "flex", alignItems: "center", minHeight: 52, gap: 10, borderBottom: "1px solid var(--hairline)" }}>
        <label style={{ display: "flex", alignItems: "center", gap: 10, flex: 1, minWidth: 0, cursor: "pointer" }}>
          <input type="checkbox" checked={checked} onChange={() => patch({ accts: toggle(draft.accts, id) })} style={{ width: 19, height: 19, accentColor: ACCENT, flex: "0 0 auto" }} />
          <span aria-hidden="true" style={{ width: 34, height: 34, flex: "0 0 34px", borderRadius: 11, ...tileStyle(bankHue(bank)), display: "inline-flex", alignItems: "center", justifyContent: "center", fontWeight: 700, fontSize: 15 }}>{(bank || name || "?").trim().charAt(0).toUpperCase()}</span>
          <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
            <span style={{ fontSize: 15, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
            {sub ? <span style={{ fontSize: 12, color: "var(--text2)" }}>{sub}</span> : null}
          </span>
        </label>
        <button type="button" onClick={() => patch({ accts: [id] })} aria-label={"Only " + name} style={linkBtn}>Only</button>
        <span style={{ fontSize: 12, color: "var(--text2)", minWidth: 22, textAlign: "right" }}>{count == null ? "" : count}</span>
      </div>
    );
  };
  // Compact controls (2026-11-30 tidy-up): small chips, phone-style switches, a 3-way segment.
  const small = (on: boolean): React.CSSProperties => ({ ...chip(on), flex: "0 0 auto", whiteSpace: "nowrap", minHeight: 34, padding: "5px 12px", fontSize: 13 });
  const toggleRow = (label: string, on: boolean, set: (v: boolean) => void, hint?: string) => (
    <button type="button" role="switch" aria-checked={on} onClick={() => set(!on)}
      style={{ display: "flex", alignItems: "center", gap: 12, width: "100%", minHeight: 48, padding: "4px 0", border: 0, borderBottom: "1px solid var(--hairline)", background: "transparent", color: "var(--text)", font: "inherit", fontSize: 15, textAlign: "left", cursor: "pointer" }}>
      <span style={{ flex: 1, minWidth: 0 }}>{label}{hint ? <span style={{ display: "block", fontSize: 12, color: "var(--text2)" }}>{hint}</span> : null}</span>
      <span aria-hidden="true" style={{ position: "relative", width: 44, height: 26, flex: "0 0 44px", borderRadius: 13, background: on ? ACCENT : "var(--border)", transition: "background .15s" }}>
        <span style={{ position: "absolute", top: 3, left: on ? 21 : 3, width: 20, height: 20, borderRadius: 10, background: "#fff", boxShadow: "0 1px 3px rgba(0,0,0,.25)", transition: "left .15s" }} />
      </span>
    </button>
  );
  // Long-press a Type chip to show only that type.
  const pressTimer = useRef<number | null>(null);
  const pressed = useRef(false);
  const holdHandlers = (onHold: () => void) => ({
    onPointerDown: () => { pressed.current = false; pressTimer.current = window.setTimeout(() => { pressed.current = true; onHold(); try { navigator.vibrate?.(10); } catch (e) {} }, 500); },
    onPointerUp: () => { if (pressTimer.current) window.clearTimeout(pressTimer.current); },
    onPointerLeave: () => { if (pressTimer.current) window.clearTimeout(pressTimer.current); },
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
  });

  const allCats = props.categories.slice().sort((a, b) => (f.categories[b.name] || 0) - (f.categories[a.name] || 0) || a.name.localeCompare(b.name));
  const matchingCats = allCats.filter((c) => c.name.toLowerCase().includes(categoryQuery.toLowerCase()));
  const shownCats = categoryQuery || expandedCats ? matchingCats : matchingCats.filter((c, i) => i < 7 || draft.cats.includes(c.name));

  const body = (
    <div style={{ display: "flex", flexDirection: "column", gap: 22, padding: "12px 0 18px" }}>
      <section id="live-filter-dates" style={{ scrollMarginTop: 12 }}>
        {header("Date range")}
        <div style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 6, scrollbarWidth: "thin" }}>
          {/* All date choices on one scrolling line, "Before the start" included (it also turns
              off Needs attention and shows transfers, as before). The calendar shows for Custom. */}
          {datePresets().map(([v, label]) =>
            <button type="button" key={v} aria-pressed={draft.preset === v}
              onClick={() => v === "custom" ? setCalOpen(true) : patch(v === "before-start" ? { preset: v, attention: false, includeInternal: true } : { preset: v })}
              style={small(draft.preset === v)}>{label}</button>)}
        </div>
        {/* Custom opens the calendar at once; the range text below reopens it. */}
        <CalendarRangePicker hideField open={calOpen} onOpenChange={setCalOpen}
          from={draft.preset === "custom" ? draft.from : dateRange(draft)[0]} to={draft.preset === "custom" ? draft.to : (dateRange(draft)[1] || todayISO())}
          onChange={(from, to) => patch({ preset: "custom", from, to })} />
        <button type="button" aria-label="Date range. Tap to pick dates on the calendar" onClick={() => setCalOpen(true)} style={{ border: 0, background: "transparent", padding: "6px 0 0", fontSize: 13, color: draft.preset === "custom" ? ACCENT : "var(--text2)", cursor: "pointer", textAlign: "left", font: "inherit" }}>
          {(() => { const [from, to] = dateRange(draft); const t = from || to ? (from ? prettyDate(from) : "The beginning") + (to && to !== from ? " – " + prettyDate(to) : to === from ? "" : " – today") : "All dates"; return t; })()} <span aria-hidden="true">▦</span>
        </button>
      </section>
      <section id="live-filter-categories" style={{ scrollMarginTop: 12 }}>
        {/* The magnifier itself grows into a small search field on the heading line, and shrinks
            back to the icon when you stop searching (leave it empty, tap ×, or press Escape). */}
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, minHeight: 36 }}>
          {catSearchOpen ? null : <strong style={{ fontSize: 14 }}>Categories</strong>}
          <div style={{ flex: "1 1 auto", maxWidth: catSearchOpen ? 1000 : 36, minWidth: 36, height: 36, margin: "-4px 0", display: "flex", alignItems: "center", borderRadius: 18, overflow: "hidden", background: catSearchOpen ? "var(--hairline)" : "transparent", transition: "max-width .22s ease, background-color .22s ease" }}>
            {catSearchOpen ? <>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true" style={{ flex: "0 0 auto", marginLeft: 11, color: "var(--text2)" }}><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.6-3.6" /></svg>
              <input aria-label="Find a category" placeholder="Search categories" autoFocus value={categoryQuery}
                onChange={(e) => setCategoryQuery(e.target.value)}
                onBlur={() => { if (!categoryQuery.trim()) { setCategoryQuery(""); setCatSearchOpen(false); } }}
                onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setCategoryQuery(""); setCatSearchOpen(false); } }}
                style={{ flex: 1, minWidth: 0, height: 36, border: 0, outline: "none", background: "transparent", color: "var(--text)", font: "inherit", fontSize: 15, padding: "0 6px" }} />
              <button type="button" aria-label="Close category search" onMouseDown={(e) => e.preventDefault()}
                onClick={() => { setCategoryQuery(""); setCatSearchOpen(false); }}
                style={{ flex: "0 0 auto", width: 36, height: 36, border: 0, background: "transparent", color: "var(--text2)", fontSize: 20, cursor: "pointer" }}>×</button>
            </> : <button type="button" aria-label="Search categories" onClick={() => setCatSearchOpen(true)}
              style={{ width: 36, height: 36, display: "inline-flex", alignItems: "center", justifyContent: "center", border: 0, borderRadius: 18, background: "transparent", color: "var(--text2)", cursor: "pointer" }}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.6-3.6" /></svg>
            </button>}
          </div>
          {catSearchOpen ? null : <span style={{ flex: "1 1 auto" }} />}
          {draft.cats.length ? <button type="button" onClick={() => patch({ cats: [] })} style={linkBtn}>Clear</button> : null}
        </div>
        {shownCats.map((c) => checkRow(c.name, c.name, draft.cats.includes(c.name), facetCount(f.categories, c.name), () => patch({ cats: toggle(draft.cats, c.name), uncategorized: false }), () => patch({ cats: [c.name], uncategorized: false }), true))}
        {!categoryQuery && matchingCats.length > shownCats.length ? <button type="button" onClick={() => setExpandedCats(true)} style={linkBtn}>Show all {matchingCats.length}</button> : null}
        {expandedCats && !categoryQuery ? <button type="button" onClick={() => setExpandedCats(false)} style={linkBtn}>Show fewer</button> : null}
      </section>
      <section id="live-filter-type" style={{ scrollMarginTop: 12 }}>
        {header("Type", draft.types.length ? () => patch({ types: [] }) : undefined)}
        <div style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 4, scrollbarWidth: "thin" }}>
          {TYPES.map(([id, label]) => {
            const on = draft.types.includes(id);
            const n = facetCount(f.types, id);
            return (
              <button key={id} type="button" aria-pressed={on} {...holdHandlers(() => patch({ types: [id] }))}
                onClick={() => { if (pressed.current) { pressed.current = false; return; } patch({ types: toggle(draft.types, id) }); }}
                style={small(on)}>{label}{n == null ? "" : <span style={{ opacity: 0.7, marginLeft: 6, fontVariantNumeric: "tabular-nums" }}>{n}</span>}</button>
            );
          })}
        </div>
        <p style={{ margin: "6px 0 0", fontSize: 12, color: "var(--text2)" }}>Tap to add or remove. Press and hold to show only that type.</p>
      </section>
      <section id="live-filter-accounts" style={{ scrollMarginTop: 12 }}>
        {header("Accounts", draft.accts.length ? () => patch({ accts: [] }) : undefined)}
        {acctGroups.map(([bank, list]) => (
          <div key={bank} style={{ marginBottom: 6 }}>
            {acctGroups.length > 1 ? <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: ".05em", textTransform: "uppercase", color: "var(--text2)", margin: "8px 0 2px" }}>{bank}</div> : null}
            {list.map(acctRow)}
          </div>
        ))}
        {acctHidden > 0 ? <button type="button" onClick={() => setExpandedAccts(true)} style={linkBtn}>Show all {props.accounts.length}</button> : null}
        {expandedAccts && props.accounts.length > ACCT_FOLD ? <button type="button" onClick={() => setExpandedAccts(false)} style={linkBtn}>Show fewer</button> : null}
      </section>
      <section id="live-filter-amount" style={{ scrollMarginTop: 12 }}>
        {header("Amount", draft.min || draft.max ? () => patch({ min: "", max: "" }) : undefined)}
        <div style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 4, scrollbarWidth: "thin" }}>
          {[["", "25", "Under $25"], ["25", "100", "$25–$100"], ["100", "", "$100+"], ["200", "", "$200+"]].map(([min, max, label]) => (
            <button key={label} type="button" aria-pressed={draft.min === min && draft.max === max} onClick={() => patch({ min, max })} style={small(draft.min === min && draft.max === max)}>{label}</button>
          ))}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10 }}>
          {([["Min", draft.min, (v: string) => patch({ min: v })], ["Max", draft.max, (v: string) => patch({ max: v })]] as [string, string, (v: string) => void][]).map(([lbl, value, set], i) => (
            <React.Fragment key={lbl}>
              {i ? <span style={{ color: "var(--text2)" }}>–</span> : null}
              <label style={{ position: "relative", flex: 1, minWidth: 0 }}>
                <span style={{ position: "absolute", left: 12, top: 10, color: "var(--text2)", fontSize: 15, pointerEvents: "none" }}>$</span>
                <input aria-label={lbl + " amount"} inputMode="decimal" placeholder={lbl} value={value} onChange={(e) => set(e.target.value)} style={{ ...field, height: 40, minHeight: 40, paddingLeft: 26 }} />
              </label>
            </React.Fragment>
          ))}
        </div>
      </section>
      <section id="live-filter-status" style={{ scrollMarginTop: 12 }}>
        {header("Status", draft.attention || draft.uncategorized || draft.includeInternal || draft.includeArchived || draft.pending ? () => patch({ attention: false, uncategorized: false, includeInternal: false, includeArchived: false, pending: "" }) : undefined)}
        {/* Needs attention lives here (it used to be a button on the page). From the budget start. */}
        {toggleRow("Needs attention", draft.attention, (v) => patch(v ? { attention: true, preset: draft.preset === "before-start" ? "since-start" : draft.preset } : { attention: false }), "Uncategorized, or filed but not checked yet")}
        {toggleRow("Uncategorized only", draft.uncategorized, (v) => patch({ uncategorized: v, cats: v ? [] : draft.cats }))}
        {toggleRow("Show transfers & card payments", draft.includeInternal, (v) => patch({ includeInternal: v }), "Never counted in totals")}
        {toggleRow("Include archived", draft.includeArchived, (v) => patch({ includeArchived: v }))}
        <div role="group" aria-label="Posted or pending" style={{ display: "flex", gap: 2, padding: 3, marginTop: 12, borderRadius: 12, background: "var(--surface)" }}>
          {[["", "All"], ["0", "Posted"], ["1", "Pending"]].map(([v, label]) => (
            <button key={v || "any"} type="button" aria-pressed={draft.pending === v} onClick={() => patch({ pending: v })}
              style={{ flex: 1, minHeight: 36, border: 0, borderRadius: 9, background: draft.pending === v ? "var(--bg)" : "transparent", color: draft.pending === v ? "var(--text)" : "var(--text2)", fontWeight: draft.pending === v ? 650 : 500, fontSize: 14, cursor: "pointer", boxShadow: draft.pending === v ? "0 1px 3px rgba(0,0,0,.12)" : "none" }}>{label}</button>
          ))}
        </div>
      </section>
    </div>
  );

  const nav = (
    <div style={{ display: "flex", gap: 6, overflowX: "auto", padding: "8px 0", scrollbarWidth: "thin", background: "var(--bg)", zIndex: 3, borderBottom: "1px solid var(--hairline)" }}>
      {SECTIONS.map(([id, label]) => (
        <button key={id} type="button" onClick={() => scrollToSection(id)}
          aria-pressed={activeSection === id} style={small(activeSection === id)}>
          {label}{sectionCount[id] ? " · " + sectionCount[id] : ""}
        </button>
      ))}
    </div>
  );

  const showLabel = problem ? "Fix the amounts first" : facets ? (f.total === 1 ? "Show 1 transaction" : "Show " + f.total + " transactions") : "Show transactions";
  return (
    <div role="dialog" aria-modal="true" aria-label="Filters" ref={ref}
      style={narrow ? { position: "fixed", inset: 0, zIndex: 100, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "flex-end" } : { position: "fixed", inset: 0, zIndex: 100, background: "rgba(0,0,0,.3)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}
      onClick={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
      <div style={{ background: "var(--bg)", color: "var(--text)", width: "100%", maxWidth: narrow ? undefined : 560, height: narrow ? "calc(100dvh - max(16px, env(safe-area-inset-top)))" : undefined, maxHeight: narrow ? "calc(100dvh - max(16px, env(safe-area-inset-top)))" : "85vh", display: "flex", flexDirection: "column", borderRadius: narrow ? "16px 16px 0 0" : 16, overflow: "hidden", border: narrow ? undefined : "1px solid var(--hairline)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 16px", borderBottom: "1px solid var(--hairline)" }}>
          <strong style={{ flex: 1, fontSize: 18 }}>Filters</strong>
          <button type="button" style={linkBtn} onClick={() => { setDraft(blank()); setCategoryQuery(""); }}>Clear all</button>
          <button type="button" aria-label="Close filters" onClick={props.onClose} style={{ ...btn, minWidth: 44, fontSize: 20 }}>×</button>
        </div>
        <div style={{ padding: "0 16px", flexShrink: 0 }}>{nav}</div><div ref={filterScrollRef} onScroll={syncActiveSection} style={{ overflowY: "auto", overscrollBehavior: "contain", WebkitOverflowScrolling: "touch", padding: "0 16px", flex: 1, minHeight: 0 }}>{body}</div>
        <div style={{ padding: "12px 16px calc(12px + env(safe-area-inset-bottom))", borderTop: "1px solid var(--hairline)", display: "flex", flexDirection: "column", gap: 6 }}>
          {problem ? <Banner text={problem} /> : null}
          <button type="button" disabled={!!problem} onClick={() => props.onApply(draft)} style={{ ...primary, width: "100%", opacity: problem ? 0.5 : 1 }}>{showLabel}</button>
        </div>
      </div>
    </div>
  );
}
