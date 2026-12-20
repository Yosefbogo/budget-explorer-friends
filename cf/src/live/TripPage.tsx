// Trip Mode (/budget/trip): type in cash spending on the phone while traveling.
// The selected trip opens to its transactions. The plus button opens the one-screen expense form.
// Adding a spend is one fixed screen that never scrolls (a full-height flex column, 100dvh,
// overflow hidden): a slim top strip (sync, Test, More), the amount large with the COP/USD
// chip, two compact rows (category chip + optional title; date chip + small ATM cash /
// Cash I brought toggle), and the page's own
// calculator keypad pinned to the bottom with the check button beside it. The keypad
// never collapses. The check with no category opens the shared slide-up category picker
// (CategoryPickerSheet) first, so it stays amount → name → category. Everything else that
// used to sit below the entry (ATM cash in, Count cash, Trip so far, Recent, import, links)
// is behind the "More" button in a slide-up panel, or behind the date chip (spread across
// days). Opening /budget/trip?full=1 shows the old scrolling page with all of it inline.
// The transaction list (2026-12-10, modelled on the owner's TravelSpend viewer) opens with a
// header: the server's "Spent so far", a day's average of it, cash left and a daily chart by
// subcategory (tap a day to filter). Under it, Expenses / Stats tabs; the list's filters are
// rounded buttons that open slide-up sheets (cf/src/live/TripStats.tsx, sums in trip_stats.ts).
// Test mode (the "Test" pill) saves entries that never count anywhere and can be deleted.
// Works with a weak connection: every save goes into a queue in localStorage first and is
// sent when the phone is online (retried on "online", every 15 s, and when the tab comes
// back). Each save carries an id made here, so a retry never saves twice. A service worker
// scoped to /budget/trip (cf/src/trip_sw.js) lets the page open with no signal at all.
// The money rules for trip rows are in cf/src/trip_api.js and MONEY_RULES.md.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, apiBase } from "./api";
import { todayISO, usd, prettyDate } from "./format";
import {
  Banner, CategoryIcon, Empty, Loading, Section, btn, card, chip, chipRow, dangerBtn, field, listRow, muted,
  pageStyle, primary, rowMeta, rowTitle, amountStyle, statLabel, linkBtn, categoryColor,
} from "./ui";
import { BottomSheet, CategoryPickerSheet } from "./TransactionRow";
import { calcDisplay, calcPress, calcValue, hasMath } from "./trip_calc";
import { CardCandidate, CardCandidatesSheet, SubcatSheet, TripEdit, TripEditSheet, TripFundingBank, TripMatchOption, TripRefund, TripRow, UNSORTED, isSpending } from "./TripParts";
import { LOC, LocalWord, fmtLocal, fmtRate, isWhole, localWord, roundLocal, setLocalCurrency, tripCurrencyOf } from "./trip_currency";
import { DayStrip, FilterPill, PickOption, PickSheet, PlainIcon, TabSwitch, TripStatsTab } from "./TripStats";
import { StatDay, biggest, dayAverage, daySeries, groupBy } from "./trip_stats";

type Wallet = "cash" | "free" | "card";
type CardAccount = { account_id: string; name: string; mask: string; institution: string; type: string };
type CashSource = "exchange" | "atm" | "other";
const CASH_SOURCES: CashSource[] = ["exchange", "atm", "other"];
function cashSourceLabel(s: CashSource | string): string {
  return s === "exchange" ? "Currency exchange" : s === "atm" ? "ATM withdrawal" : "Other " + localWord() + " received";
}
// The trip's own currency (LOC(), pesos unless Settings says otherwise) or dollars.
type Currency = string;
type Trip = { category: string; from: string; to: string; currency?: string };
type Dupe = { transaction_id: string; date: string; usd: number; name: string };
type Entry = {
  id: string; kind: "spend" | "topup" | "card" | "funding"; wallet?: Wallet; date: string | null; usd: number | null; amount: number | null;
  currency: string; rate: number | null; name?: string; category: string; trip: string; note: string; days?: number;
  test?: number; created_at?: string | null; duplicates?: Dupe[];
  pending?: number; statement_name?: string; match?: { manual_id: string; status: string } | null; card?: string | null; options?: TripMatchOption[];
  source?: string; bank_id?: string | null; bank?: TripFundingBank | null; refunds?: TripRefund[]; refund_usd?: number;
};
type Atm = { transaction_id: string; date: string; usd: number; name: string; category: string; pending: number; is_transfer: boolean; linked?: number; before?: string | null };
type Market = { rate: number; day: string; source: string; stale: boolean } | null;
type Day = { date: string; cash: number; cards: number; total: number; in_trip: boolean };
type TripData = {
  ready: boolean;
  test?: boolean;
  trips: Trip[];
  trip: Trip | null;
  categories: { name: string; group: string }[];
  today: string;
  trip_mode?: boolean;
  wallets: null | {
    cash: { cop_left: number; usd_left: number; rate: number | null; topped_up_cop: number; topped_up_usd: number };
    free: { start: number | null; currency: Currency; left: number | null };
  };
  recent: Entry[];
  transactions?: Entry[];
  cash_ledger?: null | {
    funding: { id: string; source: CashSource; date: string; cop: number; usd_cents: number; created_at: string;
      bank_id?: string | null; bank?: TripFundingBank | null; refunds?: TripRefund[]; refund_usd?: number; options?: TripMatchOption[] }[];
    funded_usd: number; card_usd: number; spent_cop: number; received_cop: number; left_cop: number; reference_rate: number;
    refunds_usd?: number; net_funded_usd?: number; gross_funded_usd?: number;
    // Cash pool: pool_rate = pesos received / dollars paid (null until some pesos cost dollars).
    short_cop?: number; pool_rate?: number | null; rate_is_temp?: boolean; cash_usd?: number; left_usd?: number | null;
  };
  cards?: CardAccount[];
  card_ready?: boolean;
  summary: null | { trip: string; by_category: { category: string; usd: number; cop: number; count: number; cash_usd?: number; card_usd?: number }[]; cash_usd: number; cards_usd: number; cards_count: number; total_usd: number;
    pesos_left?: { cop: number; usd: number | null; short_cop: number } };
  subcategories?: string[];
  card_candidates?: CardCandidate[];
  atm: Atm[];
  market?: Market;
  dashboard?: null | { days: Day[]; days_in_trip: number; days_so_far: number; per_day_usd: number; atm_vs_market_pct: number | null };
};
type Job = { key: string; path: string; body: any; at: string; label: string; entry?: Entry };

const QUEUE_KEY = "bx-trip-queue";
const CACHE_KEY = "bx-trip-cache";
const RATE_KEY = "bx-trip-rate";
const BROUGHT_RATE_KEY = "bx-trip-brought-rate";
const PREFS_KEY = "bx-trip-prefs";
const TEST_KEY = "bx-trip-test";
const DISMISS_KEY = "bx-trip-dupes-ok";
const SKIP_CARDS_KEY = "bx-trip-cards-skip";
const TAB_KEY = "bx-trip-tab";
const RETRY_MS = 15000;

function load<T>(key: string, fallback: T): T {
  try { const v = JSON.parse(localStorage.getItem(key) || "null"); return v == null ? fallback : v; } catch (e) { return fallback; }
}
function store(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
}
function newId(): string {
  try { if (crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID(); } catch (e) {}
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12) + "-" + Math.random().toString(36).slice(2, 12);
}
function cop(n: number): string {
  return fmtLocal(n);
}
function money(n: number, cur: string): string {
  return cur === "USD" ? usd(n) : fmtLocal(n, cur);
}
function now(): string {
  return new Date().toISOString();
}
// Errors worth retrying later: no connection, sign-in expired, or the server is busy.
function retryable(e: any): boolean {
  const code = e instanceof ApiError ? e.message : "network";
  return ["network", "signed-out", "unauthorized", "server-error", "request-failed", "bad-response", "trip-not-ready", "db-unbound"].includes(code);
}
const ERRORS: Record<string, string> = {
  "trip-unknown": "That trip is not in Settings → Trips.",
  "trip-rate": "Set the rate per dollar first.",
  "bad-category": "Pick a category.",
  "bad-amount": "Check the amount.",
  "trip-currency": "ATM cash is in the trip's own currency only.",
  "trip-days": "Days must be 1 to 60.",
  "trip-test-mode": "Test mode never changes bank rows.",
  "trip-not-linked": "That ATM row was not marked from here.",
  "trip-cash-bank": "That bank withdrawal is no longer available to link.",
  "trip-cash-bank-used": "That bank withdrawal already has a cash entry.",
  "trip-cash-source": "Choose where the cash came from.",
  "trip-name": "Enter a name up to 120 characters.",
  "trip-entry-missing": "This expense is no longer available to rename.",
  "trip-csv-empty": "That file has no rows.",
  "trip-csv-columns": "That is not a TravelSpend export (needs amount and datePaid).",
  "trip-subcat": "That subcategory name can't be used (it is income, a transfer or a trip).",
  "trip-entry-fixed": "Only the note of this entry can change.",
  "trip-note": "Notes can be up to 500 characters.",
  "trip-cash-linked-usd": "The dollars come from the linked bank withdrawal. Unlink it to type them.",
  "trip-card": "That card is no longer linked.",
  "trip-card-taken": "That bank charge is already matched or no longer available.",
  "trip-wallet": "Choose how it was paid.",
  "trip-card-linked": "That card charge is already matched. Unlink it first.",
};
const CARD_KEY = "bx-trip-card";

