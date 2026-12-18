// Stats: one month at a glance (owner's request 2026-11-30: Stats and Trends in one page, the
// good parts only). Top to bottom: spending by category (this month first), the month's
// totals, what stands out, spending pace, top merchants. "Usual" is the average of up to 3
// earlier months since the budget start, counted through the same day of the month.
// Kinds come from the server's money rules (MONEY_RULES.md): spending = charges minus refunds;
// transfers and unfiled money in are never spending or income. Trip categories (Settings ->
// Trips) are left out of every monthly figure and shown in their own Trips section.
import { useMemo, useState } from "react";
import { Item, catSpendThrough, daysInMonth, isMonthlySpend, mean, priorMonths, round2, spendThrough, trips, useActivity } from "./activity";
import TripsList from "./TripsList";
import MonthPicker from "./MonthPicker";
import { START_DATE } from "./config";
import { MONTHS, accountDisplayName, monthLabel, ordinal, prettyDate, usd } from "./format";
import TransactionRow, { ActionNotices, useTransactionActions } from "./TransactionRow";
import { ACCENT, Banner, CategoryIcon, Empty, Loading, PageHeader, Section, card, categoryColor, listRow, pageStyle, rowMeta, rowTitle } from "./ui";

function deltaWords(cur: number, typ: number | null): string {
  if (typ === null) return "No earlier months to compare yet";
  const d = cur - typ;
  if (Math.abs(d) < 1 || (typ > 0 && Math.abs(d) / typ < 0.05)) return "About usual (" + usd(typ) + ")";
  return usd(Math.abs(d)) + (d > 0 ? " more" : " less") + " than usual (" + usd(typ) + ")";
}
const money = (n: number) => (n < 0 ? "+" + usd(-n) + " back" : usd(n));
const amountColor = (n: number) => (n < 0 ? "var(--success)" : "var(--text)");

function Tile(props: { label: string; value: string; sub?: string; tone?: "bad" | "good" }) {
  return (
    <div style={{ ...card, display: "flex", flexDirection: "column", alignItems: "flex-start", padding: "10px 12px", gap: 2, minWidth: 0 }}>
      <span style={{ fontSize: 12, fontWeight: 650, color: "var(--text2)", textTransform: "uppercase", letterSpacing: 0.4 }}>{props.label}</span>
      <span style={{ fontSize: 20, fontWeight: 700, fontVariantNumeric: "tabular-nums", color: props.tone === "bad" ? "var(--danger)" : props.tone === "good" ? "var(--success)" : "var(--text)" }}>{props.value}</span>
      {props.sub ? <span style={{ ...rowMeta, fontSize: 12 }}>{props.sub}</span> : null}
    </div>
  );
}

