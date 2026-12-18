// Monthly spending math shared by Snapshot and Stats (no imports, so tests can load it directly).
//
// Trips (owner's decision 2026-12-01): a trip category (Settings -> Trips) is not part of
// any month's spending, the "usual" comparison or the net. Trips are shown on their own,
// each with its total to date. Categorizing is unchanged: a trip charge keeps its category
// and its money-rules kind; only these monthly sums leave it out.

export type MoneyKind = "spend" | "refund" | "income" | "unfiled" | "transfer";
export type MonthlyItem = { d: string; amt: number; kind: MoneyKind; cat: string };
export type Trip = { category: string; from: string; to: string; currency?: string };

let tripList: Trip[] = [];
let tripNames = new Set<string>();
const norm = (s: string) => String(s || "").trim().toLowerCase();

export function setTrips(trips: Trip[] | null | undefined) {
  tripList = Array.isArray(trips) ? trips.filter((t) => t && typeof t.category === "string" && t.category.trim()) : [];
  tripNames = new Set(tripList.map((t) => norm(t.category)));
}
export function trips(): Trip[] { return tripList; }
export function isTripCategory(cat: string): boolean { return !!cat && tripNames.has(norm(cat)); }

export const round2 = (n: number) => Math.round(n * 100) / 100;

// Spending (MONEY_RULES.md): charges minus refunds. Transfers, income and unfiled money in are
// never spending. The kind comes from the server.
export function isSpend(it: MonthlyItem): boolean {
  return it.kind === "spend" || it.kind === "refund";
}
// A month's spending: spending that is not a trip.
export function isMonthlySpend(it: MonthlyItem): boolean {
  return isSpend(it) && !isTripCategory(it.cat);
}
export function spendThrough(items: MonthlyItem[], ym: string, through: number): number {
  let s = 0;
  for (const it of items) {
    if (it.d.slice(0, 7) !== ym || Number(it.d.slice(8, 10)) > through || !isMonthlySpend(it)) continue;
    s += -it.amt;
  }
  return round2(s);
}
export function catSpendThrough(items: MonthlyItem[], ym: string, through: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const it of items) {
    if (it.d.slice(0, 7) !== ym || Number(it.d.slice(8, 10)) > through || !isMonthlySpend(it)) continue;
    const k = it.cat || "Uncategorized";
    out.set(k, round2((out.get(k) || 0) - it.amt));
  }
  return out;
}
// Each trip's spending to date, all months (charges minus refunds), with its dates and count.
export function tripTotals(items: MonthlyItem[]): { category: string; from: string; to: string; total: number; count: number }[] {
  return tripList.map((t) => {
    let total = 0, count = 0;
    for (const it of items) if (isSpend(it) && norm(it.cat) === norm(t.category)) { total -= it.amt; count += 1; }
    return { category: t.category, from: t.from, to: t.to, total: round2(total), count };
  });
}
