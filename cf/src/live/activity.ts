// Shared data for Snapshot, Trends and Income: every stored transaction in a compact
// form, loaded once per page from /api/books/activity. Amounts are turned into the
// old dashboard's sign here (negative = money out) so its arithmetic ports directly.
import { useEffect, useMemo, useState } from "react";
import { useHidden } from "./hidden";
import { api, explain, onWrite } from "./api";
import { Account, Cat } from "./ui";
import { START_DATE } from "./config";

export type Item = {
  id: string;
  d: string;          // the date it counts on: the bank's posted date, or the 1st of its "Count in month"
  posted: string;     // the bank's posted date
  countsIn: string;   // "Count in month" (YYYY-MM) or "" when it counts in the bank's month
  amt: number;        // old-dashboard sign: negative = money out, positive = money in
  mer: string;        // merchant (or bank text)
  merKey: string;     // merchant, normalized for grouping
  cat: string;
  incomeSource?: string;
  acct: string;       // account_id
  pending: boolean;
  seen: string;       // when budget-bot first stored it (ISO), "" if unknown
  note: string;
  kind: Kind;         // decided by the server's money rules (MONEY_RULES.md)
  internal: boolean;  // kind === "transfer"
  income: boolean;    // kind === "income"
  receipt_match?: ReceiptMatch | null;
  receipt_matches?: ReceiptMatch[];
};

export type ReceiptMatch = {
  id?: number;
  receipt_id: number;
  transaction_id?: string;
  score?: number | null;
  status: string;
  merchant?: string | null;
  counterparty?: string | null;
  memo?: string | null;
  receipt_amount?: number | null;
  txn_date?: string | null;
  direction?: string | null;
  subject?: string | null;
};

// The server classifies every row (books_api.js moneyKindSql). Pages never re-derive it.
export type Kind = "spend" | "refund" | "income" | "unfiled" | "transfer";
const KINDS: Kind[] = ["spend", "refund", "income", "unfiled", "transfer"];

export type Activity = { items: Item[]; categories: Cat[]; accounts: Account[]; today: string; receipt_matches?: Record<string, ReceiptMatch[]> };

