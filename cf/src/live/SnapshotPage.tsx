// Snapshot: the landing page. The month so far first, then anything unusual since your last
// visit, what needs attention, the latest charges budget-bot stored, and a trip only while one
// is near. The alert rules are the same as the old dashboard's, run on D1 data.
import { useEffect, useMemo, useRef, useState } from "react";
import { api, apiBase, explain } from "./api";
import { Item, catSpendThrough, daysBetween, daysInMonth, easternDay, isMonthlySpend, isSpend, median, priorMonths, pstdev, round2, trips, useActivity, afterStart } from "./activity";
import TripsList from "./TripsList";
import TransactionRow, { ActionNotices, keepable, useTransactionActions } from "./TransactionRow";
import { START_DATE } from "./config";
import { accountDisplayName, addDays, monthLabel, ordinal, prettyDate, usd } from "./format";
import { Banner, Empty, Loading, PageHeader, btn, linkBtn, muted, pageStyle, Txn } from "./ui";

type Flag = { id: string; rule: string; reason: string; it?: Item; mer?: string; allowNormal: boolean };
type Prefs = { lastVisit: string | null; dismissed: string[]; normal: string[] };

const FEE_NAME = /\b(fee|interest charge|late payment|overdraft|nsf|foreign transaction)\b/i;
const SUB_HINT = /subscri|membership|monthly|plan|premium|plus|\.com|app|stream/i;
const ab = (it: Item) => Math.abs(it.amt);
const PAYCHECK_SOURCES = /^(paycheck)$/i;

// "New since your last visit" is fixed for the whole browser session, so switching
// tabs or reloading never swallows an alert you have not seen. The visit is recorded
// once per session, and only after the data loaded.
const SINCE_KEY = "bx-live-since";
const VISIT_KEY = "bx-live-visit";
function sessionGet(k: string): string | null { try { return sessionStorage.getItem(k); } catch (e) { return null; } }
function sessionSet(k: string, v: string) { try { sessionStorage.setItem(k, v); } catch (e) {} }
const nice = (it: Item) => it.mer || "Unknown";

