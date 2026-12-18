// Net Worth: assets minus what you owe, from the balances Plaid reports for linked
// accounts (budget-bot caches them on every sync and keeps one per day). Ported from
// the old dashboard's Net Worth tab.
import { useEffect, useState } from "react";
import { PrivateAmount } from "./PrivateAmount";
import { api, explain } from "./api";
import { START_DATE, START_LABEL } from "./config";
import { MISSING_ACCOUNT_BADGE, accountDisplayName, maskLabel, prettyDate, usd } from "./format";
import { ACCENT, Banner, Icon, Loading, Section, card, chip, listRow, muted, pageStyle, rowMeta, rowTitle, statLabel } from "./ui";

type NwAccount = { account_id: string; name: string; mask: string; nickname: string; institution: string; status?: string; group: "cash" | "investment" | "credit" | "loan"; side: "asset" | "liability"; balance: number | null; fetched_at: string | null };
type NwPoint = { date: string; net: number; assets: number; liabilities: number };
type NwData = { current: { assets: number; liabilities: number; net: number; incomplete: boolean; as_of: string | null; accounts: NwAccount[] }; history: NwPoint[]; has_history_table: boolean; has_balances_table: boolean };

const GROUPS: [NwAccount["group"], string][] = [["cash", "Cash"], ["investment", "Investments"], ["credit", "Credit cards"], ["loan", "Loans"]];
const signedUsd = (n: number) => (n < 0 ? "−" : "") + usd(n);

function Chart(props: { points: NwPoint[] }) {
  const pts = props.points;
  if (!pts.length) return <p style={muted}>No daily balances saved yet. One is saved on every bank sync, so the chart fills in day by day.</p>;
  const W = 340, H = 150, PL = 8, PR = 8, PT = 16, PB = 24;
  const ys = pts.map((p) => p.net);
  const min = Math.min(...ys), max = Math.max(...ys), span = max - min;
  const lo = span === 0 ? min - Math.max(1, Math.abs(min) * 0.05) : min - span * 0.1;
  const hi = span === 0 ? max + Math.max(1, Math.abs(max) * 0.05) : max + span * 0.1;
  const x = (i: number) => PL + (pts.length === 1 ? (W - PL - PR) / 2 : (i / (pts.length - 1)) * (W - PL - PR));
  const y = (v: number) => PT + (1 - (v - lo) / (hi - lo)) * (H - PT - PB);
  const d = pts.map((p, i) => (i ? "L" : "M") + x(i).toFixed(1) + " " + y(p.net).toFixed(1)).join(" ");
  const first = pts[0], last = pts[pts.length - 1];
  return (
    <svg viewBox={"0 0 " + W + " " + H} width="100%" style={{ display: "block", maxWidth: 560 }} role="img" aria-label={"Net worth from " + prettyDate(first.date) + " (" + signedUsd(first.net) + ") to " + prettyDate(last.date) + " (" + signedUsd(last.net) + ")"}>
      <path d={d} fill="none" stroke={ACCENT} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" />
      {pts.length <= 60 ? pts.map((p, i) => <circle key={p.date} cx={x(i)} cy={y(p.net)} r={pts.length === 1 ? 5 : 3} fill={ACCENT} />) : null}
      <text x={PL} y={H - 6} fontSize={11} fill="var(--text2)">{prettyDate(first.date)}</text>
      {pts.length > 1 ? <text x={W - PR} y={H - 6} fontSize={11} fill="var(--text2)" textAnchor="end">{prettyDate(last.date)}</text> : null}
    </svg>
  );
}