export function merchantKey(name: string): string {
  return name.toUpperCase().replace(/[#*].*$/, "").replace(/\d{3,}/g, "").replace(/\s+/g, " ").trim();
}

function parseActivity(d: any): Activity {
  const receipt_matches: Record<string, ReceiptMatch[]> = d.receipt_matches || {};
  const items: Item[] = (d.rows || []).map((r: any[]) => {
    const kind: Kind = KINDS.includes(r[9]) ? r[9] : "spend";
    const id = String(r[0]);
    const matches = receipt_matches[id] || [];
    return {
      id, d: String(r[1]), amt: -Number(r[2] || 0), mer: String(r[3] || "Unknown"), merKey: merchantKey(String(r[3] || "")),
      cat: String(r[4] || ""), acct: String(r[5] || ""), pending: !!r[6], seen: String(r[7] || ""), note: String(r[8] || ""),
      kind, internal: kind === "transfer", income: kind === "income",
      posted: String(r[10] || r[1]), countsIn: String(r[11] || ""), incomeSource: String(r[12] || ""),
      receipt_matches: matches,
      receipt_match: matches.find((m) => m.status === "accepted") || matches.find((m) => m.status === "suggested") || matches[0] || null,
    };
  });
  return { items, categories: d.categories || [], accounts: d.accounts || [], today: d.today || "", receipt_matches };
}

// Snapshot, Trends and Income all read this list. Load it once per visit and reuse it,
// so opening Trends after Snapshot does not download every transaction again.
let activityCache: Activity | null = null;
let activityFlight: Promise<Activity> | null = null;

export function invalidateActivity() {
  activityCache = null;
  activityFlight = null;
}

// Any save anywhere (category, rule, archive, receipt, bank, budget...) drops the cached list.
onWrite(invalidateActivity);

function loadActivity(): Promise<Activity> {
  if (activityCache) return Promise.resolve(activityCache);
  if (!activityFlight) {
    const flight: Promise<Activity> = api("/api/books/activity").then((d) => {
      const parsed = parseActivity(d);
      if (activityFlight === flight) activityCache = parsed;
      return parsed;
    }).finally(() => {
      if (activityFlight === flight) activityFlight = null;
    });
    activityFlight = flight;
  }
  return activityFlight;
}

export function useActivity(): { data: Activity | null; err: string; loading: boolean; refresh: () => void } {
  const [data, setData] = useState<Activity | null>(activityCache);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(!activityCache);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let cancelled = false;
    if (activityCache) {
      setData(activityCache);
      setLoading(false);
      return;
    }
    loadActivity().then((parsed) => { if (!cancelled) setData(parsed); })
      .catch((e) => { if (!cancelled) setErr(explain(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [version]);
  const refresh = () => {
    invalidateActivity();
    setErr("");
    setVersion((n) => n + 1);
  };
  // "Hide for now" (hidden.ts): the charges hidden on this phone leave every page built on
  // this data. Only whole rows are dropped; each row's kind still comes from the server.
  const hidden = useHidden();
  const shown = useMemo(() => {
    if (!data || !hidden.length) return data;
    const drop = new Set(hidden.map((x) => x.id));
    return { ...data, items: data.items.filter((it) => !drop.has(it.id)) };
  }, [data, hidden]);
  return { data: shown, err, loading, refresh };
}

// Same grouping as /api/books/stats, so the Trends chart toggles do not ask the server again.
// Amounts here use the old-dashboard sign (negative = money out).
function sqlRound2(n: number): number {
  const sign = n < 0 ? -1 : 1;
  return sign * Math.round((Math.abs(n) + 1e-8) * 100) / 100;
}

export function chartFromActivity(items: Item[], opts: {
  month: string;
  type: "expenses" | "income";
  account: string;
  chart: "categories" | "accounts" | "months";
  from?: string;
}): { rows: { name: string; value: number; count: number }[]; months: string[] } {
  const months = [...new Set(items.map((it) => it.d.slice(0, 7)).filter((m) => /^\d{4}-\d{2}$/.test(m)))].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  let list = items;
  if (opts.month && opts.month !== "all") {
    const end = opts.month + "-" + String(daysInMonth(opts.month)).padStart(2, "0");
    list = list.filter((it) => it.d >= opts.month + "-01" && it.d <= end);
  }
  const from = opts.from;
  if (from) list = list.filter((it) => it.d >= from);
  if (opts.account && opts.account !== "all") list = list.filter((it) => it.acct === opts.account);
  list = list.filter((it) => (opts.type === "income" ? it.kind === "income" : (it.kind === "spend" || it.kind === "refund")));
  const groups = new Map<string, { value: number; count: number }>();
  for (const it of list) {
    const name = opts.chart === "months" ? it.d.slice(0, 7)
      : opts.chart === "accounts" ? (it.acct || "")
      : ((it.cat || "").trim() || "Uncategorized");
    const g = groups.get(name) || { value: 0, count: 0 };
    g.value += opts.type === "income" ? it.amt : -it.amt;
    g.count += 1;
    groups.set(name, g);
  }
  const rows = [...groups.entries()].map(([name, g]) => ({ name, value: sqlRound2(g.value), count: g.count }));
  rows.sort((a, b) => opts.chart === "months" ? (a.name < b.name ? 1 : a.name > b.name ? -1 : 0) : (b.value - a.value) || a.name.localeCompare(b.name));
  return { rows, months };
}

// ---- small arithmetic helpers (code does all the math; nothing is estimated) ----
export const round2 = (n: number) => Math.round(n * 100) / 100;
export function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}
export function pstdev(xs: number[]): number {
  const m = mean(xs) || 0;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / Math.max(1, xs.length));
}
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
}
export function daysInMonth(ym: string): number {
  return new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
}
export function prevMonth(ym: string): string {
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
  return m === 1 ? (y - 1) + "-12" : y + "-" + String(m - 1).padStart(2, "0");
}
export function priorMonths(ym: string, n: number, earliest: string): string[] {
  const out: string[] = [];
  let m = prevMonth(ym);
  while (out.length < n && m >= earliest) { out.unshift(m); m = prevMonth(m); }
  return out;
}
export function easternDay(iso: string): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
  } catch (e) {
    return iso.slice(0, 10);
  }
}

// Spending sums live in monthly.ts (trips are left out of each month; see there).
export { isSpend, isMonthlySpend, isTripCategory, spendThrough, catSpendThrough, tripTotals, trips } from "./monthly";

// On or after the budget's start date. A charge the owner moved with "Count in month" counts
// on the 1st of that month, which is before the start date in the first month (2026-08-01 <
// 2026-08-04); compare its month instead, as the Budget page does.
export function afterStart(it: Item): boolean {
  return it.countsIn ? it.countsIn >= START_DATE.slice(0, 7) : it.d >= START_DATE;
}