export default function TripPage() {
  const [test, setTest] = useState<boolean>(() => load<boolean>(TEST_KEY, false) === true);
  const cacheKey = CACHE_KEY + (test ? "-test" : "");
  const [data, setData] = useState<TripData | null>(() => load<TripData | null>(cacheKey, null));
  const [loadErr, setLoadErr] = useState("");
  const [queue, setQueue] = useState<Job[]>(() => load<Job[]>(QUEUE_KEY, []));
  const [failed, setFailed] = useState<string[]>([]);
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));
  const [signedOut, setSignedOut] = useState(false);
  const prefs = load<{ wallet?: Wallet; currency?: Currency; trip?: string }>(PREFS_KEY, {});
  const [tripName, setTripName] = useState<string>(prefs.trip || "");
  const [mode, setMode] = useState<"spend" | "topup" | "count">("spend");
  const [wallet, setWallet] = useState<Wallet>(prefs.wallet || "cash");
  const [currency, setCurrency] = useState<Currency>(prefs.currency === "USD" ? "USD" : LOC());
  const [expr, setExpr] = useState("");
  const [category, setCategory] = useState("");
  const [pickerFor, setPickerFor] = useState<null | "pick" | "save">(null);
  const [note, setNote] = useState("");
  const [noteOpen, setNoteOpen] = useState(false);
  const [date, setDate] = useState(() => todayISO());
  const [spreadOpen, setSpreadOpen] = useState(false);
  // ?full=1 (or the "Full trip page" link in More) shows the old scrolling page with the
  // dashboard, recent entries and import inline. Remembered on this phone until ?full=0.
  const [full, setFull] = useState<boolean>(() => {
    try { return new URLSearchParams(window.location.search).get("full") === "1"; } catch (e) { return false; }
  });
  const [moreOpen, setMoreOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [fundingOpen, setFundingOpen] = useState(false);
  const [fundingEdit, setFundingEdit] = useState<Entry | null>(null);
  const [cardAcct, setCardAcct] = useState<string>(() => load<string>(CARD_KEY, ""));
  const [selection, setSelection] = useState<{ entry: Entry; waiting: boolean } | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [dateOpen, setDateOpen] = useState(false);
  const [name, setName] = useState("");
  const [days, setDays] = useState(1);
  const [rate, setRate] = useState<string>(() => String(load<number | string>(RATE_KEY, "") || ""));
  const [broughtRate, setBroughtRate] = useState<string>(() => String(load<number | string>(BROUGHT_RATE_KEY, load(RATE_KEY, "")) || ""));
  const [toast, setToast] = useState<{ id: string; text: string } | null>(null);
  const [msg, setMsg] = useState("");
  const [dismissed, setDismissed] = useState<string[]>(() => load<string[]>(DISMISS_KEY, []));
  // The list: Cash / Card / All, one subcategory, and a search over name, note and subcategory.
  const [kindFilter, setKindFilter] = useState<"all" | "cash" | "card">("all");
  const [subFilter, setSubFilter] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  // The viewer (2026-12-10): Expenses / Stats tabs, a day picked on the daily chart, the sort,
  // and which slide-up filter sheet is open.
  const [tab, setTabState] = useState<"list" | "stats">(() => (load<string>(TAB_KEY, "list") === "stats" ? "stats" : "list"));
  const setTab = (t: "list" | "stats") => { setTabState(t); store(TAB_KEY, t); };
  const [dayFilter, setDayFilter] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<"new" | "old" | "amt">("new");
  const [pickOpen, setPickOpen] = useState<null | "sub" | "kind" | "sort">(null);
  const [subcatsOpen, setSubcatsOpen] = useState(false);
  const [cardsOpen, setCardsOpen] = useState(false);
  const [cardsBusy, setCardsBusy] = useState(false);
  const [cardsErr, setCardsErr] = useState("");
  const [skipCards, setSkipCards] = useState<string[]>(() => load<string[]>(SKIP_CARDS_KEY, []));
  const [cardUndo, setCardUndo] = useState<{ text: string; before: any[] } | null>(null);
  const flushing = useRef(false);
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const ratesAsked = useRef(false);

  useEffect(() => { document.title = (test ? "TEST · " : "") + "Trip · Budget"; }, [test]);
  useEffect(() => { store(PREFS_KEY, { wallet, currency, trip: tripName }); }, [wallet, currency, tripName]);
  useEffect(() => { store(TEST_KEY, test); setData(load<TripData | null>(CACHE_KEY + (test ? "-test" : ""), null)); }, [test]);

  // Offline start and "Add to Home screen", for this page only.
  useEffect(() => {
    const base = apiBase();
    try {
      if ("serviceWorker" in navigator) navigator.serviceWorker.register(base + "/trip-sw.js", { scope: base + "/trip" }).catch(() => {});
    } catch (e) {}
    const link = document.createElement("link");
    link.rel = "manifest";
    link.href = base + "/trip.webmanifest";
    link.crossOrigin = "use-credentials";
    document.head.appendChild(link);
    return () => { link.remove(); };
  }, []);

  const saveQueue = useCallback((next: Job[]) => {
    queueRef.current = next;
    store(QUEUE_KEY, next);
    setQueue(next);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const q = new URLSearchParams();
      if (tripName) q.set("trip", tripName);
      if (test) q.set("test", "1");
      const d: TripData = await api("/api/books/trip" + (q.toString() ? "?" + q.toString() : ""));
      setData(d);
      store(CACHE_KEY + (test ? "-test" : ""), d);
      setLoadErr("");
      setSignedOut(false);
      // The daily rate is fetched by a cron; if it has not run today, ask once in the background.
      if (d.ready && (!d.market || d.market.stale) && !ratesAsked.current) {
        ratesAsked.current = true;
        api("/api/books/trip/rates/refresh", {}).then(() => refresh()).catch(() => {});
      }
    } catch (e: any) {
      if (e instanceof ApiError && e.message === "signed-out") setSignedOut(true);
      if (e instanceof ApiError && e.message === "network") { setOnline(false); setLoadErr(""); }
      else setLoadErr("Could not load the trip: " + (e && e.message));
    }
  }, [tripName, test]);

  // Send queued saves in order. Stops at the first one that should be retried later.
  const flush = useCallback(async () => {
    if (flushing.current) return;
    flushing.current = true;
    let sent = 0;
    try {
      while (queueRef.current.length) {
        const job = queueRef.current[0];
        try {
          const body = job.path === "/api/books/trip/spend" && !job.body.name?.trim()
            ? { ...job.body, name: job.body.note?.trim() || job.entry?.name || job.body.category }
            : job.body;
          await api(job.path, body);
          if (job.path === "/api/books/trip/rename") {
            const applyName = (entries: Entry[]) => entries.map((entry) =>
              entry.kind === "spend" && entry.id === job.body.id ? { ...entry, name: job.body.name } : entry);
            setData((current) => current && {
              ...current, recent: applyName(current.recent),
              transactions: current.transactions && applyName(current.transactions),
            });
          }
          sent++;
          setSignedOut(false);
        } catch (e: any) {
          if (retryable(e)) {
            if (e instanceof ApiError && (e.message === "signed-out" || e.message === "unauthorized")) setSignedOut(true);
            break;
          }
          const code = e instanceof ApiError ? e.message : "error";
          setFailed((f) => [...f, job.label + ": " + (ERRORS[code] || code)]);
        }
        saveQueue(queueRef.current.filter((j) => j.key !== job.key));
      }
    } finally {
      flushing.current = false;
    }
    if (sent) refresh();
  }, [refresh, saveQueue]);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    const on = () => { setOnline(true); flush(); refresh(); };
    const off = () => setOnline(false);
    const vis = () => { if (document.visibilityState === "visible") { flush(); } };
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    document.addEventListener("visibilitychange", vis);
    const timer = window.setInterval(() => { if (queueRef.current.length) flush(); }, RETRY_MS);
    flush();
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
      document.removeEventListener("visibilitychange", vis);
      window.clearInterval(timer);
    };
  }, [flush, refresh]);

  const enqueue = (job: Job) => {
    saveQueue([...queueRef.current, job]);
    window.setTimeout(flush, 0);
  };

  const trip = data?.trip || null;
  // Every formatter and label below uses this trip's currency.
  setLocalCurrency(tripCurrencyOf(trip));
  const walletRate = data?.wallets?.cash.rate || null;
  const market = data?.market && data.market.rate > 0 ? data.market.rate : null;
  const rateInput = wallet === "free" ? broughtRate : rate;
  const typedRate = Number(rateInput) > 0 ? Number(rateInput) : null;
  const changeBroughtRate = (value: string) => { setBroughtRate(value); store(BROUGHT_RATE_KEY, value); };
  const pooled = Boolean(data?.cash_ledger);
  // Card: typed in pesos or dollars, in either mode; the bank's dollars replace it when it syncs.
  const byCard = wallet === "card" && Boolean(data?.card_ready);
  const picked: Currency = currency === "USD" ? "USD" : LOC();
  const cur: Currency = byCard ? picked : (pooled || wallet === "cash" ? LOC() : picked);
  // Same order as the server: ATM cash uses its ATM rate; otherwise typed, daily feed, ATM.
  const useRate = byCard ? (cur === "USD" ? 1 : (typedRate || market || walletRate))
    : data?.cash_ledger?.reference_rate ?? (cur === "USD" ? 1 : (wallet === "cash" && walletRate ? walletRate : (typedRate || market || walletRate)));
  const calc = calcValue(expr);
  const raw = calc == null ? 0 : calc;
  const amount = cur === "USD" ? Math.round(raw * 100) / 100 : roundLocal(raw, cur);
  const usdPreview = useRate ? amount / useRate : null;

  const recentNames = useMemo(() => {
    const seen: string[] = [];
    for (const e of data?.recent || []) {
      const n = (e.name || "").trim();
      if (e.kind === "spend" && n && n !== e.category && !seen.includes(n) && seen.length < 8) seen.push(n);
    }
    return seen;
  }, [data]);
  const spendingCats = useMemo(() => (data?.categories || []).map((c) => c.name), [data]);
  // The trip's own subcategories. A change still waiting to sync shows straight away.
  const queuedSubcats = queue.filter((j) => j.path === "/api/books/trip/subcats" && j.body.trip === (data?.trip?.category || ""));
  const subcats: string[] = (() => {
    const server = data?.subcategories && data.subcategories.length ? data.subcategories : spendingCats;
    if (!queuedSubcats.length) return server;
    const last = queuedSubcats[queuedSubcats.length - 1].body;
    const gone = new Set(queuedSubcats.flatMap((j) => [...(j.body.renames || []).map((r: any) => r.from), ...(j.body.removals || []).map((r: any) => r.name)]).map((n: string) => n.toLowerCase()));
    const out: string[] = [...last.list];
    for (const n of server) if (!gone.has(n.toLowerCase()) && !out.some((x) => x.toLowerCase() === n.toLowerCase())) out.push(n);
    return out;
  })();
  const cats = subcats;

  const press = (k: string) => {
    setMsg("");
    setExpr((e) => calcPress(e, k));
  };

  const resetEntry = () => {
    setExpr(""); setName(""); setNote(""); setNoteOpen(false); setDays(1); setSpreadOpen(false);
    setDate(todayISO()); setCategory(""); setPickerFor(null); setDateOpen(false);
  };

  const problem = (): string => {
    if (!trip) return "Add this trip in Settings → Trips first.";
    if (calc == null) return "Check the math on the keypad.";
    if (!(amount > 0)) return "Type an amount on the keypad.";
    if (!name.trim()) return "Enter a name for this expense.";
    if (cur !== "USD" && !useRate) return "Type the " + localWord() + "-per-dollar rate below first.";
    return "";
  };

  // The round check button: save, or ask for the category first (amount → name → category).
  const onCheck = () => {
    const why = problem();
    if (why) {
      setMsg(why);
      if (amount > 0 && !name.trim()) nameInput.current?.focus();
      return;
    }
    setMsg("");
    if (category) saveSpend(category);
    else setPickerFor("save");
  };

  const saveSpend = (cat: string) => {
    const nm = name.trim();
    if (!trip || !nm) return;
    const id = newId();
    const nt = note.trim();
    const paid: Wallet = byCard ? "card" : pooled ? "free" : (wallet === "card" ? "free" : wallet);
    const body = { id, trip: trip.category, wallet: paid, pooled: pooled && !byCard, amount, currency: cur, rate: cur !== "USD" && typedRate ? typedRate : undefined,
      card: byCard && cardAcct ? cardAcct : undefined, name: nm, category: cat, note: nt, date, days, test };
    const entry: Entry = { id, kind: "spend", wallet: paid, date, created_at: now(), usd: usdPreview, amount, currency: cur, rate: useRate, name: nm, category: cat, trip: trip.category, note: nt, days, test: test ? 1 : 0 };
    enqueue({ key: id, path: "/api/books/trip/spend", body, at: now(), label: money(amount, cur) + " " + nm, entry });
    setToast({ id, text: (test ? "Test: " : "Saved ") + money(amount, cur) + " · " + nm + " · " + cat });
    resetEntry();
    setAdding(false);
  };

  const addFunding = (source: CashSource, cop: number, usd: number, date: string, bankId: string) => {
    if (!trip) return;
    const id = newId();
    const at = now();
    const entry: Entry = { id, kind: "funding", date, created_at: at, usd, amount: cop, currency: LOC(), rate: null,
      name: cashSourceLabel(source), category: "", trip: trip.category, note: "", test: test ? 1 : 0 };
    enqueue({ key: id, path: "/api/books/trip/cash-funding", body: { id, source, cop, usd, date, bank_id: bankId, trip: trip.category, test }, at, label: "Add " + localWord(), entry });
    setFundingOpen(false);
  };

  // Pesos received: change pesos, dollars (while unlinked), date, or the withdrawal it is linked to.
  const editFunding = (entry: Entry, changes: { cop?: number; usd?: number; date?: string; bank_id?: string | null }) => {
    enqueue({ key: "funding-edit-" + entry.id + "-" + Date.now(), path: "/api/books/trip/cash-funding/edit", body: { id: entry.id, test: Boolean(entry.test), ...changes }, at: now(), label: "Edit " + localWord() });
    setFundingEdit(null);
  };
  const linkCard = (entry: Entry, bankId: string) => {
    enqueue({ key: "card-link-" + entry.id, path: "/api/books/trip/link-card", body: { manual_id: entry.id, bank_id: bankId }, at: now(), label: "Match card charge" });
  };
  const unlinkCard = (manualId: string) => {
    enqueue({ key: "card-unlink-" + manualId + "-" + Date.now(), path: "/api/books/trip/unlink-card", body: { manual_id: manualId }, at: now(), label: "Unlink card charge" });
  };

  const removeFunding = (entry: Entry) => {
    const waiting = queueRef.current.some((job) => job.key === entry.id);
    if (waiting && !flushing.current) { saveQueue(queueRef.current.filter((job) => job.key !== entry.id)); return; }
    enqueue({ key: "funding-remove-" + entry.id, path: "/api/books/trip/cash-funding/remove", body: { id: entry.id, test: Boolean(entry.test) }, at: now(), label: "Remove cash source" });
  };

  const remove = (id: string) => {
    setToast(null);
    const waiting = queueRef.current.find((j) => j.key === id);
    if (waiting && !flushing.current) { saveQueue(queueRef.current.filter((j) => j.key !== id)); return; }
    enqueue({ key: "del-" + id, path: "/api/books/trip/delete", body: { id }, at: now(), label: "Delete" });
  };

  // Edits from the list (note, subcategory, and for cash: name, amount, date, days). Saved through
  // the same offline queue as new expenses; an expense still waiting to sync is edited in place.
  const saveEdit = (entry: Entry, edit: TripEdit) => {
    setSelection(null);
    if (!Object.keys(edit).length) return;
    const waiting = queueRef.current.find((j) => j.key === entry.id && j.path === "/api/books/trip/spend");
    if (waiting && !flushing.current) {
      const body = { ...waiting.body };
      const e: Entry = { ...(waiting.entry as Entry) };
      if (edit.name !== undefined) { body.name = edit.name; e.name = edit.name; }
      if (edit.note !== undefined) { body.note = edit.note; e.note = edit.note; }
      if (edit.sub !== undefined) { body.category = edit.sub; e.category = edit.sub; }
      if (edit.date !== undefined) { body.date = edit.date; e.date = edit.date; }
      if (edit.days !== undefined) { body.days = edit.days; e.days = edit.days; }
      if (edit.amount !== undefined) { body.amount = edit.amount; e.amount = edit.amount; e.usd = e.rate ? edit.amount / (e.currency !== "USD" ? e.rate : 1) : e.usd; }
      saveQueue(queueRef.current.map((j) => (j.key === entry.id ? { ...j, body, entry: e } : j)));
      return;
    }
    const kind = entry.kind === "card" ? "card" : "cash";
    enqueue({ key: "edit-" + newId(), path: "/api/books/trip/edit", body: { kind, id: entry.id, ...edit, test: Boolean(entry.test) }, at: now(), label: "Change " + (entry.name || "entry") });
  };
  const saveSubcats = (list: string[], renames: { from: string; to: string }[] = [], removals: { name: string; into: string }[] = []) => {
    if (!trip) return;
    enqueue({ key: "subcats-" + newId(), path: "/api/books/trip/subcats", body: { trip: trip.category, list, renames, removals, test }, at: now(), label: "Trip subcategories" });
    if (subFilter && [...renames.map((r) => r.from), ...removals.map((r) => r.name)].includes(subFilter)) setSubFilter(null);
  };
  const addSubcat = (name: string) => {
    if (!subcats.some((x) => x.toLowerCase() === name.toLowerCase())) saveSubcats([...subcats, name]);
  };
  // Card charges are the bank's rows: adding them to the trip needs a connection (not queued),
  // and the answer says how each was before, for Undo.
  const addCards = async (ids: string[]) => {
    if (!trip) return;
    setCardsBusy(true); setCardsErr("");
    try {
      const r = await api("/api/books/trip/add-cards", { trip: trip.category, ids });
      setCardsOpen(false);
      setCardUndo({ text: "Added " + (r.changed === 1 ? "1 card charge" : r.changed + " card charges") + " to " + trip.category, before: r.before || [] });
      refresh();
    } catch (e: any) {
      const code = e instanceof ApiError ? e.message : "network";
      setCardsErr(code === "network" ? "No connection. Try again when you're online." : "Not added: " + (ERRORS[code] || code));
    }
    setCardsBusy(false);
  };
  const undoCards = async () => {
    const u = cardUndo;
    setCardUndo(null);
    if (!u || !u.before.length) return;
    try { await api("/api/books/trip/remove-cards", { items: u.before }); } catch (e: any) { setFailed((f) => [...f, "Undo card charges: " + (e && e.message)]); }
    refresh();
  };
  const cardNotTrip = async (entry: Entry, category: string) => {
    setSelection(null);
    try {
      await api("/api/books/trip/remove-cards", { items: [{ id: entry.id, category }] });
      setCardUndo({ text: tripEntryTitle(entry) + " is no longer in the trip", before: [] });
    } catch (e: any) {
      const code = e instanceof ApiError ? e.message : "network";
      setFailed((f) => [...f, tripEntryTitle(entry) + ": " + (code === "network" ? "no connection, try again online" : ERRORS[code] || code)]);
    }
    refresh();
  };
  const skipCard = (id: string) => {
    const next = [...skipCards.filter((x) => x !== id), id].slice(-300);
    setSkipCards(next);
    store(SKIP_CARDS_KEY, next);
  };

  // Asked in place (the site's own style), not with the browser's pop-up.
  const [confirmDeleteTest, setConfirmDeleteTest] = useState(false);
  const deleteAllTest = () => {
    setConfirmDeleteTest(false);
    saveQueue(queueRef.current.filter((j) => !(j.body && j.body.test === true)));
    enqueue({ key: "deltest-" + newId(), path: "/api/books/trip/delete-test", body: {}, at: now(), label: "Delete test entries" });
  };

  const dismissDupe = (id: string) => {
    const next = [...dismissed.filter((x) => x !== id), id].slice(-200);
    setDismissed(next);
    store(DISMISS_KEY, next);
  };

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 8000);
    return () => window.clearTimeout(t);
  }, [toast]);
  useEffect(() => {
    if (!cardUndo) return;
    const t = window.setTimeout(() => setCardUndo(null), 10000);
    return () => window.clearTimeout(t);
  }, [cardUndo]);

  const deleting = new Set(queue.filter((j) => j.path.endsWith("/delete") || j.path.endsWith("/cash-funding/remove")).map((j) => j.body.id));
  const pendingEntries = queue.filter((j) => j.entry && Boolean(j.body?.test) === test).map((j) => j.entry!) as Entry[];
  const serverIds = new Set((data?.recent || []).map((e) => e.id));
  const recent = [
    ...pendingEntries.filter((e) => e.kind !== "funding" && !serverIds.has(e.id)).slice().reverse().map((e) => ({ e, waiting: true })),
    ...(data?.recent || []).filter((e) => !deleting.has(e.id)).map((e) => ({ e, waiting: false })),
  ];

  const queuedNames = new Map(queue.filter((job) => job.path === "/api/books/trip/rename").map((job) => [job.body.id, job.body.name]));
  const queuedEdits = new Map<string, any>();
  for (const j of queue) if (j.path === "/api/books/trip/edit") {
    const k = j.body.kind + ":" + j.body.id;
    queuedEdits.set(k, { ...(queuedEdits.get(k) || {}), ...j.body });
  }
  // An entry as it will be once the changes waiting to sync are saved.
  const shownName = (entry: Entry): Entry => {
    let e = entry.kind === "spend" && queuedNames.has(entry.id) ? { ...entry, name: queuedNames.get(entry.id) } : entry;
    const ed = queuedEdits.get((e.kind === "card" ? "card:" : "cash:") + e.id);
    if (!ed) return e;
    e = { ...e };
    if (ed.name !== undefined) e.name = ed.name;
    if (ed.note !== undefined) e.note = ed.note;
    if (ed.sub !== undefined) e.category = ed.sub || "";
    if (ed.date !== undefined) e.date = ed.date;
    if (ed.days !== undefined) e.days = ed.days;
    if (ed.amount !== undefined) { e.amount = ed.amount; if (e.rate) e.usd = ed.amount / (e.currency !== "USD" ? e.rate : 1); }
    return e;
  };
  const fundingTransactions: Entry[] = (data?.cash_ledger?.funding || []).map((row) => ({
    id: row.id, kind: "funding", date: row.date, created_at: row.created_at, usd: row.usd_cents / 100, amount: row.cop,
    currency: LOC(), rate: null, name: cashSourceLabel(row.source), category: "", trip: trip?.category || "", note: "", test: test ? 1 : 0,
    source: row.source, bank_id: row.bank_id || null, bank: row.bank || null, refunds: row.refunds || [], refund_usd: row.refund_usd || 0, options: row.options || [],
  }));
  const savedExpenses = data?.transactions ?? (data?.recent || []).filter((entry) => entry.trip === trip?.category);
  const savedTransactions = [...savedExpenses, ...fundingTransactions];
  const transactionIds = new Set(savedTransactions.filter((entry) => entry.kind !== "card").map((entry) => entry.id));
  const transactions = [
    ...pendingEntries.filter((entry) => entry.trip === trip?.category && !deleting.has(entry.id) && !transactionIds.has(entry.id)).map((entry) => ({ e: entry, waiting: true })),
    ...savedTransactions.filter((entry) => entry.kind === "card" || !deleting.has(entry.id)).map((entry) => ({ e: entry, waiting: false })),
  ].sort((a, b) => (b.e.date || "").localeCompare(a.e.date || "") || (b.e.created_at || "").localeCompare(a.e.created_at || ""));
  const setFullPage = (on: boolean) => { setFull(on); setMoreOpen(false); setAdding(false); };
  const fixedEntry = !full && mode === "spend" && adding;

  // Focus the amount when the add-expense screen appears.
  const amountRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    try { el.focus({ preventScroll: true }); } catch (e) {}
  }, []);
  // The trip page frame is one screen tall; the entry screen itself does not scroll.
  useEffect(() => {
    if (full) return;
    const html = document.documentElement, body = document.body;
    const prev = [html.style.overflow, body.style.overflow];
    html.style.overflow = "hidden"; body.style.overflow = "hidden";
    return () => { html.style.overflow = prev[0]; body.style.overflow = prev[1]; };
  }, [full]);

  if (!data && !loadErr && online) return <Shell test={test} fixed={fixedEntry}><Loading /></Shell>;

  const testButton = (
    <button type="button" aria-pressed={test} onClick={() => { setTest(!test); resetEntry(); }}
      style={{ ...chip(test), flex: "0 0 auto", fontWeight: 800, ...(test ? { background: "var(--danger)", borderColor: "var(--danger)", color: "var(--on-accent)" } : {}) }}>
      {test ? "TEST ON" : "Test"}
    </button>
  );
  const syncBar = <SyncBar waiting={queue.length} online={online} signedOut={signedOut} onRetry={() => { flush(); refresh(); }} />;
  const notices = (
    <>
      {loadErr ? <Banner text={loadErr} /> : null}
      {failed.length ? (
        <div style={{ ...card, display: "flex", flexDirection: "column", gap: 4 }}>
          {failed.map((f, i) => <Banner key={i} text={"Not saved: " + f} />)}
          <button type="button" style={{ ...linkBtn, alignSelf: "flex-start" }} onClick={() => setFailed([])}>Dismiss</button>
        </div>
      ) : null}
      {data && !data.ready ? <Banner tone="warn" text="Trip Mode is still being set up on the server. Saves wait here until it is ready." /> : null}
      {!trip ? <Banner tone="warn" text="No trip yet. Add one in Settings → Trips (name, from, to)." /> : null}
    </>
  );
  const testCard = test ? (
    <div style={{ ...card, border: "2px dashed var(--danger)", display: "flex", flexDirection: "column", gap: 8 }}>
      <strong style={{ color: "var(--danger)" }}>Test mode</strong>
      <p style={muted}>Entries here are practice: not counted in any total, the email or Live. Bank rows are never changed. Tap Test again to go back.</p>
      {confirmDeleteTest ? (
        <div role="alertdialog" aria-label="Delete every Test entry?" data-confirm-delete-test style={{ display: "grid", gap: 10, padding: 12, borderRadius: 12, border: "1px solid var(--danger)", background: "var(--bg)" }}>
          <strong style={{ fontSize: 15 }}>Delete every Test entry?</strong>
          <span style={{ fontSize: 14, color: "var(--text2)" }}>Real entries stay. This can't be undone.</span>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" style={{ ...dangerBtn, flex: 1, background: "var(--danger)", color: "var(--bg)" }} onClick={deleteAllTest}>Delete</button>
            <button type="button" style={{ ...btn, flex: 1 }} autoFocus onClick={() => setConfirmDeleteTest(false)}>Cancel</button>
          </div>
        </div>
      ) : (
        <button type="button" style={{ ...dangerBtn, alignSelf: "flex-start" }} onClick={() => setConfirmDeleteTest(true)}>Delete all test entries</button>
      )}
    </div>
  ) : null;
  const tripPicker = data && data.trips.length > 1 ? (
    <div style={chipRow} role="radiogroup" aria-label="Trip">
      {data.trips.map((t) => (
        <button key={t.category} type="button" role="radio" aria-checked={trip?.category === t.category} style={chip(trip?.category === t.category)} onClick={() => setTripName(t.category)}>{t.category}</button>
      ))}
    </div>
  ) : null;
  const modeTabs = (
    <div style={chipRow} role="tablist" aria-label="What to add">
      <button type="button" role="tab" aria-selected={mode === "spend"} style={chip(mode === "spend")} onClick={() => { setMode("spend"); setAdding(true); setMoreOpen(false); }}>Add expense</button>
      <button type="button" role="tab" aria-selected={mode === "topup"} style={chip(mode === "topup")} onClick={() => { setMode("topup"); setMoreOpen(false); }}>ATM cash in</button>
      <button type="button" role="tab" aria-selected={mode === "count"} style={chip(mode === "count")} onClick={() => { setMode("count"); setMoreOpen(false); }}>Count ATM cash</button>
    </div>
  );
  const dashboard = <Dashboard data={data} test={test} onFreeCash={(amount, exchangeRate) => {
    if (exchangeRate != null) changeBroughtRate(String(exchangeRate));
    enqueue({ key: "free-" + newId(), path: "/api/books/trip/free-cash", body: { amount, currency: LOC(), trip: trip?.category, test }, at: now(), label: "Starting " + localWord() });
  }} />;
  const recentSection = (
    <Section title={test ? "Test entries" : "Recent"}>
      {!recent.length ? <Empty text="Nothing yet." /> : (
        <div>
          {recent.map(({ e, waiting }) => (
            <RecentRow key={e.id} e={shownName(e)} waiting={waiting} dismissed={dismissed.includes(e.id)} onOpen={() => { setMoreOpen(false); setSelection({ entry: shownName(e), waiting }); }} onDelete={() => remove(e.id)} onDismiss={() => dismissDupe(e.id)} />
          ))}
        </div>
      )}
    </Section>
  );
  const detailsSheet = selection ? (
    <TripEditSheet key={selection.entry.kind + ":" + selection.entry.id} entry={selection.entry} waiting={selection.waiting} pooled={pooled}
      subcats={subcats} spendingCategories={spendingCats}
      onClose={() => setSelection(null)} onSave={(edit) => saveEdit(selection.entry, edit)}
      onAddSubcat={addSubcat} onManageSubcats={() => { setSelection(null); setSubcatsOpen(true); }}
      onDelete={() => { remove(selection.entry.id); setSelection(null); }}
      onRemoveFunding={() => { removeFunding(selection.entry); setSelection(null); }}
      onUnlinkCard={test ? undefined : (manualId) => { unlinkCard(manualId); setSelection(null); }}
      onLinkCard={test ? undefined : (bankId) => { linkCard(selection.entry, bankId); setSelection(null); }}
      onEditFunding={selection.entry.kind === "funding" && !selection.waiting ? () => { setFundingEdit(selection.entry); setSelection(null); } : undefined}
      onNotTrip={(c) => cardNotTrip(selection.entry, c)} />
  ) : null;
  const importCsv = trip ? <ImportCsv trip={trip} test={test} onDone={() => refresh()} /> : null;
  const links = (
    <p style={muted}>
      <a href={apiBase() + "/?home=1"} style={{ color: "var(--accent)" }}>Back to Budget</a>
      {" · "}<a href={apiBase() + "/settings"} style={{ color: "var(--accent)" }}>Trips & Trip Mode settings</a>
      {!full ? <>{" · "}<button type="button" style={linkBtn} onClick={() => setFullPage(true)}>Full trip page</button></> : null}
    </p>
  );
  const toastBox = toast ? (
    <div role="status" style={{ ...(fixedEntry ? { position: "fixed", left: 12, right: 12, bottom: "calc(clamp(196px, 34dvh, 280px) + 24px + env(safe-area-inset-bottom))", maxWidth: 536, margin: "0 auto", zIndex: 60 } : { position: "sticky", bottom: 12 }), ...card, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, boxShadow: "0 4px 16px rgba(0,0,0,.12)" }}>
      <span style={{ fontSize: 15, flex: 1, minWidth: 0 }}>{toast.text}</span>
      {!fixedEntry ? <button type="button" style={btn} onClick={() => {
        const e = pendingEntries.find((x) => x.id === toast.id) || (data?.transactions || []).find((x) => x.id === toast.id);
        setToast(null);
        if (e) setSelection({ entry: shownName(e), waiting: pendingEntries.some((x) => x.id === toast.id) });
      }}>Add note</button> : null}
      <button type="button" style={btn} onClick={() => remove(toast.id)}>Undo</button>
    </div>
  ) : null;
  const picker = pickerFor ? (
    <CategoryPickerSheet
      categories={cats}
      title={"Category · " + money(amount, cur) + (name.trim() ? " · " + name.trim() : "")}
      current={category || undefined}
      onPick={(c) => {
        setCategory(c);
        const save = pickerFor === "save";
        setPickerFor(null);
        if (save) saveSpend(c);
      }}
      onClose={() => setPickerFor(null)}
      footer={<NewSubcat onAdd={(n) => {
        const existing = subcats.find((x) => x.toLowerCase() === n.toLowerCase());
        if (!existing) addSubcat(n);
        const c = existing || n;
        setCategory(c);
        const save = pickerFor === "save";
        setPickerFor(null);
        if (save) saveSpend(c);
      }} />}
    />
  ) : null;
  const dateSheet = dateOpen ? (
    <BottomSheet title="Date" onClose={() => setDateOpen(false)}>
      <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ ...muted, flex: "0 0 auto" }}>Date</span>
        <input type="date" aria-label="Date" value={date} onChange={(e) => { if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) setDate(e.target.value); }}
          style={{ ...field, colorScheme: "dark light" }} />
        {date !== todayISO() ? <button type="button" style={btn} onClick={() => setDate(todayISO())}>Today</button> : null}
      </label>
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 0" }}>
        <span style={{ ...muted, flex: 1 }}>Spread across days{days > 1 ? ": covers " + days + " days from this date" : ""} (a hotel for 3 nights = 3)</span>
        <button type="button" style={btn} aria-label="Fewer days" onClick={() => setDays(Math.max(1, days - 1))}>−</button>
        <span aria-live="polite" style={{ minWidth: 24, textAlign: "center", fontWeight: 700 }}>{days}</span>
        <button type="button" style={btn} aria-label="More days" onClick={() => setDays(Math.min(60, days + 1))}>+</button>
      </div>
      <button type="button" style={{ ...primary, marginBottom: 12 }} onClick={() => setDateOpen(false)}>Done</button>
    </BottomSheet>
  ) : null;
  const spendHeader = (
    <SpendHeader
      category={category}
      showCategory={!fixedEntry}
      amountRef={fixedEntry ? amountRef : undefined}
      onCategory={() => setPickerFor("pick")}
      cur={cur}
      canSwitchCurrency={byCard || (!pooled && wallet === "free")}
      onSwitchCurrency={() => { if (!byCard) { if (pooled) return; if (wallet !== "free") return setMsg("ATM cash is " + localWord() + " only. Pick Cash I brought to use dollars."); } setMsg(""); setCurrency(picked === "USD" ? LOC() : "USD"); setExpr(""); }}
      expr={expr}
      amount={amount}
      usdPreview={pooled && !byCard ? null : usdPreview}
      rate={useRate}
    />
  );
  // Pooled pesos have a temporary rate; a pooled trip in another currency without a rate yet needs one typed.
  const needsRate = byCard ? cur !== "USD" && !market
    : cur !== "USD" && (pooled ? data?.cash_ledger?.reference_rate == null : !(wallet === "cash" && walletRate));
  // Pooled: Cash or Card. Otherwise: ATM cash, Cash I brought, or Card (once the card table exists).
  const paidWith = (style: (on: boolean) => React.CSSProperties) => (!pooled || data?.card_ready) ? (
    <>
      {pooled ? <button type="button" role="radio" aria-checked={!byCard} style={style(!byCard)} onClick={() => { setWallet("cash"); setCurrency(LOC()); }}>Cash</button> : <>
        <button type="button" role="radio" aria-checked={wallet === "cash"} style={style(wallet === "cash")} onClick={() => { setWallet("cash"); setCurrency(LOC()); }}>ATM cash</button>
        <button type="button" role="radio" aria-checked={wallet === "free"} style={style(wallet === "free")} onClick={() => setWallet("free")}>Cash I brought</button>
      </>}
      {data?.card_ready ? <button type="button" role="radio" aria-checked={byCard} style={style(byCard)} onClick={() => setWallet("card")}>Card</button> : null}
    </>
  ) : null;
  const cardPicker = byCard && (data?.cards || []).length > 0 ? (
    <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <span style={{ ...muted, flex: "0 0 auto" }}>Card</span>
      <select style={field} value={cardAcct} aria-label="Which card" onChange={(e) => { setCardAcct(e.target.value); store(CARD_KEY, e.target.value); }}>
        <option value="">Any card (match by amount)</option>
        {(data?.cards || []).map((c) => <option key={c.account_id} value={c.account_id}>{[c.institution, c.name, c.mask ? "…" + c.mask : ""].filter(Boolean).join(" ")}</option>)}
      </select>
    </label>
  ) : null;
  const rateField = needsRate ? (
    <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <span style={{ ...muted, flex: "0 0 auto" }}>{LocalWord()} per $</span>
      <input style={field} inputMode="decimal" value={rateInput} placeholder={market ? "today " + fmtRate(market) : walletRate ? String(walletRate) : "Your exchange rate"}
        onChange={(e) => {
          if (wallet === "free") changeBroughtRate(e.target.value);
          else { setRate(e.target.value); store(RATE_KEY, e.target.value); }
        }} />
    </label>
  ) : null;

  if (!full && mode === "spend" && !adding) {
    // Every trip transaction in one list, card and cash together, newest day first.
    const rows = transactions.map(({ e, waiting }) => ({ e: shownName(e), waiting }))
      .sort((x, y) => (y.e.date || "").localeCompare(x.e.date || "") || (y.e.created_at || "").localeCompare(x.e.created_at || ""));
    const q = query.trim().toLowerCase();
    const filtering = kindFilter !== "all" || Boolean(subFilter) || Boolean(q) || Boolean(dayFilter);
    // A spend spread over several days shows on each of them when a day is picked.
    const onDay = (e: Entry, day: string) => {
      if (!e.date) return false;
      if (e.date === day) return true;
      const n = e.kind === "spend" ? Math.min(60, Math.max(1, Number(e.days) || 1)) : 1;
      return n > 1 && day > e.date && Date.parse(day) - Date.parse(e.date) < n * 86400000;
    };
    const filtered = rows.filter(({ e }) =>
      (kindFilter === "all" || (kindFilter === "card" ? e.kind === "card" : e.kind !== "card")) &&
      (!subFilter || (isSpending(e) && (e.category || UNSORTED) === subFilter)) &&
      (!dayFilter || onDay(e, dayFilter)) &&
      (!q || [e.name, e.note, e.category].some((x) => (x || "").toLowerCase().includes(q))));
    const visible = sortBy === "new" ? filtered
      : sortBy === "old" ? [...filtered].sort((x, y) => (x.e.date || "").localeCompare(y.e.date || "") || (x.e.created_at || "").localeCompare(y.e.created_at || ""))
      : [...filtered].sort((x, y) => (Number(y.e.usd) || 0) - (Number(x.e.usd) || 0));
    const byDate = sortBy !== "amt";
    const spendOf = (e: Entry) => (isSpending(e) && e.usd != null ? e.usd : 0);
    // Daily chart and Stats: every spending row, including ones still waiting to sync.
    const all = rows.map((r) => r.e);
    const series: StatDay[] = trip ? daySeries(all, trip.from, trip.to, UNSORTED) : [];
    const today = todayISO();
    const avg = dayAverage(series, today);
    const kindGroups = groupBy(all, (e) => (e.kind === "card" ? "card" : "cash"));
    const subGroups = groupBy(all, (e) => e.category || UNSORTED);
    const spendCount = all.filter(isSpending).length;
    const pickDay = (d: string | null) => { setDayFilter(d); if (d) setTab("list"); };
    const dayTotals = new Map<string, number>();
    for (const { e } of visible) dayTotals.set(e.date || "", (dayTotals.get(e.date || "") || 0) + spendOf(e));
    const shownTotal = visible.reduce((t, { e }) => t + spendOf(e), 0);
    // Subcategory totals for the chips: the server's, with changes waiting to sync applied.
    const subTotals = new Map<string, { usd: number; count: number }>();
    for (const { e } of rows) if (isSpending(e)) {
      const k = e.category || UNSORTED;
      const x = subTotals.get(k) || { usd: 0, count: 0 };
      x.usd += e.usd || 0; x.count += 1;
      subTotals.set(k, x);
    }
    const candidates = (data?.card_candidates || []).filter((c) => !skipCards.includes(c.transaction_id));
    const dayN = trip ? Math.max(0, Math.min(Math.round((Date.parse(todayISO()) - Date.parse(trip.from)) / 86400000) + 1, Math.round((Date.parse(trip.to) - Date.parse(trip.from)) / 86400000) + 1)) : 0;
    const tripDays = trip ? Math.round((Date.parse(trip.to) - Date.parse(trip.from)) / 86400000) + 1 : 0;
    const SORTS = { new: "Newest first", old: "Oldest first", amt: "Largest first" } as const;
    const count = (n: number) => n + (n === 1 ? " expense" : " expenses");
    const allSpend = subGroups.reduce((t, g) => t + g.usd, 0);
    const pickSheet = pickOpen === "sub" ? (
      <PickSheet title="Subcategory" current={subFilter || ""} onClose={() => setPickOpen(null)}
        onPick={(v) => { setSubFilter(v || null); setPickOpen(null); }}
        options={[
          { value: "", label: "All", icon: <PlainIcon text="∗" />, sub: count(spendCount), amount: usd(allSpend) },
          ...subGroups.map((g): PickOption => ({ value: g.key, label: g.key, icon: <CategoryIcon name={g.key === UNSORTED ? "Uncategorized" : g.key} size={38} />, sub: count(g.count), amount: usd(g.usd) })),
        ]}
        footer={<button type="button" style={{ ...btn, justifySelf: "start", marginTop: 8 }} onClick={() => { setPickOpen(null); setSubcatsOpen(true); }}>Edit subcategories</button>} />
    ) : pickOpen === "kind" ? (
      <PickSheet title="Paid with" current={kindFilter === "all" ? "" : kindFilter} onClose={() => setPickOpen(null)}
        onPick={(v) => { setKindFilter((v || "all") as "all" | "cash" | "card"); setPickOpen(null); }}
        options={[
          { value: "", label: "Cash and card", icon: <PlainIcon text="∗" />, sub: count(spendCount), amount: usd(allSpend) },
          ...(["cash", "card"] as const).map((k): PickOption => {
            const g = kindGroups.find((x) => x.key === k);
            return { value: k, label: k === "card" ? "Card" : "Cash", icon: <PlainIcon text={k === "card" ? "💳" : "💵"} />, sub: count(g ? g.count : 0), amount: usd(g ? g.usd : 0) };
          }),
        ]} />
    ) : pickOpen === "sort" ? (
      <PickSheet title="Sort" current={sortBy} onClose={() => setPickOpen(null)}
        onPick={(v) => { setSortBy(v as "new" | "old" | "amt"); setPickOpen(null); }}
        options={[
          { value: "new", label: SORTS.new, icon: <PlainIcon text="↓" /> },
          { value: "old", label: SORTS.old, icon: <PlainIcon text="↑" /> },
          { value: "amt", label: SORTS.amt, icon: <PlainIcon text="$" /> },
        ]} />
    ) : null;
    return (
      <Shell test={test}>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
          <div style={{ minWidth: 0 }}>
            <h1 style={{ margin: 0, fontSize: 22, overflowWrap: "anywhere" }}>{test ? "Test entries" : trip?.category || "Trip transactions"}</h1>
            {trip ? <p style={{ ...muted, marginTop: 2 }}>{shortDate(trip.from)} – {shortDate(trip.to)}{dayN >= 1 && todayISO() <= trip.to ? " · day " + dayN + " of " + tripDays : ""}</p> : null}
          </div>
          <div style={{ display: "flex", gap: 6, flex: "0 0 auto" }}>
            <button type="button" aria-label="Search" aria-pressed={searchOpen} style={{ ...btn, width: 44, paddingInline: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", ...(searchOpen ? { borderColor: "var(--accent)", color: "var(--accent)" } : {}) }} onClick={() => { if (searchOpen) setQuery(""); setSearchOpen(!searchOpen); }}>
              <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><circle cx="10.5" cy="10.5" r="6.5" /><path d="M15.5 15.5L21 21" /></svg>
            </button>
            <button type="button" aria-haspopup="dialog" aria-expanded={moreOpen} style={btn} onClick={() => setMoreOpen(true)}>More</button>
          </div>
        </div>
        {queue.length || !online || signedOut ? syncBar : null}
        {notices}
        {trip && (
          <TripLedgerSummary data={data} test={test} onAddFunding={() => setFundingOpen(true)}>
            {series.length && spendCount ? <DayStrip days={series} average={avg} selected={dayFilter} unsorted={UNSORTED} today={today} onPick={pickDay} /> : null}
          </TripLedgerSummary>
        )}
        {trip && rows.length ? <TabSwitch tab={tab} onTab={setTab} /> : null}
        {trip && candidates.length && !test ? (
          <button type="button" onClick={() => { setCardsErr(""); setCardsOpen(true); }}
            style={{ ...card, display: "flex", alignItems: "center", gap: 10, textAlign: "left", cursor: "pointer", font: "inherit", color: "inherit", borderColor: "var(--accent)", background: "var(--accent-subtle)" }}>
            <span aria-hidden="true" style={{ fontSize: 22 }}>💳</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <strong style={{ display: "block" }}>{candidates.length === 1 ? "1 card charge" : candidates.length + " card charges"} from the trip dates {candidates.length === 1 ? "isn't" : "aren't"} in the trip</strong>
              <span style={muted}>They count in your monthly spending right now. Tap to review and add them.</span>
            </span>
            <span aria-hidden="true" style={{ color: "var(--accent)", fontSize: 20 }}>›</span>
          </button>
        ) : null}
        {trip && rows.length && tab === "stats" ? (
          <TripStatsTab subs={subGroups} kinds={kindGroups} days={series} average={avg} top={biggest(all, 5)} count={spendCount} unsorted={UNSORTED}
            title={tripEntryTitle}
            onSub={(k) => { setSubFilter(k); setTab("list"); }}
            onKind={(k) => { setKindFilter(k === "card" ? "card" : "cash"); setTab("list"); }}
            onDay={(d) => pickDay(d)}
            onOpen={(e) => setSelection({ entry: e, waiting: queue.some((j) => j.key === e.id) })} />
        ) : null}
        {trip && rows.length && tab === "list" ? (
          <div style={{ display: "grid", gap: 8, flex: "0 0 auto" }}>
            <div role="group" aria-label="Filters" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <FilterPill label={subFilter || "Subcategory"} on={Boolean(subFilter)} onClick={() => setPickOpen("sub")} />
              <FilterPill label={kindFilter === "all" ? "Cash & card" : kindFilter === "card" ? "Card" : "Cash"} on={kindFilter !== "all"} onClick={() => setPickOpen("kind")} />
              <FilterPill label={SORTS[sortBy]} on={false} onClick={() => setPickOpen("sort")} />
              {dayFilter ? (
                <button type="button" aria-label={"Showing " + prettyDate(dayFilter) + ". Show every day"} onClick={() => setDayFilter(null)}
                  style={{ flex: "0 0 auto", display: "inline-flex", alignItems: "center", gap: 6, minHeight: 38, padding: "0 12px 0 14px", border: 0, borderRadius: 999, cursor: "pointer",
                    background: "var(--accent)", color: "var(--on-accent)", font: "600 14px var(--font)", whiteSpace: "nowrap" }}>
                  {shortDate(dayFilter)} <span aria-hidden="true" style={{ fontSize: 16 }}>×</span>
                </button>
              ) : null}
            </div>
            {searchOpen ? (
              <input type="search" autoFocus aria-label="Search trip transactions" placeholder="Search names, notes, subcategories" value={query}
                onChange={(ev) => setQuery(ev.target.value)} style={{ ...field, borderRadius: 999 }} />
            ) : null}
            {filtering ? (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={muted}>{visible.length === 1 ? "1 transaction" : visible.length + " transactions"} · {usd(shownTotal)} spent{subFilter ? " on " + subFilter : ""}</span>
                <button type="button" style={{ ...linkBtn, minHeight: 32 }} onClick={() => { setKindFilter("all"); setSubFilter(null); setDayFilter(null); setQuery(""); setSearchOpen(false); }}>Show all</button>
              </div>
            ) : null}
          </div>
        ) : null}
        {tab === "stats" && trip && rows.length ? null : visible.length ? (
          <div aria-label="Trip transactions">
            {visible.map(({ e, waiting }, index) => (
              <React.Fragment key={e.kind + ":" + e.id}>
                {byDate && (index === 0 || e.date !== visible[index - 1].e.date) && (
                  <h2 style={{ margin: "4px -16px 0", minHeight: 32, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "3px 16px",
                    background: "var(--surface)", color: "var(--text2)", fontSize: 13, fontWeight: 600 }}>
                    <span>{e.date ? prettyDate(e.date) : "No date"}</span>
                    {dayTotals.get(e.date || "") ? <span style={{ fontVariantNumeric: "tabular-nums" }}>{usd(dayTotals.get(e.date || "") || 0)}</span> : null}
                  </h2>
                )}
                <TripRow e={e} waiting={waiting} pooled={pooled} dismissed={dismissed.includes(e.id)}
                  onOpen={() => setSelection({ entry: e, waiting })} onDismiss={() => dismissDupe(e.id)} />
              </React.Fragment>
            ))}
          </div>
        ) : trip && rows.length ? <Empty text="Nothing matches. Tap Show all." /> : trip && <Empty text="No transactions for this trip yet. Tap + to add cash spending." />}
        {toastBox}
        {cardUndo ? (
          <div role="status" style={{ position: "sticky", bottom: 72, ...card, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, boxShadow: "0 4px 16px rgba(0,0,0,.12)" }}>
            <span style={{ fontSize: 15 }}>{cardUndo.text}</span>
            {cardUndo.before.length ? <button type="button" style={btn} onClick={undoCards}>Undo</button> : <button type="button" style={btn} onClick={() => setCardUndo(null)}>OK</button>}
          </div>
        ) : null}
        <div style={{ position: "sticky", bottom: 0, display: "flex", justifyContent: "flex-end", pointerEvents: "none", marginTop: "auto" }}>
          <button type="button" aria-label="Add expense" style={{ ...primary, width: 58, height: 58, borderRadius: "50%", fontSize: 30, padding: 0, pointerEvents: "auto", boxShadow: "0 6px 18px rgba(0,0,0,.25)" }}
            onClick={() => { setToast(null); setAdding(true); }}>+</button>
        </div>
        {moreOpen ? (
          <BottomSheet title="Trip options" onClose={() => setMoreOpen(false)}>
            <div style={{ display: "flex", flexDirection: "column", gap: 16, paddingBottom: 16 }}>
              {tripPicker}
              {trip ? <button type="button" style={{ ...btn, alignSelf: "flex-start" }} onClick={() => { setMoreOpen(false); setSubcatsOpen(true); }}>Edit subcategories</button> : null}
              {!pooled && modeTabs}
              <div>{testButton}</div>
              {testCard}
              {!pooled && dashboard}
              {recentSection}
              {importCsv}
              {links}
            </div>
          </BottomSheet>
        ) : fundingEdit ? <CashFundingSheet atm={test ? [] : data?.atm || []} initial={fundingEdit} onClose={() => setFundingEdit(null)} onSave={addFunding}
          onEdit={(changes) => editFunding(fundingEdit, changes)} onRemove={() => { removeFunding(fundingEdit); setFundingEdit(null); }} />
        : fundingOpen ? <CashFundingSheet atm={test ? [] : data?.atm || []} onClose={() => setFundingOpen(false)} onSave={addFunding} />
          : subcatsOpen ? <SubcatSheet subcats={subcats} totals={subTotals} onClose={() => setSubcatsOpen(false)} onSave={saveSubcats} />
          : cardsOpen && trip ? <CardCandidatesSheet trip={trip.category} candidates={candidates} busy={cardsBusy} error={cardsErr} onClose={() => setCardsOpen(false)} onAdd={addCards} onSkip={skipCard} />
          : pickSheet || detailsSheet}
      </Shell>
    );
  }

  if (fixedEntry) {
    const dateLabel = (date === todayISO() ? "Today" : shortDate(date)) + (days > 1 ? " · " + days + " days" : "");
    // Reworked 2026-12-10 (TravelSpend-style): amount on top, tinted with the category's colour;
    // the subcategories as a grid of icons to tap; then name, date and how it was paid; keypad.
    const busy = queue.length > 0 || !online || signedOut;
    const pill = (on: boolean): React.CSSProperties => ({ minHeight: 38, padding: "0 14px", border: 0, borderRadius: 999, cursor: "pointer", whiteSpace: "nowrap",
      background: on ? "var(--accent)" : "var(--surface)", color: on ? "var(--on-accent)" : "var(--text)", font: "600 14px var(--font)" });
    return (
      <Shell test={test} fixed>
        <div style={{ flex: "0 0 auto", display: "flex", alignItems: "center", gap: 8, minHeight: 44 }}>
          <button type="button" aria-label="Cancel" onClick={() => { resetEntry(); setAdding(false); }}
            style={{ width: 40, height: 40, flex: "0 0 40px", border: 0, borderRadius: 999, background: "var(--surface)", color: "var(--text)", fontSize: 20, cursor: "pointer" }}>✕</button>
          <h1 style={{ flex: 1, minWidth: 0, margin: 0, fontSize: 18, fontWeight: 750, textAlign: "center" }}>{test ? "Test expense" : "New expense"}</h1>
          <span aria-hidden="true" style={{ width: 40, flex: "0 0 40px" }} />
        </div>
        {busy ? <div style={{ flex: "0 0 auto" }}>{syncBar}</div> : null}
        <div style={{ flex: "1 1 auto", minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column", gap: 10, paddingBottom: 8 }}>
          {notices}
          <div style={{ flex: "0 0 auto", borderRadius: 18, padding: "4px 14px",
            background: category ? "color-mix(in srgb, " + categoryColor(category) + " 16%, var(--surface))" : "var(--surface)" }}>
            {category ? (
              <div style={{ display: "flex", alignItems: "center", gap: 8, paddingTop: 8, marginBottom: -6, fontWeight: 650, fontSize: 14 }}>
                <CategoryIcon name={category} size={26} />{category}
              </div>
            ) : null}
            {spendHeader}
          </div>
          <CategoryGrid cats={cats} current={category} onPick={(c) => { setCategory(c === category ? "" : c); setMsg(""); }} onMore={() => setPickerFor("pick")} />
          <label style={{ ...field, flex: "0 0 auto", display: "flex", alignItems: "center", gap: 8, cursor: "text", borderRadius: 14, border: 0, background: "var(--surface)", minHeight: 46 }}>
            <span aria-hidden="true" style={{ color: "var(--text2)" }}>✎</span>
            <input ref={nameInput} value={name} maxLength={120} required placeholder="What was it?" aria-label="Name" enterKeyHint="done"
              style={{ flex: 1, minWidth: 0, width: 40, border: 0, background: "transparent", color: "var(--text)", font: "500 16px var(--font)", padding: 0, outline: "none" }}
              onChange={(e) => setName(e.target.value)} />
          </label>
          <div style={{ flex: "0 0 auto", display: "flex", alignItems: "center", gap: 8, overflowX: "auto", scrollbarWidth: "none" }}>
            <button type="button" style={{ ...pill(days > 1 || date !== todayISO()), flex: "0 0 auto" }} aria-haspopup="dialog"
              aria-label={"Date: " + dateLabel + ". Change date or spread across days"} onClick={() => setDateOpen(true)}>
              📅 {dateLabel}
            </button>
            {(!pooled || data?.card_ready) && (
              <div role="radiogroup" aria-label="Paid with" style={{ display: "flex", gap: 6, flex: "0 0 auto" }}>
                {paidWith(pill)}
              </div>
            )}
          </div>
          {cardPicker}
          {rateField}
          <Banner text={msg} />
        </div>
        <div style={{ flex: "0 0 auto", margin: "0 -12px", padding: "8px 12px calc(8px + env(safe-area-inset-bottom))", background: "var(--bg)", borderTop: "1px solid var(--hairline)" }}>
          <div style={{ display: "flex", alignItems: "stretch", gap: 6 }}>
            <div style={{ flex: 1, minWidth: 0 }}><Keypad onPress={press} currency={cur} fill /></div>
            <button type="button" aria-label="Save" onClick={onCheck}
              style={{ flex: "0 0 60px", borderRadius: 16, border: 0, background: "var(--accent)", color: "var(--on-accent)", fontSize: 28, fontWeight: 800, cursor: "pointer", boxShadow: "0 4px 14px rgba(0,0,0,.25)" }}>
              ✓
            </button>
          </div>
        </div>
        {toastBox}
        {picker}
        {dateSheet}

      </Shell>
    );
  }

  return (
    <Shell test={test}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>{syncBar}</div>
        {testButton}
      </div>
      {testCard}
      {notices}
      {tripPicker}
      {!trip ? null : (
        <p style={muted}>{trip.category} · {prettyDate(trip.from)} to {prettyDate(trip.to)}</p>
      )}

      {!pooled && modeTabs}
      {!full ? <button type="button" style={{ ...linkBtn, alignSelf: "flex-start" }} onClick={() => { setMode("spend"); setAdding(false); }}>Back to trip transactions</button> : null}

      {mode === "spend" ? (
        <>
          {spendHeader}

          <div style={groupCard}>
            <div style={cardRow}>
              <span aria-hidden="true" style={rowIcon}>✎</span>
              <input ref={nameInput} style={plainInput} value={name} maxLength={120} required placeholder="Name" aria-label="Name" onChange={(e) => setName(e.target.value)} />
              <button type="button" style={chip(noteOpen || Boolean(note.trim()))} onClick={() => setNoteOpen(!noteOpen)}>{note.trim() ? "Note ✓" : "+ Note"}</button>
            </div>
            {noteOpen ? (
              <input style={{ ...field, marginBottom: 8 }} value={note} maxLength={200} placeholder="Note" aria-label="Note" onChange={(e) => setNote(e.target.value)} />
            ) : null}
            {recentNames.length ? (
              <div style={{ ...chipRow, paddingBottom: 10 }}>
                {recentNames.map((n) => <button key={n} type="button" style={smallChip(name === n)} onClick={() => setName(n)}>{n}</button>)}
              </div>
            ) : null}

            <div style={{ ...cardRow, borderTop: "1px solid var(--hairline)" }}>
              <span aria-hidden="true" style={rowIcon}>📅</span>
              <input type="date" aria-label="Date" value={date} onChange={(e) => { if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) setDate(e.target.value); }}
                style={{ ...plainInput, colorScheme: "dark light" }} />
              <button type="button" style={chip(days > 1 || spreadOpen)} aria-pressed={days > 1 || spreadOpen} onClick={() => { if (days > 1 || spreadOpen) { setSpreadOpen(false); setDays(1); } else setSpreadOpen(true); }}>
                {days > 1 ? "Spread · " + days + " days" : "Spread across days"}
              </button>
            </div>
            {spreadOpen || days > 1 ? (
              <div style={{ display: "flex", alignItems: "center", gap: 8, paddingBottom: 10 }}>
                <span style={{ ...muted, flex: 1 }}>Covers {days === 1 ? "1 day" : days + " days"} from this date (a hotel for 3 nights = 3)</span>
                <button type="button" style={btn} aria-label="Fewer days" onClick={() => setDays(Math.max(1, days - 1))}>−</button>
                <button type="button" style={btn} aria-label="More days" onClick={() => setDays(Math.min(60, days + 1))}>+</button>
              </div>
            ) : null}

            {(!pooled || data?.card_ready) && (
              <div style={{ ...cardRow, borderTop: "1px solid var(--hairline)" }} role="radiogroup" aria-label="Paid with">
                <span aria-hidden="true" style={rowIcon}>💵</span>
                <span style={{ ...muted, flex: 1 }}>Paid with</span>
                {paidWith(chip)}
              </div>
            )}
          </div>

          {cardPicker}
          {rateField}
          <Banner text={msg} />

          <div style={{ margin: "0 -16px", padding: "0 16px calc(8px + env(safe-area-inset-bottom))", background: "var(--bg)", borderTop: "1px solid var(--hairline)" }}>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" aria-label="Save" onClick={onCheck}
                style={{ width: 56, height: 56, borderRadius: 999, border: 0, background: "var(--accent)", color: "var(--on-accent)", fontSize: 26, fontWeight: 800, cursor: "pointer", margin: "6px 0", boxShadow: "0 4px 14px rgba(0,0,0,.25)" }}>
                ✓
              </button>
            </div>
            <Keypad onPress={press} currency={cur} />
          </div>

          {picker}
        </>
      ) : mode === "topup" ? (
        <TopUp data={data} test={test} onSave={(job) => { enqueue(job); setToast({ id: job.key, text: (test ? "Test: " : "Saved ") + job.label }); setMode("spend"); }} enqueue={enqueue} />
      ) : (
        <CountCash data={data} test={test} trip={trip} onSave={(job) => { enqueue(job); setToast({ id: job.key, text: job.label }); setMode("spend"); }} />
      )}

      {toastBox}

      {!pooled && dashboard}

      {recentSection}
      {detailsSheet}

      {importCsv}

      {full ? (
        <p style={muted}>
          <a href={apiBase() + "/?home=1"} style={{ color: "var(--accent)" }}>Back to Budget</a>
          {" · "}<a href={apiBase() + "/settings"} style={{ color: "var(--accent)" }}>Trips & Trip Mode settings</a>
          {" · "}<button type="button" style={linkBtn} onClick={() => setFullPage(false)}>One-screen entry</button>
        </p>
      ) : links}
    </Shell>
  );
}

// The trip's header: the headline total (the server's, as before), a day's average of it over
// the days so far, what cash is left, and the daily chart passed in as children.
function HeroFigure(props: { label: string; value: string }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: 17, fontWeight: 700, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{props.value}</div>
      <div style={{ fontSize: 13, color: "var(--text2)" }}>{props.label}</div>
    </div>
  );
}
function Hero(props: { total: number; data: TripData | null; extra: React.ReactNode; children?: React.ReactNode; footer?: React.ReactNode }) {
  const d = props.data?.dashboard;
  const soFar = d ? d.days_so_far : 0;
  return (
    <section aria-label="Trip totals" style={{ ...card, display: "grid", gap: 12, marginBlock: 4, padding: 16 }}>
      <div>
        <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text2)" }}>Spent so far</div>
        <div style={{ fontSize: "clamp(34px, 10vw, 44px)", fontWeight: 800, letterSpacing: "-.02em", lineHeight: 1.05, fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" }}>
          {(props.total < 0 ? "−" : "") + usd(props.total)}
        </div>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 22px" }}>
        {soFar ? <HeroFigure value={usd(props.total / soFar)} label="a day" /> : null}
        {d ? <HeroFigure value={soFar + " of " + d.days_in_trip} label="days" /> : null}
        {props.extra}
      </div>
      {props.children}
      {props.footer}
    </section>
  );
}

function TripLedgerSummary({ data, test, onAddFunding, children }: { data: TripData | null; test: boolean; onAddFunding: () => void; children?: React.ReactNode }) {
  const summary = data?.summary;
  const wallets = data?.wallets;
  if (!summary || !wallets) return null;

  const ledger = data?.cash_ledger;
  if (ledger) {
    const cardUsd = ledger.card_usd;
    const signed = (n: number, currency: Currency) => (n < 0 ? "−" : "") + money(n, currency);
    const pooled = ledger.pool_rate != null && ledger.left_usd != null;
    const short = ledger.short_cop ?? 0;
    const poolRate = ledger.pool_rate ?? 0;
    // Trip total = card charges + the dollars paid for pesos (the server's number, with funding);
    // without funding it is the cash at a temporary rate plus cards.
    const total = summary.total_usd;
    const cashUsd = ledger.cash_usd ?? summary.cash_usd;
    return (
      <Hero total={total} data={data}
        extra={<HeroFigure value={signed(ledger.funding.length ? ledger.left_cop : ledger.spent_cop, LOC())}
          label={localWord() + (ledger.funding.length ? " left" : " spent") + (pooled ? " (≈" + signed(ledger.left_usd as number, "USD") + ")" : "")} />}
        footer={
          <div style={{ display: "grid", gap: 8, borderTop: "1px solid var(--hairline)", paddingTop: 10 }}>
            {short > 0 ? (
              <p role="alert" style={{ ...muted, color: "var(--danger)", fontWeight: 600 }}>
                Short {cop(short)}: more {localWord()} were spent than added{pooled ? " (≈" + usd(short / poolRate) + " at the cash rate)" : ""}. Add the missing {localWord()}, with what they cost, so the total is complete.
              </p>
            ) : null}
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px 14px" }}>
              <button type="button" style={btn} onClick={onAddFunding}>Add {localWord()}</button>
              <details style={{ flex: "1 1 220px" }}>
                <summary style={{ ...muted, cursor: "pointer" }}>How this total adds up</summary>
                <p style={muted}>Card charges {signed(cardUsd, "USD")}</p>
                <p style={muted}>Dollars paid for {localWord()} {usd(ledger.funded_usd)} · {cop(ledger.received_cop)} received</p>
                {pooled
                  ? <p style={muted}>Cash rate {poolRate.toLocaleString("en-US", { maximumFractionDigits: poolRate >= 100 ? 1 : 4 })} {localWord()} per $1 (dollars paid ÷ {localWord()} received; free {localWord()} lower it)</p>
                  : ledger.reference_rate != null
                    ? <p style={muted}>No {localWord()} with a dollar cost yet: cash is shown at a temporary {fmtRate(ledger.reference_rate)} {localWord()} per $1 and is priced again when you add them.</p>
                    : <p style={muted}>No {localWord()} with a dollar cost yet: cash is priced at the rate you type until you add them.</p>}
                <p style={muted}>Cash spent {cop(ledger.spent_cop)} · {signed(cashUsd, "USD")}</p>
                {pooled ? <p style={muted}>{LocalWord()} left {signed(ledger.left_cop, LOC())} · ≈{signed(ledger.left_usd as number, "USD")}</p> : null}
                {pooled ? <p style={muted}>Cash spent + {localWord()} left = dollars paid for {localWord()}, so the total is card charges + dollars paid.</p> : null}
                {ledger.refunds_usd ? <p style={muted}>ATM fee refund −{usd(ledger.refunds_usd)} is taken off (paid {usd(ledger.gross_funded_usd ?? ledger.funded_usd + ledger.refunds_usd)} before it).</p> : null}
              </details>
            </div>
          </div>
        }>
        {children}
      </Hero>
    );
  }

  const spent = test ? summary.cash_usd : summary.total_usd;
  const atmLeft = wallets.cash.cop_left;
  const broughtLeft = wallets.free.left;
  const broughtCurrency = wallets.free.currency;
  const cashLeft = broughtLeft != null && broughtCurrency === LOC() ? atmLeft + broughtLeft : null;
  const signedMoney = (amount: number, currency: Currency) => (amount < 0 ? "−" : "") + money(amount, currency);

  return (
    <Hero total={spent} data={data}
      extra={<>
        <HeroFigure value={signedMoney(cashLeft ?? atmLeft, LOC())} label={broughtLeft == null ? "known cash left" : "cash left"} />
        {cashLeft == null && broughtLeft != null && <HeroFigure value={signedMoney(broughtLeft, broughtCurrency)} label="cash I brought left" />}
      </>}
      footer={
        <div style={{ ...muted, display: "flex", gap: "4px 12px", flexWrap: "wrap", borderTop: "1px solid var(--hairline)", paddingTop: 8 }}>
          <span>ATM cash · {signedMoney(atmLeft, LOC())}</span>
          <span>Cash I brought · {broughtLeft == null ? "Amount unset" : signedMoney(broughtLeft, broughtCurrency)}</span>
        </div>
      }>
      {children}
    </Hero>
  );
}

// Add pesos, or (initial set) edit a pesos row: pesos, date, the linked withdrawal, and dollars
// while nothing is linked (a linked row always carries what the bank charged).
function CashFundingSheet(props: {
  atm: Atm[]; initial?: Entry; onClose: () => void; onSave: (source: CashSource, cop: number, usd: number, date: string, bankId: string) => void;
  onEdit?: (changes: { cop?: number; usd?: number; date?: string; bank_id?: string | null }) => void; onRemove?: () => void;
}) {
  const init = props.initial;
  const [source, setSource] = useState<CashSource>((init?.source as CashSource) || "exchange");
  const [bankId, setBankId] = useState(init?.bank_id || "");
  const [date, setDate] = useState(init?.date || todayISO());
  const [pesos, setPesos] = useState(init?.amount != null ? String(init.amount) : "");
  const [dollars, setDollars] = useState(init?.usd != null ? String(init.usd) : "");
  const [sure, setSure] = useState(false);
  const cop = Number(pesos);
  const dollarsPaid = Number(dollars);
  // Withdrawals not used by another pesos row, plus this row's own (even if it fell off the list).
  const atm = props.atm.filter((row) => !row.linked || row.transaction_id === init?.bank_id);
  if (init?.bank && !atm.some((row) => row.transaction_id === init.bank!.transaction_id)) {
    atm.unshift({ transaction_id: init.bank.transaction_id, date: init.bank.date, usd: init.bank.usd, name: init.bank.name, category: "Transfer", pending: init.bank.pending, is_transfer: true, linked: 1 });
  }
  const linked = Boolean(bankId);
  const picked = atm.find((row) => row.transaction_id === bankId);
  const valid = date && cop === roundLocal(cop) && cop > 0 && cop <= 100000000 &&
    (linked && init ? true : Number.isFinite(dollarsPaid) && dollarsPaid >= (source === "other" ? 0 : 0.01) && dollarsPaid <= 100000);
  const changes: { cop?: number; usd?: number; date?: string; bank_id?: string | null } = {};
  if (init) {
    if (cop !== init.amount) changes.cop = cop;
    if (date !== init.date) changes.date = date;
    if ((bankId || null) !== (init.bank_id || null)) changes.bank_id = bankId || null;
    else if (!linked && Math.round(dollarsPaid * 100) !== Math.round((init.usd ?? 0) * 100)) changes.usd = dollarsPaid;
  }
  return (
    <BottomSheet title={(init ? "Edit " : "Add ") + localWord()} onClose={props.onClose}>
      <form style={{ display: "grid", gap: 10, paddingBottom: 12 }} onSubmit={(event) => {
        event.preventDefault();
        if (!valid) return;
        if (init && props.onEdit) { if (Object.keys(changes).length) props.onEdit(changes); else props.onClose(); return; }
        props.onSave(source, cop, dollarsPaid, date, source === "atm" ? bankId : "");
      }}>
        {init ? <p style={muted}>{cashSourceLabel(source)}</p> : <label style={{ display: "grid", gap: 4 }}>
          Where did you get the {localWord()}?
          <select style={field} value={source} onChange={(event) => setSource(event.target.value as CashSource)}>
            {CASH_SOURCES.map((key) => <option key={key} value={key}>{cashSourceLabel(key)}</option>)}
          </select>
        </label>}
        {source === "atm" && (atm.length > 0 || init) && <label style={{ display: "grid", gap: 4 }}>{init ? "Bank withdrawal" : "Match a bank withdrawal (optional)"}
          <select style={field} value={bankId} onChange={(event) => {
            const id = event.target.value;
            setBankId(id);
            const row = atm.find((r) => r.transaction_id === id);
            if (row) { setDate(row.date); setDollars(String(row.usd)); }
          }}>
            <option value="">{init ? "Not linked (it links on its own when it syncs)" : "Choose a withdrawal"}</option>
            {atm.map((row) => <option key={row.transaction_id} value={row.transaction_id}>{prettyDate(row.date)} · {row.name || "Withdrawal"} · {usd(row.usd)}{row.pending ? " · pending" : ""}</option>)}
          </select>
        </label>}
        <label style={{ display: "grid", gap: 4 }}>{LocalWord()} received
          <input style={field} type="number" inputMode={isWhole() ? "numeric" : "decimal"} step={isWhole() ? 1 : 0.01} value={pesos} onChange={(event) => setPesos(event.target.value)} />
        </label>
        <label style={{ display: "grid", gap: 4 }}>Dollars paid, including fees
          <input style={field} type="number" inputMode="decimal" step="0.01" value={linked && picked ? String(picked.usd) : dollars} disabled={linked && Boolean(init)}
            onChange={(event) => setDollars(event.target.value)} />
          {linked ? <span style={muted}>From the bank withdrawal{picked?.pending ? " (pending: updates when it posts)" : ""}.</span> : null}
        </label>
        <label style={{ display: "grid", gap: 4 }}>Date
          <input style={field} type="date" value={date} onChange={(event) => setDate(event.target.value)} />
        </label>
        <button type="submit" style={primary} disabled={!valid}>{init ? "Save changes" : "Save " + localWord()}</button>
        {init && props.onRemove ? <button type="button" style={dangerBtn} onClick={sure ? props.onRemove : () => setSure(true)}>{sure ? "Tap again to remove" : "Remove this cash source"}</button> : null}
      </form>
    </BottomSheet>
  );
}

function Shell(props: { test?: boolean; fixed?: boolean; children: React.ReactNode }) {
  // Fixed: the one-screen entry. Fills what is left of the 100dvh trip frame (cf/src/live.tsx)
  // under the app header; nothing inside scrolls the page.
  const fixed: React.CSSProperties = props.fixed
    ? { flex: "1 1 auto", minHeight: 0, width: "100%", overflow: "hidden", gap: 4, padding: "4px 12px 0" }
    : { flex: "1 1 auto", minHeight: 0, width: "100%", overflowY: "auto", padding: "8px 16px 40px" };
  return (
    <section aria-label="Trip" data-trip-layout={props.fixed ? "fixed" : "full"} style={{ ...pageStyle, maxWidth: 560, margin: "0 auto", boxSizing: "border-box", ...fixed, ...(props.test ? { outline: "3px dashed var(--danger)", outlineOffset: -3 } : {}) }}>
      {props.children}
    </section>
  );
}

function SyncBar(props: { waiting: number; online: boolean; signedOut: boolean; onRetry: () => void }) {
  const text = props.waiting
    ? props.waiting + " waiting to sync" + (props.signedOut ? " · sign-in expired, reload when online" : !props.online ? " · offline" : "")
    : props.online ? "All saved" : "Offline · saves will wait here";
  return (
    <div role="status" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "6px 12px", borderRadius: 999, background: props.waiting ? "var(--accent-subtle)" : "var(--surface)", fontSize: 14, fontWeight: 600 }}>
      <span>{props.waiting ? "⏳ " : "✓ "}{text}</span>
      {props.waiting ? <button type="button" style={{ ...linkBtn, minHeight: 32 }} onClick={props.onRetry}>Retry now</button> : null}
    </div>
  );
}