// inline: Settings' own Net worth row already is the "show" step, so no second toggle there.
export default function NetWorthPage(props: { inline?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  if (props.inline) return <NetWorthDetails expanded={true} />;
  return (
    <section aria-labelledby="networth-toggle" style={{ ...pageStyle, gap: expanded ? 8 : 0, paddingTop: 0 }}>
      <h2 style={{ margin: 0 }}>
        <button id="networth-toggle" type="button" aria-expanded={expanded} aria-controls="networth-details"
          style={{ display: "inline-flex", alignItems: "center", gap: 7, minHeight: 44, padding: "0 4px", border: 0, background: "transparent", color: "var(--text2)", font: "inherit", fontSize: 14, fontWeight: 600, cursor: "pointer" }}
          onClick={() => setExpanded((open) => !open)}>
          <Icon size={16}><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="2.5" /></Icon>
          {expanded ? "Hide net worth" : "Show net worth"}
        </button>
      </h2>
      <div id="networth-details" hidden={!expanded}>
        <NetWorthDetails expanded={expanded} />
      </div>
    </section>
  );
}

function NetWorthDetails({ expanded }: { expanded: boolean }) {
  const [data, setData] = useState<NwData | null>(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [allHistory, setAllHistory] = useState(false);
  const [netShown, setNetShown] = useState(false);
  useEffect(() => { if (!expanded) setNetShown(false); }, [expanded]);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const onChange = () => setRefresh((n) => n + 1);
    window.addEventListener("bx-books-changed", onChange);
    return () => window.removeEventListener("bx-books-changed", onChange);
  }, []);
  useEffect(() => {
    let cancelled = false;
    setErr(""); setLoading(true);
    api("/api/books/networth" + (allHistory ? "" : "?from=" + START_DATE))
      .then((d) => { if (!cancelled) setData(d); })
      .catch((e) => { if (!cancelled) setErr(explain(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [allHistory, refresh]);
  if (!expanded) return null;
  if (!data) return <div data-screen="networth" style={pageStyle}>{err ? <Banner text={err} /> : <Loading />}</div>;
  const cur = data.current;
  const name = (a: NwAccount) => accountDisplayName(a.name, a.mask, a.nickname);
  const bal = (a: NwAccount) => a.balance === null ? "Unavailable" : a.side === "liability" && a.balance < 0 ? usd(-a.balance) + " credit" : usd(a.balance);
  const first = data.history[0];
  const change = first && data.history.length > 1 ? data.history[data.history.length - 1].net - first.net : null;
  return (
    <div data-screen="networth" style={pageStyle}>
      <Banner text={err} />
      {!data.has_balances_table ? <Banner text="Balances are not in the database yet. Apply budget-bot's database migrations and run Sync now on Banks." /> : null}
      <div>
        <div style={statLabel}>Net worth</div>
        <div style={{ fontSize: 36, lineHeight: 1.1, fontWeight: 700, fontVariantNumeric: "tabular-nums", letterSpacing: "-0.02em", color: netShown && cur.net < 0 ? "var(--danger)" : "var(--text)" }}><PrivateAmount label="net worth" shown={netShown} onToggle={() => setNetShown(!netShown)}>{signedUsd(cur.net)}</PrivateAmount></div>
        <p style={{ ...muted, fontSize: 14, marginTop: 4 }}>
          {cur.as_of ? "Balances as of " + new Date(cur.as_of).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + ". " : ""}
          Only accounts linked on the Banks page are counted.{cur.incomplete ? " Some balances were unavailable, so the total may be incomplete." : ""}
          {netShown && change !== null ? " " + (change >= 0 ? "Up " : "Down ") + usd(Math.abs(change)) + " since " + prettyDate(first.date) + " (linking or removing a bank also moves this)." : ""}
        </p>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        {[["Assets", cur.assets], ["Liabilities", cur.liabilities]].map(([label, n]) => (
          <div key={label as string} style={{ ...card, background: "var(--accent-subtle)" }}>
            <div style={statLabel}>{label}</div>
            <div style={{ fontSize: 21, fontWeight: 700, fontVariantNumeric: "tabular-nums", marginTop: 3 }}>{label === "Assets" ? <PrivateAmount label="total assets">{signedUsd(n as number)}</PrivateAmount> : signedUsd(n as number)}</div>
            {label === "Liabilities" ? <div style={{ ...rowMeta, marginTop: 3 }}>Card credits reduce this total.</div> : null}
          </div>
        ))}
      </div>
      {GROUPS.map(([g, label]) => {
        const rows = cur.accounts.filter((a) => a.group === g).sort((a, b) => (g === "credit" || g === "loan" ? (b.balance ?? -Infinity) - (a.balance ?? -Infinity) : 0) || name(a).localeCompare(name(b)));
        if (!rows.length) return null;
        return (
          <Section key={g} title={label}>
            <div>
              {rows.map((a) => (
                <div key={a.account_id} style={listRow}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <span style={rowTitle}>{name(a)}</span>
                    <span style={rowMeta}>{[maskLabel(a.mask), a.institution].filter(Boolean).join(" · ")}</span>
                    {a.status === "closed" ? <span style={rowMeta}>Closed</span> : null}
                    {a.status === "missing" ? <span style={{ display: "block", marginTop: 2, fontSize: 12, lineHeight: "16px", fontWeight: 650, color: "var(--dv1)", overflowWrap: "anywhere" }}>{MISSING_ACCOUNT_BADGE}</span> : null}
                  </div>
                  <div style={{ fontSize: 15, fontWeight: 600, fontVariantNumeric: "tabular-nums", color: a.balance === null ? "var(--text2)" : a.side === "liability" && (a.balance || 0) < 0 ? "var(--success)" : "var(--text)", fontStyle: a.balance === null ? "italic" : "normal" }}>{a.side === "asset" && a.balance !== null ? <PrivateAmount label={name(a) + " balance"}>{bal(a)}</PrivateAmount> : bal(a)}</div>
                </div>
              ))}
            </div>
          </Section>
        );
      })}
      {netShown && <Section title="Trend" hint="One point per day, from the last bank sync that day. A day with no sync for an account reuses its previous balance."
        actions={<button type="button" aria-pressed={allHistory} disabled={loading} onClick={() => setAllHistory((x) => !x)} style={chip(allHistory)}>{allHistory ? "All history" : START_LABEL}</button>}>
        {loading ? <Loading /> : !data.has_history_table ? <p style={muted}>Daily history starts once budget-bot's migration 0004 is applied.</p> : <Chart points={data.history} />}
      </Section>}
    </div>
  );
}