function buildFlags(items: Item[], prefs: Prefs, today: string, since: string | null): { flags: Flag[]; fresh: Item[] } {
  const all = items.filter((it) => !it.pending && afterStart(it)).slice().sort((a, b) => a.d.localeCompare(b.d) || a.id.localeCompare(b.id));
  const sinceMs = since ? Date.parse(since) : NaN;
  const fresh = all.filter((it) => {
    const t = it.seen ? Date.parse(it.seen) : NaN;
    if (Number.isFinite(sinceMs)) return Number.isFinite(t) ? t > sinceMs : false;
    return (Number.isFinite(t) ? easternDay(it.seen) : it.d) >= addDays(today, -1);
  });
  const dismissed = new Set(prefs.dismissed);
  const normal = new Set(prefs.normal);
  const isNormal = (rule: string, key: string) => normal.has(rule + ":" + key);
  const flags: Flag[] = [];
  const push = (f: Flag) => { if (!dismissed.has(f.id)) flags.push(f); };
  const priorSpend = (asof: string, key: string) => all.filter((r) => r.d < asof && isSpend(r) && r.amt < 0 && r.merKey === key);

  for (const it of fresh) {
    if (!isSpend(it) || it.amt >= 0) continue;
    const key = it.merKey;
    const amt = ab(it);
    const prev = priorSpend(it.d, key);
    const annual = /annual|membership fee/i.test(it.mer + " " + it.cat);

    if (!annual && !prev.length && amt >= 200 && !isNormal("new_merchant", key)) {
      push({ id: "new_merchant:" + it.id, rule: "new_merchant", reason: "First time you've paid " + nice(it) + " (" + usd(amt) + ").", it, mer: key, allowNormal: true });
    }
    if (!annual && !isNormal("large", key)) {
      const amts = prev.map(ab);
      let reason = "";
      if (amts.length >= 4) {
        const med = median(amts), mx = Math.max(...amts);
        if (amt >= 3 * med && amt >= med + 75 && amt >= 1.75 * mx) reason = nice(it) + " " + usd(amt) + " is much larger than usual (typical charges were about " + usd(med) + ").";
      } else if (amts.length >= 2) {
        const mx = Math.max(...amts);
        if (amt >= 4 * mx && amt >= 75) reason = nice(it) + " " + usd(amt) + " is much larger than usual (previous charges there were about " + usd(mx) + ").";
      }
      if (reason) push({ id: "large:" + it.id, rule: "large", reason, it, mer: key, allowNormal: true });
    }
    if (!annual && prev.length >= 3 && !isNormal("price_change", key)) {
      const gaps: number[] = [];
      for (let j = 1; j < prev.length; j++) gaps.push(daysBetween(prev[j - 1].d, prev[j].d));
      const mg = median(gaps);
      const stable = ((mg >= 25 && mg <= 40) || (mg >= 5 && mg <= 9)) && (gaps.length === 1 || pstdev(gaps) <= 8);
      const typ = median(prev.map(ab));
      if (stable && typ >= 3 && Math.abs(amt - typ) >= 3 && Math.abs(amt - typ) / typ >= 0.2) {
        push({ id: "price_change:" + it.id, rule: "price_change", reason: "The recurring " + nice(it) + " charge went " + (amt > typ ? "up" : "down") + " to " + usd(amt) + " (was typically " + usd(typ) + ").", it, mer: key, allowNormal: true });
      }
    }
    if (!annual && amt >= 5 && it.cat !== "Rent" && !isNormal("new_sub", key)) {
      if (!prev.length && SUB_HINT.test(it.mer + " " + it.cat) && /subscri/i.test(it.cat)) {
        push({ id: "new_sub:" + it.id, rule: "new_sub", reason: "New subscription: " + nice(it) + " " + usd(amt) + ".", it, mer: key, allowNormal: true });
      } else if (prev.length === 1) {
        const gap = daysBetween(prev[0].d, it.d);
        const a0 = ab(prev[0]);
        if (gap >= 25 && gap <= 40 && a0 >= 5 && Math.abs(amt - a0) / Math.max(a0, 0.01) <= 0.15) {
          push({ id: "new_sub:" + it.id, rule: "new_sub", reason: "This looks like a new recurring charge: " + nice(it) + " " + usd(amt) + ", second time in two months.", it, mer: key, allowNormal: true });
        }
      }
    }
    if (amt >= 25 && !isNormal("duplicate", key)) {
      const twin = all.find((p) => p !== it && p.amt < 0 && p.merKey === key && p.acct === it.acct && Math.abs(ab(p) - amt) < 0.005 && p.d <= it.d && daysBetween(p.d, it.d) <= 1 && (p.d < it.d || p.id < it.id));
      if (twin) push({ id: "duplicate:" + it.id, rule: "duplicate", reason: "Possible duplicate: two " + usd(amt) + " " + nice(it) + " charges on the same day" + (twin.d !== it.d ? " or the day before" : "") + ".", it, mer: key, allowNormal: true });
    }
    if (FEE_NAME.test(it.mer) && !annual) {
      push({ id: "fee:" + it.id, rule: "fee", reason: nice(it) + ", " + usd(amt) + ".", it, mer: key, allowNormal: false });
    }
  }

  // Missing paycheck: 21+ days since the last paycheck. Paychecks are Income tagged with a
  // job as the source (migration 0010); an old paycheck category still counts.
  const pays = all.filter((r) => r.amt > 0 && (PAYCHECK_SOURCES.test((r.incomeSource || "").trim()) || /paycheck|salary|payroll/i.test(r.cat)));
  if (pays.length) {
    const last = pays[pays.length - 1];
    if (daysBetween(last.d, today) >= 21 && !isNormal("missing_paycheck", "")) {
      push({ id: "missing_paycheck:" + last.d, rule: "missing_paycheck", reason: "No paycheck since " + prettyDate(last.d) + ".", allowNormal: true, mer: "" });
    }
  }

  // Missing recurring: 3+ steady monthly charges, now 8+ days late.
  const byMer = new Map<string, Item[]>();
  for (const r of all) {
    if (r.d >= today || !isSpend(r) || r.amt >= 0 || !r.merKey) continue;
    const xs = byMer.get(r.merKey) || [];
    xs.push(r);
    byMer.set(r.merKey, xs);
  }
  byMer.forEach((xs, key) => {
    if (xs.length < 3 || isNormal("missing_recurring", key)) return;
    const gaps: number[] = [];
    for (let j = 1; j < xs.length; j++) gaps.push(daysBetween(xs[j - 1].d, xs[j].d));
    const mg = median(gaps);
    if (!(mg >= 25 && mg <= 40) || (gaps.length >= 2 && pstdev(gaps) > 8)) return;
    const expected = addDays(xs[xs.length - 1].d, Math.round(mg));
    if (daysBetween(expected, today) >= 8) {
      push({ id: "missing_recurring:" + key + ":" + expected, rule: "missing_recurring", reason: xs[xs.length - 1].mer + " of about " + usd(median(xs.map(ab))) + " hasn't arrived. It usually comes around this time of the month.", mer: key, allowNormal: true });
    }
  });

  // Category pace: well above the usual for this point in the month.
  const month = today.slice(0, 7);
  const dayN = Number(today.slice(8, 10));
  const priors = priorMonths(month, 3, START_DATE.slice(0, 7));
  if (priors.length >= 2) {
    const cur = catSpendThrough(all, month, dayN);
    const yest = catSpendThrough(all, month, dayN - 1);
    const priorMaps = priors.map((m) => catSpendThrough(all, m, Math.min(dayN, daysInMonth(m))));
    cur.forEach((v, cat) => {
      if (cat === "Rent" || isNormal("category_pace", cat + ":" + month)) return;
      const vals = priorMaps.map((mp) => mp.get(cat) || 0);
      if (vals.some((x) => x < 0.005)) return;
      const typ = vals.reduce((a, b) => a + b, 0) / vals.length;
      if (typ < 200) return;
      const y = yest.get(cat) || 0;
      if (v >= 1.75 * typ && v >= typ + 200 && (y < 1.75 * typ || y < typ + 200)) {
        push({ id: "category_pace:" + cat + ":" + month, rule: "category_pace", reason: cat + " is at " + usd(v) + " so far this month, well above the usual " + usd(typ) + " by this day.", mer: cat + ":" + month, allowNormal: true });
      }
    });
  }
  return { flags, fresh };
}