const groupCard: React.CSSProperties = { border: "1px solid var(--hairline)", borderRadius: 16, background: "var(--surface)", padding: "0 14px", display: "flex", flexDirection: "column" };
const cardRow: React.CSSProperties = { display: "flex", alignItems: "center", gap: 10, minHeight: 60 };
const rowIcon: React.CSSProperties = { width: 28, flex: "0 0 28px", textAlign: "center", fontSize: 18, color: "var(--text2)" };
const plainInput: React.CSSProperties = { flex: 1, minWidth: 0, minHeight: 44, border: 0, background: "transparent", color: "var(--text)", font: "500 16px var(--font)", padding: 0, outline: "none" };
function smallChip(on: boolean): React.CSSProperties {
  return { ...chip(on), minHeight: 34, padding: "0 12px", fontSize: 13 };
}
// "Dec 7" for the date chip (no year).
function shortDate(d: string): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  return (months[Number(d.slice(5, 7)) - 1] || "") + " " + Number(d.slice(8, 10));
}

// Top of the add-spend screen: category icon (opens the shared picker) and the amount, large,
// with the local currency / USD chip.
function SpendHeader(props: {
  category: string; onCategory: () => void; cur: Currency; canSwitchCurrency: boolean; onSwitchCurrency: () => void;
  expr: string; amount: number; usdPreview: number | null; rate: number | null;
  showCategory?: boolean; amountRef?: React.Ref<HTMLDivElement>;
}) {
  const showCat = props.showCategory !== false;
  const big = props.cur !== "USD" && isWhole(props.cur) ? Math.round(props.amount).toLocaleString("en-US") : props.amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const math = hasMath(props.expr);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "6px 0 2px" }}>
      {!showCat ? null : <button type="button" onClick={props.onCategory} aria-label={props.category ? "Category: " + props.category + ". Change" : "Choose a category"}
        style={{ width: 56, height: 56, flex: "0 0 56px", borderRadius: 999, border: props.category ? "2px solid var(--accent)" : "2px dashed var(--border)", background: "var(--surface)", padding: 0, cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
        {props.category ? <CategoryIcon name={props.category} size={50} /> : <span style={{ fontSize: 13, fontWeight: 700, color: "var(--text2)", lineHeight: "15px" }}>Pick<br />cat.</span>}
      </button>}
      <div ref={props.amountRef} tabIndex={props.amountRef ? -1 : undefined} style={{ flex: 1, minWidth: 0, textAlign: "right", outline: "none" }} aria-live="polite" aria-label={props.amountRef ? "Amount" : undefined}>
        {props.category && showCat ? <div style={{ ...muted, fontSize: 12 }}>{props.category}</div> : null}
        {math ? <div style={{ ...muted, fontVariantNumeric: "tabular-nums" }}>{calcDisplay(props.expr)} =</div> : null}
        <div style={{ fontSize: 40, fontWeight: 700, fontVariantNumeric: "tabular-nums", lineHeight: 1.1, overflowWrap: "anywhere" }}>{big}</div>
        <div style={{ ...muted, fontSize: 13 }}>
          {props.cur === "USD" ? "dollars" : props.usdPreview != null && props.amount > 0 ? "≈ " + usd(props.usdPreview) + " at " + fmtRate(props.rate || 0) + " per $" : ""}
        </div>
      </div>
      <button type="button" onClick={props.onSwitchCurrency} aria-label={props.canSwitchCurrency ? "Currency " + props.cur + ". Switch" : "Currency " + props.cur}
        style={{ ...chip(false), minHeight: 40, padding: "0 12px", background: "var(--accent-subtle)", borderColor: "var(--accent-subtle)", fontWeight: 700 }}>
        {props.cur}{props.canSwitchCurrency ? " ⇄" : ""}
      </button>
    </div>
  );
}

