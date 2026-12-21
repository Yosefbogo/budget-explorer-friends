// Income tab: money that came in (income, and money in not filed yet). Every row is income,
// so the row shows its source, and the swipe picks the source. Totals come from the server's
// money rules (MONEY_RULES.md); the by-source list only adds up the rows shown.
import React, { useEffect, useState } from "react";
import { api, explain } from "./api";
import { START_DATE, START_LABEL } from "./config";
import { accountDisplayName, lastDayOfMonth, prettyDate, shiftMonth, thisMonth, usd } from "./format";
import MonthPicker from "./MonthPicker";
import TransactionRow, { ActionNotices, useTransactionActions } from "./TransactionRow";
import { ACCENT, Account, Banner, Cat, Empty, Loading, PageHeader, TAP, Txn, chip, chipRow, muted, pageStyle, statLabel } from "./ui";

type Range = "this" | "last" | "budget" | "all" | `m:${string}`;
const ranges = (): [Range, string][] => [["this", "This month"], ["last", "Last month"], ["budget", START_LABEL], ["all", "All time"]];
// Same sort menu as Transactions. Date and amount sort on the server; source sorts the rows shown.
type Sort = "newest" | "oldest" | "largest" | "smallest" | "source";
const SORTS: [Sort, string][] = [["newest", "Date"], ["largest", "Amount"], ["source", "Source"]];
const SORT_LABEL: Record<Sort, string> = { newest: "Date", oldest: "Date", largest: "Amount", smallest: "Amount", source: "Source" };
const FLIP: Partial<Record<Sort, Sort>> = { newest: "oldest", oldest: "newest", largest: "smallest", smallest: "largest" };

function rangeMonth(range: Range): string {
  if (range === "this") return thisMonth();
  if (range === "last") return shiftMonth(thisMonth(), -1);
  return range.startsWith("m:") ? range.slice(2) : "";
}

function bounds(range: Range): [string, string] {
  const month = rangeMonth(range);
  if (month) return [month + "-01", lastDayOfMonth(month)];
  if (range === "budget") return [START_DATE, ""];
  return ["", ""];
}