export default function StatsPage() {
  const { data, err, loading, refresh } = useActivity();
  // Transaction rows in an opened category are the same rows (and the same edit sheet) as the
  // Transactions screen. After a save, reload the activity so the list and totals update.
  const actions = useTransactionActions((update, archiveChanged) => {
    if (update || archiveChanged) refresh();
  });
  const acctName = (id: string) => {
    const a = data && data.accounts.find((x) => x.account_id === id);
    return a ? accountDisplayName(a.name, a.mask, a.nickname) : "";
  };
  const today = data ? data.today : "";
  const thisM = today.slice(0, 7);
  const startM = START_DATE.slice(0, 7);
  const [sel, setSel] = useState("");
  // This month first (owner's request 2026-12-18), compared through the same day; earlier
  // months are one tap away in the month picker.
  const month = sel || thisM;
  const [openCat, setOpenCat] = useState("");

  const t = useMemo(() => {
    if (!data || !month) return null;
    const items = data.items.filter((it) => it.d >= START_DATE);
    const partial = month === thisM;
    const through = partial ? Number(today.slice(8, 10)) : daysInMonth(month);
    const priors = priorMonths(month, 3, startM);
    const capFor = (m: string) => Math.min(through, daysInMonth(m));
    const inMonth = (it: Item, m: string, cap: number) => it.d.slice(0, 7) === m && Number(it.d.slice(8, 10)) <= cap;
    const incomeThrough = (m: string, cap: number) => round2(items.reduce((s, it) => s + (it.kind === "income" && inMonth(it, m, cap) ? it.amt : 0), 0));
    const curTotal = spendThrough(items, month, through);
    const typTotal = mean(priors.map((m) => spendThrough(items, m, capFor(m))));
    const income = incomeThrough(month, through);
    const typIncome = mean(priors.map((m) => incomeThrough(m, capFor(m))));
    const net = round2(income - curTotal);
    const rate = income > 0 ? (net / income) * 100 : null;
    const cur = catSpendThrough(items, month, through);
    const priorMaps = priors.map((m) => catSpendThrough(items, m, capFor(m)));
    const names = new Set<string>([...cur.keys()]);
    // How many charges each row opens to (refunds included, as in the list).
    const counts = new Map<string, number>();
    for (const it of items) {
      if (it.d.slice(0, 7) !== month || Number(it.d.slice(8, 10)) > through || !isMonthlySpend(it)) continue;
      const k = it.cat || "Uncategorized";
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    const cats = [...names].map((name) => ({
      name,
      cur: cur.get(name) || 0,
      count: counts.get(name) || 0,
      typ: priors.length ? mean(priorMaps.map((mp) => mp.get(name) || 0)) : null,
    })).filter((c) => Math.abs(c.cur) >= 0.005).sort((a, b) => b.cur - a.cur);
    const mer = new Map<string, { spent: number; count: number; sample: string }>();
    for (const it of items) {
      if (!inMonth(it, month, through) || !isMonthlySpend(it)) continue;
      const m = mer.get(it.merKey) || { spent: 0, count: 0, sample: it.mer };
      m.spent = round2(m.spent - it.amt); m.count += 1;
      mer.set(it.merKey, m);
    }
    const merchants = [...mer.values()].filter((m) => Math.abs(m.spent) >= 0.005).sort((a, b) => b.spent - a.spent).slice(0, 8);
    const cumul = (m: string, cap: number) => {
      const byDay = new Array(cap + 1).fill(0);
      for (const it of items) {
        if (it.d.slice(0, 7) !== m || !isMonthlySpend(it)) continue;
        const d = Number(it.d.slice(8, 10));
        if (d <= cap) byDay[d] -= it.amt;
      }
      const out: number[] = [];
      let s = 0;
      for (let d = 1; d <= cap; d++) { s += byDay[d]; out.push(round2(s)); }
      return out;
    };
    const actual = cumul(month, through);
    const priorCumul = priors.map((m) => cumul(m, daysInMonth(m)));
    const typical = priors.length ? Array.from({ length: through }, (_, i) => {
      const vals = priorCumul.map((c) => c[Math.min(i, c.length - 1)] || 0);
      return vals.reduce((a, b) => a + b, 0) / vals.length;
    }) : null;
    // A few plain sentences about what changed most (code-computed, no AI).
    const insights: string[] = [];
    if (typTotal !== null && Math.abs(curTotal - typTotal) >= 50) {
      insights.push("Spending is " + usd(Math.abs(curTotal - typTotal)) + (curTotal > typTotal ? " above" : " below") + " the usual " + usd(typTotal) + (partial ? " for the " + ordinal(through) : "") + ".");
    }
    const movers = cats.filter((c) => c.typ !== null).map((c) => ({ ...c, d: c.cur - (c.typ || 0) })).filter((c) => Math.abs(c.d) >= 75).sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 3);
    for (const c of movers) insights.push(c.name + " is " + usd(Math.abs(c.d)) + (c.d > 0 ? " higher" : " lower") + " than usual.");
    if (merchants[0] && curTotal > 0 && merchants[0].spent / curTotal >= 0.25) insights.push(merchants[0].sample + " is " + Math.round((merchants[0].spent / curTotal) * 100) + "% of " + (partial ? "this" : "the") + " month's spending.");
    return { partial, through, priors, curTotal, typTotal, income, typIncome, net, rate, cats, merchants, actual, typical, insights, items };
  }, [data, month, thisM, today, startM]);

  const header = <PageHeader title="Stats" sub="Where your money went, month by month." />;
  if (loading) return <div data-screen="stats" style={pageStyle}>{header}<Loading /></div>;
  if (err || !t) return <div data-screen="stats" style={pageStyle}>{header}<Banner text={err || "No data yet."} /></div>;
  const barMax = Math.max(1, ...t.cats.map((c) => Math.abs(c.cur)));
  const typCaption = t.priors.length ? "“Usual” is the average of " + t.priors.map((m) => MONTHS[Number(m.slice(5, 7)) - 1]).join(", ") + (t.partial ? ", through the same day." : ".") : "No earlier months since the budget start to compare with yet.";
  const W = 340, H = 150, P = 22;
  const maxY = Math.max(1, ...t.actual, ...(t.typical || []));
  const days = daysInMonth(month);
  const x = (d: number) => P + ((d - 1) / Math.max(1, days - 1)) * (W - 2 * P);
  const y = (v: number) => H - P - (Math.max(0, v) / maxY) * (H - 2 * P);
  const path = (vals: number[]) => vals.map((v, i) => (i ? "L" : "M") + x(i + 1).toFixed(1) + " " + y(v).toFixed(1)).join(" ");
  const vsUsual = (cur: number, typ: number | null) => {
    if (typ === null) return "";
    if (Math.abs(cur - typ) < 1) return "about usual";
    return usd(Math.abs(cur - typ)) + (cur > typ ? " more" : " less") + " than usual";
  };

  return (
    <div data-screen="stats" style={pageStyle}>
      {header}
      <Banner text={actions.error} />
      <ActionNotices actions={actions} />
      <div style={{ display: "flex", alignItems: "center", minHeight: 44 }}>
        {month ? <MonthPicker month={month} oldest={startM} onSelect={(m) => { setSel(m); setOpenCat(""); }} /> : null}
      </div>

      <section aria-label="Totals" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <Tile label="Spent" value={usd(t.curTotal)} sub={vsUsual(t.curTotal, t.typTotal)} />
        <Tile label="Money in" value={usd(t.income)} sub={vsUsual(t.income, t.typIncome)} />
        <Tile label="Net" value={(t.net >= 0 ? "+" : "−") + usd(Math.abs(t.net))} tone={t.net < 0 ? "bad" : undefined} />
        <Tile label="Saved" value={t.rate === null ? "—" : (t.rate < 0 ? "−" : "") + Math.abs(Math.round(t.rate)) + "%"} sub={t.rate === null ? "no money in yet" : "of money in"} tone={t.rate !== null && t.rate < 0 ? "bad" : undefined} />
      </section>

      <Section title="Spending by category" hint={(t.partial ? "So far, through the " + ordinal(t.through) + ". " : "") + "Net of refunds; transfers aren't spending" + (trips().length ? ", and trips are counted separately below" : "") + ". Tap a category to see its charges."}>
        <p style={{ margin: "0 0 6px", fontSize: 15 }}><strong>{money(t.curTotal)}</strong><span style={{ color: "var(--text2)" }}>{" · " + deltaWords(t.curTotal, t.typTotal)}</span></p>
        <div>
          {t.cats.map((c) => {
            const open = openCat === c.name;
            const list: Item[] = open ? t.items.filter((it) => it.d.slice(0, 7) === month && Number(it.d.slice(8, 10)) <= t.through && (it.cat || "Uncategorized") === c.name && isMonthlySpend(it)).sort((a, b) => b.d.localeCompare(a.d)) : [];
            return (
              <div key={c.name} style={{ borderBottom: "1px solid var(--hairline)" }}>
                <button type="button" aria-expanded={open} onClick={() => setOpenCat(open ? "" : c.name)}
                  style={{ width: "100%", padding: "9px 2px", border: 0, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", font: "inherit", display: "flex", gap: 10, alignItems: "center" }}>
                  <CategoryIcon name={c.name} />
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>
                      <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <span style={{ ...rowTitle, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.name}</span>
                        {/* How many charges tapping the row shows. */}
                        <span aria-label={c.count === 1 ? "1 charge" : c.count + " charges"} style={{ flex: "0 0 auto", color: "var(--text2)", fontSize: 13, fontWeight: 500, fontVariantNumeric: "tabular-nums" }}>{c.count}</span>
                      </span>
                      <span style={{ fontSize: 15, fontWeight: 600, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", color: amountColor(c.cur) }}>{money(c.cur)}</span>
                    </span>
                    <span style={{ display: "block", marginTop: 4, height: 7, borderRadius: 4, background: "var(--surface)", overflow: "hidden" }}>
                      <span style={{ display: "block", width: (Math.abs(c.cur) / barMax) * 100 + "%", height: "100%", borderRadius: 4, background: categoryColor(c.name) }} />
                    </span>
                    <span style={{ ...rowMeta, marginTop: 3 }}>{deltaWords(c.cur, c.typ)}</span>
                  </span>
                </button>
                {open ? (
                  <div style={{ padding: "0 2px 8px 44px" }}>
                    {list.map((it, i) => (
                      <TransactionRow key={it.id}
                        tx={{ transaction_id: it.id, date: it.posted || it.d, budget_month: it.countsIn, merchant: it.mer, category: it.cat,
                          amount: -it.amt, account_id: it.acct, pending: it.pending ? 1 : 0, note: it.note, income_source: it.incomeSource || "",
                          receipt_match: it.receipt_match, receipt_matches: it.receipt_matches }}
                        account={acctName(it.acct)} detail={prettyDate(it.d)}
                        categories={data?.categories || []} actions={actions} lastOfDay={i === list.length - 1} hideCategory />
                    ))}
                    {!list.length ? <Empty text={"No " + c.name + " charges in " + monthLabel(month) + "."} /> : null}
                  </div>
                ) : null}
              </div>
            );
          })}
          {!t.cats.length ? <Empty text={"No spending in " + monthLabel(month) + "."} /> : null}
        </div>
      </Section>

      {trips().length ? (
        <Section title="Trips" hint="Each trip's spending to date, all months. Not counted in monthly spending, usual or net.">
          <TripsList items={data ? data.items : []} />
        </Section>
      ) : null}

      {t.insights.length ? (
        <Section title="What stands out">
          {t.insights.map((s, i) => <p key={i} style={{ margin: "0 0 6px", fontSize: 15, lineHeight: "22px" }}>{s}</p>)}
        </Section>
      ) : null}

      <Section title="Spending pace" hint={typCaption}>
        <div style={card}>
          <svg viewBox={"0 0 " + W + " " + H} width="100%" role="img" aria-label={"Spending through " + monthLabel(month) + ": " + usd(t.curTotal) + (t.typical ? ", usual " + usd(t.typical[t.typical.length - 1] || 0) : "")}>
            <line x1={P} y1={H - P} x2={W - P} y2={H - P} stroke="var(--hairline)" />
            {t.typical ? <path d={path(t.typical)} fill="none" stroke="var(--text2)" strokeWidth={2} strokeDasharray="4 4" /> : null}
            {t.actual.length ? <path d={path(t.actual)} fill="none" stroke={ACCENT} strokeWidth={2.5} strokeLinejoin="round" /> : null}
            <text x={P} y={H - 6} fontSize={11} fill="var(--text2)">1</text>
            <text x={W - P} y={H - 6} fontSize={11} fill="var(--text2)" textAnchor="end">{days}</text>
            <text x={P} y={14} fontSize={11} fill="var(--text2)">{usd(maxY)}</text>
          </svg>
          <div style={{ display: "flex", gap: 14, fontSize: 13, color: "var(--text2)" }}>
            <span><span style={{ color: ACCENT }}>━</span> {monthLabel(month)}</span>
            {t.typical ? <span>┅ Usual</span> : null}
          </div>
        </div>
      </Section>

      <Section title="Top merchants" hint={"Net of refunds in " + monthLabel(month) + "."}>
        <div>
          {t.merchants.map((m) => (
            <div key={m.sample} style={listRow}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <span style={rowTitle}>{m.sample}</span>
                {m.count > 1 ? <span style={rowMeta}>{m.count} times</span> : null}
              </div>
              <span style={{ fontSize: 15, fontWeight: 600, fontVariantNumeric: "tabular-nums", color: amountColor(m.spent) }}>{money(m.spent)}</span>
            </div>
          ))}
          {!t.merchants.length ? <Empty text={"No merchant spending in " + monthLabel(month) + "."} /> : null}
        </div>
      </Section>
    </div>
  );
}