// The add screen's subcategories as icons to tap (the trip's own order). Shows as many whole
// rows as fit (never a cut-off row) and scrolls sideways for the rest; "More" opens the full
// picker (search, new subcategory).
const GRID_ROW = 68;
function CategoryGrid(props: { cats: string[]; current: string; onPick: (c: string) => void; onMore: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState({ rows: 1, cols: 4 });
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const fit = () => setSpace({ rows: Math.max(1, Math.min(3, Math.floor((el.clientHeight + 4) / GRID_ROW))), cols: Math.max(3, Math.floor((el.clientWidth + 4) / 80)) });
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    fit();
    return () => ro.disconnect();
  }, []);
  const n = props.cats.length + 1;
  // Everything fits: plain rows. Otherwise the rows that fit, scrolling sideways (the cut-off
  // column at the edge shows there is more).
  const fits = space.rows * space.cols >= n;
  const layout: React.CSSProperties = fits
    ? { gridTemplateColumns: `repeat(${space.cols}, minmax(0, 1fr))`, gridAutoRows: GRID_ROW - 4 + "px" }
    : { gridTemplateRows: `repeat(${space.rows}, ${GRID_ROW - 4}px)`, gridAutoFlow: "column", gridAutoColumns: `calc((100% - ${4 * space.cols}px) / ${space.cols - 0.5})` };
  const tile = (on: boolean): React.CSSProperties => ({
    display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 3, minWidth: 0, height: GRID_ROW - 4, padding: "4px 2px",
    border: 0, borderRadius: 14, cursor: "pointer", font: "inherit", color: "var(--text)",
    background: on ? "var(--accent-subtle)" : "transparent", boxShadow: on ? "inset 0 0 0 2px var(--accent)" : "none",
  });
  const label: React.CSSProperties = { fontSize: 12, fontWeight: 600, lineHeight: "14px", textAlign: "center", maxWidth: "100%", overflow: "hidden",
    display: "-webkit-box", WebkitLineClamp: 1, WebkitBoxOrient: "vertical", overflowWrap: "anywhere" };
  return (
    <div ref={box} style={{ flex: "1 1 auto", minHeight: GRID_ROW - 4, display: "flex", flexDirection: "column", justifyContent: "center", overflow: "hidden" }}>
    <div role="radiogroup" aria-label="Subcategory"
      style={{ overflowX: "auto", overflowY: "hidden", scrollbarWidth: "none", display: "grid", gap: 4, ...layout }}>
      {props.cats.map((c) => (
        <button key={c} type="button" role="radio" aria-checked={props.current === c} onClick={() => props.onPick(c)} style={tile(props.current === c)}>
          <CategoryIcon name={c} size={36} />
          <span style={label}>{c}</span>
        </button>
      ))}
      <button type="button" onClick={props.onMore} style={tile(false)} aria-label="Search subcategories or add a new one">
        <span aria-hidden="true" style={{ width: 36, height: 36, borderRadius: 12, border: "2px dashed var(--border)", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 22, color: "var(--text2)" }}>+</span>
        <span style={label}>More</span>
      </button>
    </div>
    </div>
  );
}