export default function IncomePage(props: { embedded?: boolean } = {}) {
  const [range, setRange] = useState<Range>("this");
  const [oldestMonth, setOldestMonth] = useState(START_DATE.slice(0, 7));
  const [rows, setRows] = useState<Txn[]>([]);
  const [summary, setSummary] = useState<{ income: number; unfiled_in: number } | null>(null);
  const [categories, setCategories] = useState<Cat[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [version, setVersion] = useState(0);
  const [sort, setSort] = useState<Sort>("newest");
  const [sortOpen, setSortOpen] = useState(false);
  // "No source yet": only deposits still waiting to be sorted (no category, or income with no source).
  const [onlyTodo, setOnlyTodo] = useState(false);
  const actions = useTransactionActions(() => setVersion((n) => n + 1));

  useEffect(() => {
    let cancelled = false;
    const [from, to] = bounds(range);
    const params = new URLSearchParams({ type_filter: "i", limit: "100", sort: sort === "source" ? "newest" : sort });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    setLoading(true);
    api("/api/books/transactions?" + params.toString()).then((data) => {
      if (cancelled) return;
      setRows((data.transactions || []).filter((t: Txn) => !t.moved_out));
      setSummary(data.summary || null);
      setCategories(data.categories || []);
      setAccounts(data.accounts || []);
      const months: string[] = data.months || [];
      setOldestMonth(months.slice().sort()[0] || START_DATE.slice(0, 7));
      setHasMore(!!data.hasMore);
      setErr("");
    }).catch((e) => { if (!cancelled) setErr(explain(e)); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [range, version, sort]);

  const month = rangeMonth(range);
  const pickMonth = (picked: string) => setRange(picked === thisMonth() ? "this" : picked === shiftMonth(thisMonth(), -1) ? "last" : `m:${picked}`);
  const accountName = (id?: string | null) => {
    const a = accounts.find((x) => x.account_id === id);
    return a ? accountDisplayName(a.name, a.mask, a.nickname) : "";
  };
  // By source: only rows filed as income count (unfiled money in is not income yet).
  const bySource = new Map<string, number>();
  for (const t of rows) {
    if (!t.category || (t.amount ?? 0) >= 0) continue;
    const key = t.income_source || "No source yet";
    bySource.set(key, (bySource.get(key) || 0) + -(t.amount || 0));
  }
  const sources = [...bySource.entries()].sort((a, b) => b[1] - a[1]);
  const unfiled = rows.filter((t) => !t.category).length;
  const needsSource = (t: Txn) => !t.category || !t.income_source;
  const todo = rows.filter(needsSource);
  const listed = onlyTodo ? todo : rows;
  const dateSort = sort === "newest" || sort === "oldest";
  const shown = sort === "source"
    ? listed.slice().sort((a, b) => (a.income_source || "~").localeCompare(b.income_source || "~") || String(b.date || "").localeCompare(String(a.date || "")))
    : listed;
  // Sum of the deposits under each date heading (money in is negative in the bank's sign).
  const dailyTotals = new Map<string, number>();
  if (dateSort) for (const t of listed) dailyTotals.set(t.date || "", (dailyTotals.get(t.date || "") || 0) + (Number(t.amount) || 0));

  return (
    <div style={props.embedded ? { display: "flex", flexDirection: "column", gap: 12, minWidth: 0 } : pageStyle}>
      {props.embedded ? <p style={{ ...muted, margin: 0, fontSize: 13 }}>Money that came in. Swipe a row left to pick its source.</p>
        : <PageHeader title="Income" sub="Money that came in. Swipe a row left to pick its source; tap it for details." />}
      <div style={{ ...chipRow, flexWrap: "nowrap", overflowX: "auto", scrollbarWidth: "none" }}>
        {ranges().map(([v, label]) => <button key={v} type="button" aria-pressed={range === v} onClick={() => setRange(v)} style={{ ...chip(range === v), flex: "0 0 auto" }}>{label}</button>)}
      </div>
      {month && <MonthPicker month={month} oldest={oldestMonth} onSelect={pickMonth} />}
      <Banner text={err} />
      <Banner text={actions.error} />
      <ActionNotices actions={actions} />
      {summary ? (
        <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
          <div><div style={statLabel}>Income</div><div style={{ fontSize: 26, fontWeight: 700, fontVariantNumeric: "tabular-nums", color: "var(--success)" }}>{usd(summary.income)}</div></div>
          {summary.unfiled_in ? <div><div style={statLabel}>Not filed yet</div><div style={{ fontSize: 26, fontWeight: 700, fontVariantNumeric: "tabular-nums", color: "var(--text2)" }}>{usd(summary.unfiled_in)}</div></div> : null}
        </div>
      ) : null}
      {unfiled ? <p style={muted}>{unfiled === 1 ? "1 deposit has" : unfiled + " deposits have"} no category yet. Pick a source and it's filed as Income.</p> : null}
      {rows.length ? (
        <div role="group" aria-label="Which deposits" style={{ ...chipRow, flexWrap: "nowrap" }}>
          <button type="button" aria-pressed={!onlyTodo} onClick={() => setOnlyTodo(false)} style={{ ...chip(!onlyTodo), flex: "0 0 auto" }}>All deposits</button>
          <button type="button" data-income-todo aria-pressed={onlyTodo} onClick={() => setOnlyTodo(true)} style={{ ...chip(onlyTodo), flex: "0 0 auto" }}>No source yet{todo.length ? " · " + todo.length + (hasMore ? "+" : "") : ""}</button>
        </div>
      ) : null}
      {sources.length && !hasMore ? (
        <div>
          <div style={{ ...statLabel, marginBottom: 4 }}>By source</div>
          {sources.map(([name, total]) => (
            <div key={name} style={{ display: "flex", justifyContent: "space-between", gap: 12, minHeight: 36, alignItems: "center", borderBottom: "1px solid var(--hairline)", fontSize: 15 }}>
              <span style={{ color: name === "No source yet" ? "var(--text2)" : "inherit" }}>{name}</span>
              <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600 }}>{usd(total)}</span>
            </div>
          ))}
        </div>
      ) : null}
      {loading && !rows.length ? <Loading /> : null}
      {!loading && !rows.length && !err ? <Empty text="No money came in during this period." /> : null}
      {!loading && rows.length && onlyTodo && !todo.length ? <Empty text="Every deposit in this period has a source." /> : null}
      {rows.length ? (
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 13, color: "var(--text2)" }}>{listed.length === 1 ? "1 deposit" : listed.length + (hasMore ? "+" : "") + " deposits"}{onlyTodo ? " with no source yet" : ""}</span>
          <div style={{ position: "relative", display: "inline-flex", alignItems: "center", flex: "0 0 auto" }}>
            <button type="button" aria-haspopup="menu" aria-expanded={sortOpen} aria-label={"Sort by " + SORT_LABEL[sort]} onClick={() => setSortOpen(!sortOpen)}
              style={{ border: 0, background: "transparent", color: "var(--text)", font: "600 14px var(--font)", padding: "0 6px", minHeight: TAP, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 5 }}>
              {SORT_LABEL[sort]} <span style={{ fontSize: 10, opacity: 0.7 }}>▾</span>
            </button>
            {FLIP[sort] ? (
              <button type="button" aria-label="Reverse order" onClick={() => setSort(FLIP[sort]!)}
                style={{ border: 0, background: "transparent", color: "var(--text)", width: TAP, minHeight: TAP, fontSize: 19, cursor: "pointer" }}>{sort === "oldest" || sort === "smallest" ? "↑" : "↓"}</button>
            ) : null}
            {sortOpen ? (
              <>
                <button type="button" aria-label="Close sort menu" onClick={() => setSortOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 19, border: 0, background: "transparent", cursor: "default" }} />
                <div role="menu" aria-label="Sort by" style={{ position: "absolute", right: 0, top: "100%", zIndex: 20, minWidth: 165, padding: 6, borderRadius: 12, background: "var(--surface)", border: "1px solid var(--hairline)", boxShadow: "0 8px 24px rgba(0,0,0,.15)" }}>
                  {SORTS.map(([id, label]) => {
                    const on = SORT_LABEL[sort] === label;
                    return (
                      <button key={id} type="button" role="menuitemradio" aria-checked={on} onClick={() => { if (!on) setSort(id); setSortOpen(false); }}
                        style={{ display: "block", width: "100%", minHeight: 44, padding: "0 12px", textAlign: "left", border: 0, borderRadius: 8, background: on ? "var(--hairline)" : "transparent", color: on ? ACCENT : "var(--text)", fontSize: 14, fontWeight: on ? 650 : 450, cursor: "pointer" }}>{label}</button>
                    );
                  })}
                </div>
              </>
            ) : null}
          </div>
        </div>
      ) : null}
      <div>
        {shown.map((tx, index) => {
          const previous = shown[index - 1];
          const next = shown[index + 1];
          const dateChanged = dateSort && (!previous || previous.date !== tx.date);
          const lastOfDay = dateSort && (!next || next.date !== tx.date);
          const daily = dateChanged ? dailyTotals.get(tx.date || "") || 0 : 0;
          return (
            <React.Fragment key={tx.transaction_id}>
              {dateChanged ? (
                <div style={{ minHeight: 32, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, background: "var(--surface)", color: "var(--text2)", padding: "3px 16px", marginInline: -16, fontSize: 13, fontWeight: 600, marginTop: index === 0 ? 0 : 4 }}>
                  <span>{tx.date ? new Date(tx.date + "T12:00:00").toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", year: "numeric" }) : "Undated"}</span>
                  <span style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{daily > 0 ? "−" : daily < 0 ? "+" : ""}{usd(daily)}</span>
                </div>
              ) : null}
              <TransactionRow tx={tx} categories={categories} account={tx.account_id ? accountName(tx.account_id) : tx.account_name}
                detail={dateSort ? "" : prettyDate(tx.date)} lastOfDay={lastOfDay} actions={actions} incomeMode allowArchive />
            </React.Fragment>
          );
        })}
      </div>
      {hasMore ? <p style={muted}>Showing the latest 100. Pick a shorter period to see the rest and the by-source totals.</p> : null}
    </div>
  );
}
