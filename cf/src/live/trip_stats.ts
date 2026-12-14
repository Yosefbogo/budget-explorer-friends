// Trip Mode's daily chart, filters and Stats tab (cf/src/live/TripPage.tsx). Pure functions
// only, so tests/trip_ui.test.mjs can check them. They only add up the dollar amounts the
// server already gave each row (or the preview of a row still waiting to sync); the trip's
// headline total stays the server's (MONEY_RULES.md, "Trip cash" and "Trip Mode cash funding").
//
// Rules:
// - Spending is cash spends and card charges (isSpending in TripParts.tsx); money coming in
//   (pesos in, ATM cash in) is never counted here.
// - A cash spend spread over several days (trip_days) is split evenly over those days, the same
//   way the server's dashboard does. A card charge always sits on its own date.
// - A refund (a negative amount) lowers its day and its group, like on the server.

export type StatRow = { kind: string; date: string | null; usd: number | null; days?: number; category: string };
export type StatDay = { date: string; total: number; parts: { key: string; usd: number }[]; inTrip: boolean };
export type StatGroup = { key: string; usd: number; count: number };

const MAX_DAYS = 60;

export function spending(e: { kind: string }): boolean {
  return e.kind === "card" || e.kind === "spend";
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function addDays(iso: string, n: number): string {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Every day from the trip's first to its last (at most 120), plus any other day a spend
// lands on, each with its total and its parts by subcategory (largest first).
export function daySeries(rows: StatRow[], from: string, to: string, unsorted = "Not sorted"): StatDay[] {
  const range: string[] = [];
  for (let d = from, i = 0; d <= to && i < 120; i++, d = addDays(d, 1)) range.push(d);
  const inRange = new Set(range);
  const byDay = new Map<string, Map<string, number>>();
  for (const e of rows) {
    if (!spending(e) || !e.date || e.usd == null || !Number.isFinite(Number(e.usd))) continue;
    const n = e.kind === "spend" ? Math.min(MAX_DAYS, Math.max(1, Math.round(Number(e.days) || 1))) : 1;
    const each = Number(e.usd) / n;
    const key = e.category || unsorted;
    for (let i = 0; i < n; i++) {
      const d = addDays(e.date, i);
      const m = byDay.get(d) || new Map<string, number>();
      m.set(key, (m.get(key) || 0) + each);
      byDay.set(d, m);
    }
  }
  const extra = [...byDay.keys()].filter((d) => !inRange.has(d)).sort();
  return [...range, ...extra].sort().map((date) => {
    const m = byDay.get(date) || new Map<string, number>();
    const parts = [...m.entries()].map(([key, usd]) => ({ key, usd: round2(usd) })).filter((p) => p.usd !== 0).sort((a, b) => b.usd - a.usd);
    return { date, total: round2(parts.reduce((t, p) => t + p.usd, 0)), parts, inTrip: inRange.has(date) };
  });
}

// The average of the trip days up to today (all of them once the trip is over).
export function dayAverage(days: StatDay[], today: string): number {
  const counted = days.filter((d) => d.inTrip && d.date <= today);
  const use = counted.length ? counted : days.filter((d) => d.inTrip);
  if (!use.length) return 0;
  return round2(use.reduce((t, d) => t + d.total, 0) / use.length);
}

// Spending rows grouped by a key (subcategory, cash or card), largest total first.
export function groupBy<T extends StatRow>(rows: T[], key: (e: T) => string): StatGroup[] {
  const m = new Map<string, StatGroup>();
  for (const e of rows) {
    if (!spending(e) || e.usd == null) continue;
    const k = key(e);
    const g = m.get(k) || { key: k, usd: 0, count: 0 };
    g.usd += Number(e.usd) || 0;
    g.count += 1;
    m.set(k, g);
  }
  return [...m.values()].map((g) => ({ ...g, usd: round2(g.usd) })).sort((a, b) => b.usd - a.usd || a.key.localeCompare(b.key));
}

// The largest single spends (refunds never count as "biggest").
export function biggest<T extends StatRow>(rows: T[], n: number): T[] {
  return rows.filter((e) => spending(e) && e.usd != null && Number(e.usd) > 0).sort((a, b) => Number(b.usd) - Number(a.usd)).slice(0, n);
}