export default function SnapshotPage() {
  const { data, err, loading, refresh } = useActivity();
  const [queue, setQueue] = useState<{ total: number; transactions: Txn[] } | null>(null);
  const [queueError, setQueueError] = useState("");
  const [queueVersion, setQueueVersion] = useState(0);
  const actions = useTransactionActions((update, archiveChanged) => {
    if (update || archiveChanged) refresh();
    setQueueVersion((n) => n + 1);
  });
  useEffect(() => {
    let cancelled = false;
    api("/api/books/transactions?attention=1&rows=1&limit=3")
      .then((result) => { if (!cancelled) { setQueue(result); setQueueError(""); } })
      .catch((error) => { if (!cancelled) setQueueError(explain(error)); });
    return () => { cancelled = true; };
  }, [queueVersion]);
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [prefsErr, setPrefsErr] = useState("");
  // The visit before this one: "new since" is measured from here for this whole page view.
  const since = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    api("/api/books/live-prefs").then((p: Prefs) => {
      if (cancelled) return;
      const stored = sessionGet(SINCE_KEY);
      if (stored === null) sessionSet(SINCE_KEY, p.lastVisit || "");
      since.current = stored !== null ? (stored || null) : p.lastVisit;
      setPrefs(p);
    }).catch((e) => { if (cancelled) return; since.current = null; setPrefs({ lastVisit: null, dismissed: [], normal: [] }); setPrefsErr(explain(e)); });
    return () => { cancelled = true; };
  }, []);

  // Record this visit for next time: once per session, and only once the data is on screen.
  useEffect(() => {
    if (!data || !prefs || prefsErr || sessionGet(VISIT_KEY)) return;
    const now = new Date().toISOString();
    sessionSet(VISIT_KEY, now);
    api("/api/books/live-prefs", { ...prefs, lastVisit: now }).catch(() => {});
  }, [data, prefs]);

  const savePrefs = (next: Prefs) => {
    setPrefs(next);
    api("/api/books/live-prefs", { ...next, lastVisit: sessionGet(VISIT_KEY) || next.lastVisit }).catch((e) => setPrefsErr(explain(e)));
  };

  const today = data ? data.today : "";
  const result = useMemo(() => (data && prefs ? buildFlags(data.items, prefs, today, since.current ?? null) : null), [data, prefs, today]);
  const acctName = (id: string) => {
    const a = data && data.accounts.find((x) => x.account_id === id);
    return a ? accountDisplayName(a.name, a.mask, a.nickname) : "";
  };

  const latest = useMemo(() => {
    if (!data) return { day: "", rows: [] as Item[] };
    let day = "";
    for (const it of data.items) { if (!afterStart(it)) continue; const d = easternDay(it.seen); if (d && d > day) day = d; }
    const rows = data.items.filter((it) => afterStart(it) && easternDay(it.seen) === day && !it.internal).sort((a, b) => b.seen.localeCompare(a.seen) || b.d.localeCompare(a.d));
    return { day, rows };
  }, [data]);

  // The month so far, against a usual month by the same day (average of up to 3 earlier months).
  const mtd = useMemo(() => {
    if (!data || !today) return null;
    const month = today.slice(0, 7);
    const day = Number(today.slice(8, 10));
    let spent = 0, income = 0;
    for (const it of data.items) {
      if (!afterStart(it) || it.d.slice(0, 7) !== month) continue;
      // Trips are left out of the month (shown in their own panel).
      if (isMonthlySpend(it)) spent -= it.amt;
      else if (it.kind === "income") income += it.amt;
    }
    const prior = priorMonths(month, 3, START_DATE.slice(0, 7));
    const typ = prior.map((m) => {
      let t = 0;
      for (const it of data.items) if (afterStart(it) && it.d.slice(0, 7) === m && Number(it.d.slice(8, 10)) <= day && isMonthlySpend(it)) t -= it.amt;
      return t;
    });
    const usual = typ.length ? typ.reduce((x, y) => x + y, 0) / typ.length : null;
    return { month, day, spent: round2(spent), income: round2(income), net: round2(income - spent), usual: usual === null ? null : round2(usual) };
  }, [data, today]);

  // Trip Mode and the Trips panel show only around a trip: from two weeks before it starts
  // until three days after it ends. Past trips stay on Stats and in Settings -> Trips.
  const liveTrips = today ? trips().filter((t) => t.from <= addDays(today, 14) && t.to >= addDays(today, -3)) : [];
  const header = <PageHeader title="Snapshot" actions={liveTrips.length ?
    <a href={apiBase() + "/trip"} style={{ ...btn, display: "inline-flex", alignItems: "center", textDecoration: "none" }}>Trip Mode</a> : undefined
  } />;
  if (loading || !prefs) return <div data-screen="snapshot" style={pageStyle}>{header}<Loading /></div>;
  if (err) return <div data-screen="snapshot" style={pageStyle}>{header}<Banner text={err} /></div>;
  const flags = result ? result.flags : [];
  const sincePhrase = since.current ? "your last visit (" + new Date(since.current).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + ")" : "yesterday";

  const listedInAttention = new Set((queue?.transactions || []).map((tx) => tx.transaction_id));
  const recentRows = latest.rows.filter((it) => !listedInAttention.has(it.id)).slice(0, 40).sort((a, b) => b.d.localeCompare(a.d) || b.seen.localeCompare(a.seen));
  const dayTotals = new Map<string, number>();
  for (const it of recentRows) dayTotals.set(it.d, (dayTotals.get(it.d) || 0) + (it.internal ? 0 : -it.amt));
  const queueRows = (queue?.transactions || []).filter((tx) => !actions.dismissedRows.includes(tx.transaction_id));
  const shownInAlerts = new Set<string>();
  const recentIds = new Set(recentRows.map((it) => it.id));
  const alertRow = (it: Item) => {
    if (listedInAttention.has(it.id) || recentIds.has(it.id) || shownInAlerts.has(it.id)) {
      return <button type="button" style={{ ...linkBtn, alignSelf: "flex-start", textAlign: "left" }} onClick={() => {
        actions.setSwipedId("");
        actions.setOpenId(it.id);
        document.querySelector(`[data-transaction-id="${CSS.escape(it.id)}"]`)?.scrollIntoView({ block: "center" });
      }}>Edit {it.mer}</button>;
    }
    shownInAlerts.add(it.id);
    return row(it, true);
  };
  const row = (it: Item, lastOfDay = false) => (
    <TransactionRow tx={{ transaction_id: it.id, date: it.d, merchant: it.mer, category: it.cat,
      amount: -it.amt, account_id: it.acct, pending: it.pending ? 1 : 0, note: it.note, income_source: it.incomeSource || "",
      receipt_match: it.receipt_match, receipt_matches: it.receipt_matches }}
      account={acctName(it.acct)} categories={data?.categories || []} actions={actions} lastOfDay={lastOfDay} />
  );

  const panel: React.CSSProperties = { border: "1px solid var(--hairline)", borderRadius: 16, background: "var(--bg)", padding: "4px 14px 8px", boxShadow: "0 1px 2px rgba(0,0,0,.04)" };
  const panelHead = (title: string, right?: React.ReactNode) => (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minHeight: 44 }}>
      <span style={{ fontSize: 13, fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase", color: "var(--text2)" }}>{title}</span>
      {right}
    </div>
  );
  const smallBtn: React.CSSProperties = { ...btn, minHeight: 34, padding: "4px 12px", fontSize: 13 };
  const attentionCount = queue ? Math.max(0, queue.total - (queue.transactions.length - queueRows.length)) : 0;
  const weekday = today ? new Date(today + "T12:00:00").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" }) : "";
  const pace = mtd && mtd.usual ? mtd.spent / mtd.usual : null;
  const barMax = mtd ? Math.max(mtd.spent, mtd.usual || 0, 1) : 1;
  const latestTitle = latest.day === today ? "Logged today" : latest.day === addDays(today, -1) ? "Logged yesterday" : latest.day ? "Logged " + prettyDate(latest.day) : "Latest activity";

  return (
    <div data-screen="snapshot" style={{ ...pageStyle, gap: 14 }}>
      {header}
      <Banner text={prefsErr} />
      <Banner text={queueError} />
      <Banner text={actions.error} />
      <ActionNotices actions={actions} />
      {actions.dismissedId && <button type="button" style={linkBtn} disabled={actions.busy} onClick={actions.undo}>Undo dismissal</button>}

      {/* 1. The month so far */}
      {mtd ? (
        <section aria-label="This month so far" style={{ borderRadius: 20, padding: "16px 16px 14px", background: "linear-gradient(160deg, var(--accent-subtle), var(--bg) 85%)", border: "1px solid var(--hairline)" }}>
          <div style={{ fontSize: 13, color: "var(--text2)" }}>{weekday}</div>
          <div style={{ fontSize: 13, color: "var(--text2)", marginTop: 10 }}>Spent in {monthLabel(mtd.month).split(" ")[0]} so far</div>
          <div style={{ fontSize: 38, lineHeight: "44px", fontWeight: 750, letterSpacing: "-.02em", fontVariantNumeric: "tabular-nums" }}>{usd(mtd.spent)}</div>
          {mtd.usual !== null && mtd.usual > 0 ? (
            <>
              <div aria-hidden="true" style={{ position: "relative", height: 8, borderRadius: 4, background: "var(--hairline)", margin: "12px 0 6px" }}>
                <div style={{ width: Math.min(100, (mtd.spent / barMax) * 100) + "%", height: "100%", borderRadius: 4, background: pace !== null && pace > 1.1 ? "var(--danger)" : "var(--accent)" }} />
                <div title="Usual by today" style={{ position: "absolute", top: -4, left: "calc(" + Math.min(100, (mtd.usual / barMax) * 100) + "% - 1px)", width: 2, height: 16, borderRadius: 1, background: "var(--text)" }} />
              </div>
              <div style={{ fontSize: 13, color: "var(--text2)" }}>
                {Math.abs(mtd.spent - mtd.usual) < 1 ? "Right at" : usd(Math.abs(mtd.spent - mtd.usual)) + (mtd.spent > mtd.usual ? " more than" : " less than")} a usual month by the {ordinal(mtd.day)} ({usd(mtd.usual)})
              </div>
            </>
          ) : null}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginTop: 14 }}>
            <div style={{ background: "var(--bg)", border: "1px solid var(--hairline)", borderRadius: 12, padding: "8px 12px" }}>
              <div style={{ fontSize: 12, color: "var(--text2)" }}>Money in</div>
              <div style={{ fontSize: 17, fontWeight: 650, fontVariantNumeric: "tabular-nums", color: "var(--success)" }}>{usd(mtd.income)}</div>
            </div>
            <div style={{ background: "var(--bg)", border: "1px solid var(--hairline)", borderRadius: 12, padding: "8px 12px" }}>
              <div style={{ fontSize: 12, color: "var(--text2)" }}>Net</div>
              <div style={{ fontSize: 17, fontWeight: 650, fontVariantNumeric: "tabular-nums", color: mtd.net < 0 ? "var(--danger)" : "var(--text)" }}>{(mtd.net < 0 ? "−" : "+") + usd(Math.abs(mtd.net))}</div>
            </div>
          </div>
        </section>
      ) : null}

      {/* 2. Anything unusual (only when there is something) */}
      {flags.length ? (
        <section aria-label="Things to look at" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div role="status" style={{ fontSize: 13, fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase", color: "var(--danger)", padding: "0 2px" }}>{flags.length === 1 ? "1 thing to look at" : flags.length + " things to look at"}</div>
          {flags.map((f) => (
            <div key={f.id} style={{ ...panel, padding: "12px 14px", borderLeft: "4px solid var(--danger)", display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ fontSize: 15, lineHeight: "21px", fontWeight: 600 }}>{f.reason}</div>
              {f.it ? alertRow(f.it) : null}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" onClick={() => savePrefs({ ...prefs, dismissed: [...prefs.dismissed, f.id] })} style={smallBtn}>Got it</button>
                {f.allowNormal ? <button type="button" onClick={() => savePrefs({ ...prefs, normal: [...prefs.normal, f.rule + ":" + (f.mer || "")], dismissed: [...prefs.dismissed, f.id] })} style={{ ...linkBtn, fontSize: 13 }}>This is normal, don't flag again</button> : null}
              </div>
            </div>
          ))}
        </section>
      ) : null}

      {/* 3. Needs attention */}
      {queue && (attentionCount > 0 || queueRows.length > 0) ? (
        <section aria-label="Needs attention" style={panel}>
          {panelHead("Needs attention", <a href={apiBase() + "/transactions?attention=1"} style={{ display: "inline-flex", alignItems: "center", gap: 6, textDecoration: "none", color: "var(--accent)", fontSize: 14, fontWeight: 600 }}>
            <span style={{ minWidth: 22, height: 22, padding: "0 7px", borderRadius: 11, background: "var(--accent)", color: "var(--on-accent)", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 700 }}>{attentionCount}</span>
            See all ›
          </a>)}
          {(queueRows.some(keepable) || (queueRows.length > 0 && actions.unsuggested(queueRows).length > 0)) ? (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 4 }}>
              {queueRows.some(keepable) ? <button type="button" style={smallBtn} disabled={actions.busy} onClick={() => actions.confirmAi(queueRows.filter(keepable).map((tx) => tx.transaction_id))}>Keep all {queueRows.filter(keepable).length}</button> : null}
              {queueRows.length > 0 && actions.unsuggested(queueRows).length > 0 ? <button type="button" style={smallBtn} disabled={actions.suggesting} onClick={() => actions.suggest(queueRows)}>{actions.suggesting ? "Getting suggestions…" : "Suggest categories"}</button> : null}
            </div>
          ) : null}
          {queueRows.map((tx, i) => (
            <TransactionRow key={tx.transaction_id} tx={tx}
              account={tx.account_id ? acctName(tx.account_id) : tx.account_name}
              categories={data?.categories || []} detail={prettyDate(tx.date)} actions={actions} attention lastOfDay={i === queueRows.length - 1} />
          ))}
        </section>
      ) : queue ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: 14, background: "var(--surface)", fontSize: 14 }}>
          <span aria-hidden="true" style={{ width: 22, height: 22, borderRadius: 11, background: "var(--success)", color: "var(--bg)", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 800, flex: "0 0 auto" }}>✓</span>
          <span>Everything is filed.</span>
        </div>
      ) : null}

      {/* 4. Latest activity (Logged today) */}
      <section aria-label={latestTitle} style={panel}>
        {panelHead(latestTitle + (recentRows.length ? " · " + recentRows.length : ""), <a href={apiBase() + "/transactions"} style={{ textDecoration: "none", color: "var(--accent)", fontSize: 14, fontWeight: 600 }}>All ›</a>)}
        <div>{recentRows.length ? recentRows.map((it, index) => {
          const prev = recentRows[index - 1];
          const next = recentRows[index + 1];
          const newDay = !prev || prev.d !== it.d;
          const lastOfDay = !next || next.d !== it.d;
          const daily = dayTotals.get(it.d) || 0;
          return (
            <div key={it.id}>
              {newDay ? <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, color: "var(--text2)", padding: "8px 2px 2px", fontSize: 12, fontWeight: 650, letterSpacing: ".02em", borderTop: index === 0 ? 0 : "1px solid var(--hairline)", marginTop: index === 0 ? 0 : 4 }}>
                <span>{new Date(it.d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}</span>
                <span style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{daily > 0 ? "−" : daily < 0 ? "+" : ""}{usd(Math.abs(daily))}</span>
              </div> : null}
              {row(it, lastOfDay)}
            </div>
          );
        }) : <Empty text={latest.rows.length ? "No other recent transactions." : "Nothing synced yet."} />}</div>
      </section>

      {/* 5. Trips: only one that is on now, just ahead, or just ended */}
      {liveTrips.length ? (
        <section aria-label="Trips" style={panel}>
          {panelHead("Trips", <span style={{ fontSize: 12, color: "var(--text2)" }}>Not in monthly spending</span>)}
          <TripsList items={data ? data.items : []} only={liveTrips.map((t) => t.category)} />
        </section>
      ) : null}

      {flags.length === 0 ? (
        <div role="status" style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: 14, background: "var(--surface)", fontSize: 14 }}>
          <span aria-hidden="true" style={{ width: 22, height: 22, borderRadius: 11, background: "var(--success)", color: "var(--bg)", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 800, flex: "0 0 auto" }}>✓</span>
          <span>Nothing unusual since {sincePhrase}.</span>
        </div>
      ) : null}

      <p style={{ ...muted, fontSize: 12, textAlign: "center" }}>Alerts cover charges stored since your last visit. Transfers and card payments are left out.</p>
    </div>
  );
}