function tripEntryTitle(e: Entry): string {
  return e.kind === "topup" ? "ATM cash in" : (e.name || e.note || e.category || "Transaction");
}

function tripEntryLabel(e: Entry, pooled?: boolean): string {
  if (e.kind === "funding") return e.bank ? LocalWord() + " received · " + (e.bank.pending ? "withdrawal pending" : "linked") : LocalWord() + " received";
  if (e.kind === "card") return e.pending ? "Card · pending" : "Card";
  if (e.kind === "topup") return "ATM cash";
  if (e.wallet === "card") return [e.category, "Card · waiting for bank"].filter(Boolean).join(" · ");
  const wallet = e.wallet === "free" ? "Cash I brought" : "ATM cash";
  return pooled ? e.category : [e.category, wallet].filter(Boolean).join(" · ");
}

function tripEntryAmount(e: Entry): string {
  const amount = e.amount ?? 0;
  return (e.kind === "funding" || amount < 0 ? "+" : "") + money(amount, e.currency);
}

function RecentRow(props: { e: Entry; waiting: boolean; hideDate?: boolean; pooled?: boolean; dismissed: boolean; onOpen: () => void; onDelete?: () => void; onDismiss: () => void }) {
  const { e, waiting } = props;
  const [sure, setSure] = useState(false);
  const dupes = !props.dismissed && e.duplicates && e.duplicates.length ? e.duplicates : [];
  const title = tripEntryTitle(e);
  const funding = e.kind === "funding";
  return (
    <div style={{ borderBottom: "1px solid var(--hairline)" }}>
      <div style={{ display: "flex", alignItems: "center" }}>
        <button type="button" aria-haspopup="dialog" aria-label={"Details for " + title} onClick={props.onOpen}
          style={{ ...listRow, display: "flex", flex: "1 1 0", minWidth: 0, minHeight: 58, border: 0,
            background: "transparent", color: "inherit", font: "inherit", textAlign: "left", cursor: "pointer" }}>
          <CategoryIcon name={funding || e.kind === "topup" ? "Transfer" : e.category || "Other"} />
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={rowTitle}>{title}</span>
            <span style={rowMeta}>
              {tripEntryLabel(e, props.pooled)}
              {e.date && !props.hideDate ? " · " + prettyDate(e.date) : ""}{e.days && e.days > 1 ? " · " + e.days + " days" : ""}{waiting ? " · waiting to sync" : ""}
            </span>
          </span>
          <span style={{ textAlign: "right" }}>
            <span style={{ ...amountStyle, display: "block", color: funding || e.kind === "topup" ? "var(--success)" : "var(--text)" }}>
              {tripEntryAmount(e)}
            </span>
            {(funding || (!props.pooled && e.currency !== "USD")) && e.usd != null ? <span style={rowMeta}>{usd(e.usd)}</span> : null}
          </span>
        </button>
        {!props.onDelete ? null : sure ? (
          <button type="button" style={{ ...linkBtn, color: "var(--danger)" }} onClick={props.onDelete} aria-label="Yes, delete this entry">Sure?</button>
        ) : (
          <button type="button" style={linkBtn} onClick={() => { setSure(true); window.setTimeout(() => setSure(false), 4000); }} aria-label="Delete this entry">Delete</button>
        )}
      </div>
      {dupes.length ? (
        <div style={{ ...card, margin: "0 0 8px", padding: 10, border: "1px solid var(--dv1)" }}>
          <p style={{ ...muted, color: "var(--text)" }}>⚠ Maybe also on a card: {dupes.slice(0, 2).map((d) => usd(d.usd) + " " + (d.name || "") + " (" + prettyDate(d.date) + ")").join("; ")}</p>
          <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
            {props.onDelete ? <button type="button" style={dangerBtn} onClick={props.onDelete}>Delete this cash entry</button> : null}
            <button type="button" style={btn} onClick={props.onDismiss}>Not the same</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// The page's own calculator keypad. Long-press backspace clears.
function Keypad(props: { onPress: (k: string) => void; currency: Currency; fill?: boolean }) {
  const bottom = [".", "0", "back", "+"];
  if (props.currency !== "USD" && isWhole(props.currency)) bottom.splice(2, 0, "000");
  const rows = [["1", "2", "3", "÷"], ["4", "5", "6", "×"], ["7", "8", "9", "−"], bottom];
  const label: Record<string, string> = {
    "000": "Append three zeros", back: "Backspace", "÷": "Divide", "×": "Multiply", "−": "Minus", "+": "Plus",
  };
  return (
    <div style={{ display: "grid", gap: 6, ...(props.fill ? { gridTemplateRows: "repeat(4, minmax(44px, 1fr))", height: "clamp(196px, 34dvh, 280px)" } : {}) }}>
      {rows.map((row) => (
        <div key={row[0]} style={{ display: "grid", gridTemplateColumns: `repeat(${row.length}, minmax(0, 1fr))`, gap: 6 }}>
          {row.map((k) => {
            const key = k === "−" ? "-" : k;
            const op = ["÷", "×", "−", "+"].includes(k);
            return (
              <button key={k} type="button" aria-label={label[k] || k}
                style={{ ...btn, paddingInline: 0, border: 0, borderRadius: 14, minHeight: props.fill ? 44 : 52, fontSize: op ? 24 : k === "000" ? 18 : 22, fontWeight: 600, ...(op ? { background: "var(--accent-subtle)", color: "var(--accent)" } : { background: "var(--surface)" }) }}
                onClick={() => props.onPress(key)}
                onContextMenu={(e) => { if (k === "back") { e.preventDefault(); props.onPress("clear"); } }}>
                {k === "back" ? "⌫" : k}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function TopUp(props: { data: TripData | null; test: boolean; onSave: (job: Job) => void; enqueue: (job: Job) => void }) {
  const [copIn, setCopIn] = useState("");
  const [usdOut, setUsdOut] = useState("");
  const [link, setLink] = useState<Atm | null>(null);
  const [err, setErr] = useState("");
  const atm = props.data?.atm || [];
  const c = roundLocal(Number(copIn.replace(isWhole() ? /[^\d]/g : /[^\d.]/g, ""))), u = Number(usdOut.replace(/[^\d.]/g, ""));
  const save = () => {
    if (!(c > 0) || !(u > 0)) return setErr("Type the " + localWord() + " you got and the dollars the bank took.");
    const id = newId();
    const date = link ? link.date : todayISO();
    if (link && !link.is_transfer && !props.test) props.enqueue({ key: "link-" + id, path: "/api/books/trip/link-atm", body: { transaction_id: link.transaction_id }, at: now(), label: "Mark ATM withdrawal as Transfer" });
    const entry: Entry = { id, kind: "topup", wallet: "cash", date, usd: -u, amount: -c, currency: LOC(), rate: c / u, category: "", trip: "", note: link ? link.name : "", test: props.test ? 1 : 0 };
    props.onSave({ key: id, path: "/api/books/trip/topup", body: { id, cop: c, usd: u, date, note: link ? "ATM: " + link.name : "", trip: props.data?.trip?.category, test: props.test }, at: now(), label: cop(c) + " ATM cash", entry });
    setCopIn(""); setUsdOut(""); setLink(null); setErr("");
  };
  const unlink = (a: Atm) => props.enqueue({ key: "unlink-" + newId(), path: "/api/books/trip/unlink-atm", body: { transaction_id: a.transaction_id }, at: now(), label: "Undo ATM Transfer" });
  return (
    <Section title="ATM cash in" hint={props.test ? "Test mode: the " + localWord() + " go into the test wallet, and your bank's ATM row is not changed." : "The " + localWord() + " go into ATM cash. The bank's ATM charge should be a Transfer, not spending: pick it below and it is marked for you. Undo puts its category back."}>
      {atm.length ? (
        <div>
          {atm.map((a) => (
            <div key={a.transaction_id} style={listRow}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <span style={rowTitle}>{a.name || "ATM"}</span>
                <span style={rowMeta}>{prettyDate(a.date)} · {a.is_transfer ? "Transfer ✓" : a.category ? "filed as " + a.category : "not filed"}{a.linked ? " (marked here, was " + (a.before || "not filed") + ")" : ""}{a.pending ? " · pending" : ""}</span>
              </div>
              <span style={amountStyle}>{usd(a.usd)}</span>
              {a.linked && !props.test ? <button type="button" style={linkBtn} onClick={() => unlink(a)}>Undo</button> : null}
              <button type="button" style={chip(link?.transaction_id === a.transaction_id)} onClick={() => { setLink(a); setUsdOut(String(a.usd)); }}>Use</button>
            </div>
          ))}
        </div>
      ) : <p style={muted}>No ATM withdrawal from your bank yet. You can still type it in; mark the bank row later from here.</p>}
      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={statLabel}>{LocalWord()} received</span>
        <input style={field} inputMode="numeric" value={copIn} placeholder="e.g. 600000" onChange={(e) => setCopIn(e.target.value)} />
      </label>
      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={statLabel}>Dollars out of the bank (with fees)</span>
        <input style={field} inputMode="decimal" value={usdOut} placeholder="e.g. 152.40" onChange={(e) => setUsdOut(e.target.value)} />
      </label>
      {c > 0 && u > 0 ? <p style={muted}>Rate {fmtRate(c / u)} {localWord()} per $</p> : null}
      <Banner text={err} />
      <button type="button" style={{ ...primary, minHeight: 52 }} onClick={save}>Save ATM cash</button>
    </Section>
  );
}

function CountCash(props: { data: TripData | null; test: boolean; trip: Trip | null; onSave: (job: Job) => void }) {
  const [counted, setCounted] = useState("");
  const w = props.data?.wallets;
  if (!w || !props.trip) return <Section title="Count cash"><p style={muted}>Add a trip and some ATM cash first.</p></Section>;
  const n = counted.trim() === "" ? null : roundLocal(Number(counted.replace(isWhole() ? /[^\d]/g : /[^\d.]/g, "")));
  const diff = n == null ? 0 : roundLocal(w.cash.cop_left - n);
  const save = () => {
    if (n == null) return;
    const id = newId();
    props.onSave({ key: id, path: "/api/books/trip/reconcile", body: { id, trip: props.trip!.category, counted: n, date: todayISO(), test: props.test }, at: now(), label: diff === 0 ? "Cash matches" : "Cash count saved (" + (diff > 0 ? "−" : "+") + cop(diff) + ")" });
    setCounted("");
  };
  return (
    <Section title="Count ATM cash" hint={"Count only the " + localWord() + " from ATM withdrawals. A difference is saved as a cash count adjustment."}>
      <p style={muted}>The app expects {cop(w.cash.cop_left)}.</p>
      <input style={{ ...field, fontSize: 18, minHeight: 52 }} inputMode={isWhole() ? "numeric" : "decimal"} value={counted} placeholder={LocalWord() + " I have now"} aria-label={LocalWord() + " I have now"} onChange={(e) => setCounted(e.target.value)} />
      {n != null ? <p style={muted}>{diff === 0 ? "Matches." : diff > 0 ? cop(diff) + " not typed in: saved as spending." : cop(-diff) + " more than expected: saved as a refund."}</p> : null}
      <button type="button" style={{ ...primary, minHeight: 52 }} disabled={n == null} onClick={save}>Save count</button>
    </Section>
  );
}

function Dashboard(props: { data: TripData | null; test: boolean; onFreeCash: (amount: number, exchangeRate: number | null) => void }) {
  const [freeIn, setFreeIn] = useState("");
  const [exchangedUsd, setExchangedUsd] = useState("");
  const startingPesos = (isWhole() ? /^\d+$/ : /^\d+(\.\d{1,2})?$/).test(freeIn.trim().replace(/[ ,]/g, "")) ? Number(freeIn.replace(/[ ,]/g, "")) : 0;
  const exchangeRate = exchangedUsd.trim() ? startingPesos / Number(exchangedUsd) : null;
  const validExchange = startingPesos > 0 && startingPesos <= 100000000 &&
    (exchangeRate == null || (Number.isFinite(exchangeRate) && exchangeRate >= 0.0001 && exchangeRate <= 100000));
  const s = props.data?.summary, w = props.data?.wallets, d = props.data?.dashboard, m = props.data?.market;
  if (!s || !w) return null;
  const max = Math.max(1, ...(d?.days || []).map((x) => x.total));
  return (
    <Section title={props.test ? "Test trip so far" : "Trip so far"}>
      <details>
        <summary style={{ padding: "10px 0", cursor: "pointer" }}>Set starting cash I brought</summary>
        <form style={{ display: "grid", gap: 8 }} onSubmit={(event) => {
          event.preventDefault();
          if (!validExchange) return;
          props.onFreeCash(startingPesos, exchangeRate);
          setFreeIn("");
          setExchangedUsd("");
        }}>
          <label style={{ display: "grid", gap: 4 }}>
            {LocalWord()} received
            <input style={field} inputMode={isWhole() ? "numeric" : "decimal"} value={freeIn} onChange={(e) => setFreeIn(e.target.value)} />
          </label>
          <label style={{ display: "grid", gap: 4 }}>
            Dollars exchanged (optional)
            <input style={field} inputMode="decimal" value={exchangedUsd} onChange={(e) => setExchangedUsd(e.target.value)} />
          </label>
          <button type="submit" style={btn} disabled={!validExchange}>Set starting {localWord()}</button>
        </form>
      </details>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
        <div style={card}>
          <div style={statLabel}>ATM cash left</div>
          <div style={{ fontSize: 20, fontWeight: 700 }}>{cop(w.cash.cop_left)}</div>
          <div style={muted}>{w.cash.rate ? "≈ " + usd(w.cash.usd_left) + " · " + Math.round(w.cash.rate).toLocaleString("en-US") + "/$" : "No ATM cash yet"}</div>
        </div>
        <div style={card}>
          <div style={statLabel}>Cash I brought</div>
          <div style={{ fontSize: 20, fontWeight: 700 }}>{w.free.left == null ? "—" : money(w.free.left, w.free.currency)}</div>
          <div style={muted}>{w.free.start == null ? "Set how much you have" : "of " + money(w.free.start, w.free.currency)}</div>
        </div>
      </div>
      <div style={card}>
        <div style={{ display: "flex", justifyContent: "space-between" }}><span style={statLabel}>Spent on {s.trip}</span><span style={amountStyle}>{usd(s.total_usd)}</span></div>
        <p style={muted}>Cash {usd(s.cash_usd)} · Cards {usd(s.cards_usd)} ({s.cards_count}){d ? " · " + usd(d.per_day_usd) + " a day over " + d.days_so_far + " of " + d.days_in_trip + " days" : ""}</p>
        {d && d.days.length ? (
          <div style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 90, marginTop: 10 }} aria-label="Spending per day">
            {d.days.map((x) => (
              <div key={x.date} title={prettyDate(x.date) + ": " + usd(x.total)} style={{ flex: 1, minWidth: 3, display: "flex", flexDirection: "column", justifyContent: "flex-end", height: "100%", opacity: x.in_trip ? 1 : 0.5 }}>
                <div style={{ height: (x.cards / max) * 100 + "%", background: "var(--dv1)", borderRadius: "3px 3px 0 0" }} />
                <div style={{ height: (x.cash / max) * 100 + "%", background: "var(--accent)" }} />
              </div>
            ))}
          </div>
        ) : null}
        {d && d.days.length ? <p style={{ ...muted, fontSize: 12 }}><span style={{ color: "var(--accent)" }}>■</span> cash <span style={{ color: "var(--dv1)" }}>■</span> cards · {prettyDate(d.days[0].date)} to {prettyDate(d.days[d.days.length - 1].date)}</p> : null}
        {s.by_category.map((r) => (
          <div key={r.category} style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 36 }}>
            <CategoryIcon name={r.category} size={24} />
            <span style={{ flex: 1 }}>{r.category}</span>
            <span style={muted}>{r.cop ? cop(r.cop) : ""}</span>
            <span style={amountStyle}>{usd(r.usd)}</span>
          </div>
        ))}
      </div>
      <p style={muted}>
        {m ? "Today's rate " + fmtRate(m.rate) + " " + localWord() + " per $ (" + prettyDate(m.day) + ")" : "Today's rate not loaded yet"}
        {d && d.atm_vs_market_pct != null ? " · your ATM rate is " + Math.abs(d.atm_vs_market_pct) + "% " + (d.atm_vs_market_pct >= 0 ? "worse" : "better") : ""}
      </p>
    </Section>
  );
}

type ImportRow = { line: number; date: string | null; name: string; amount: number; currency: string; category: string; days: number; status: "new" | "skip"; reason?: string; usd?: number };

function ImportCsv(props: { trip: Trip; test: boolean; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [csv, setCsv] = useState("");
  const [wallet, setWallet] = useState<Wallet>("cash");
  const [cards, setCards] = useState(false);
  const [rows, setRows] = useState<ImportRow[] | null>(null);
  const [counts, setCounts] = useState<{ new: number; skipped: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const body = () => ({ csv, trip: props.trip.category, wallet, include_cards: cards, test: props.test });
  const preview = async (text?: string) => {
    setBusy(true); setMsg("");
    try {
      const r = await api("/api/books/trip/import/preview", { ...body(), csv: text ?? csv });
      setRows(r.rows); setCounts(r.counts);
    } catch (e: any) { setMsg(ERRORS[e?.message] || "Could not read the file (" + (e && e.message) + ")."); }
    setBusy(false);
  };
  const commit = async () => {
    setBusy(true); setMsg("");
    try {
      const r = await api("/api/books/trip/import", body());
      setMsg("Imported " + r.imported + (props.test ? " test" : "") + " entries.");
      setRows(null); setCounts(null); setCsv("");
      props.onDone();
    } catch (e: any) { setMsg(ERRORS[e?.message] || "Import failed (" + (e && e.message) + ")."); }
    setBusy(false);
  };
  if (!open) return <button type="button" style={{ ...btn, alignSelf: "flex-start" }} onClick={() => setOpen(true)}>Import from TravelSpend (CSV)</button>;
  return (
    <Section title="Import from TravelSpend" hint="In TravelSpend: Statistics → Export → CSV. Card payments are skipped (your bank already has them). Importing the same file twice adds nothing new.">
      <input type="file" accept=".csv,text/csv" aria-label="TravelSpend CSV file" onChange={async (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        const text = await f.text();
        setCsv(text);
        preview(text);
      }} />
      <div style={chipRow}>
        <button type="button" style={chip(wallet === "cash")} onClick={() => setWallet("cash")}>Into ATM cash</button>
        <button type="button" style={chip(wallet === "free")} onClick={() => setWallet("free")}>Into Cash I brought</button>
        <button type="button" style={chip(cards)} onClick={() => setCards(!cards)}>Include card rows</button>
      </div>
      {csv ? <button type="button" style={btn} disabled={busy} onClick={() => preview()}>Check again</button> : null}
      {counts ? <p style={muted}>{counts.new} new · {counts.skipped} skipped</p> : null}
      {rows ? (
        <div style={{ maxHeight: 260, overflowY: "auto" }}>
          {rows.slice(0, 60).map((r) => (
            <div key={r.line} style={{ ...listRow, minHeight: 40, opacity: r.status === "new" ? 1 : 0.55 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <span style={rowTitle}>{r.name}</span>
                <span style={rowMeta}>{r.date ? prettyDate(r.date) : "?"} · {r.category}{r.days > 1 ? " · " + r.days + " days" : ""}{r.status === "skip" ? " · skipped: " + r.reason : ""}</span>
              </div>
              <span style={amountStyle}>{money(r.amount, r.currency)}</span>
            </div>
          ))}
        </div>
      ) : null}
      <Banner text={msg} tone={msg.startsWith("Imported") ? "quiet" : "danger"} />
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" style={primary} disabled={busy || !counts || !counts.new} onClick={commit}>Import {counts ? counts.new : ""}{props.test ? " as test" : ""}</button>
        <button type="button" style={btn} onClick={() => { setOpen(false); setRows(null); setCounts(null); setCsv(""); setMsg(""); }}>Close</button>
      </div>
    </Section>
  );
}

// In the subcategory picker: type a new one and use it straight away.
function NewSubcat(props: { onAdd: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const clean = name.replace(/\s+/g, " ").trim().slice(0, 40);
  if (!open) return <button type="button" style={{ ...linkBtn, margin: "6px 0" }} onClick={() => setOpen(true)}>+ New subcategory</button>;
  return (
    <div style={{ display: "flex", gap: 6, alignItems: "center", padding: "6px 0" }}>
      <input autoFocus aria-label="New subcategory" placeholder="New subcategory" value={name} maxLength={40} enterKeyHint="done" style={{ ...field, flex: 1 }}
        onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && clean) { e.preventDefault(); props.onAdd(clean); } }} />
      <button type="button" style={primary} disabled={!clean} onClick={() => props.onAdd(clean)}>Use</button>
    </div>
  );
}
