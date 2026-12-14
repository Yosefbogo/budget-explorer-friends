// Trip Mode's viewer pieces (cf/src/live/TripPage.tsx uses them): the daily chart in the
// header, the slide-up filter sheets and the Stats tab. Modelled on the owner's TravelSpend
// viewer (2026-12-10). The adding-up is in trip_stats.ts; nothing here works money out.
import React from "react";
import { prettyDate, usd } from "./format";
import { BottomSheet } from "./TransactionRow";
import { CategoryIcon, amountStyle, card, categoryColor, muted, rowMeta, rowTitle } from "./ui";
import { StatDay, StatGroup } from "./trip_stats";

const UNSORTED_ICON = "Uncategorized";
const iconName = (key: string, unsorted: string) => (key === unsorted ? UNSORTED_ICON : key);

function shortDay(iso: string): string {
  const d = new Date(iso + "T12:00:00Z");
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

// One bar a day, stacked by subcategory in each one's colour. Tap a day to see only its rows.
export function DayStrip(props: { days: StatDay[]; average: number; selected: string | null; unsorted: string; today: string; onPick: (date: string | null) => void }) {
  const { days } = props;
  if (!days.length) return null;
  const max = Math.max(1, ...days.map((d) => d.total));
  const mid = days[Math.floor((days.length - 1) / 2)];
  const sel = props.selected ? days.find((d) => d.date === props.selected) : null;
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 13, color: "var(--text2)" }}>
        <span>Spending per day</span>
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{sel ? <>{prettyDate(sel.date)} · <strong style={{ color: "var(--text)" }}>{usd(sel.total)}</strong></> : "Tap a day to filter"}</span>
      </div>
      <div role="group" aria-label="Spending per day" style={{ position: "relative", display: "flex", alignItems: "flex-end", gap: days.length > 45 ? 1 : 2, height: 96 }}>
        {days.map((d) => {
          const on = props.selected === d.date;
          const future = d.inTrip && d.date > props.today;
          return (
            <button key={d.date} type="button" aria-pressed={on} aria-label={prettyDate(d.date) + ": " + usd(d.total)}
              onClick={() => props.onPick(on ? null : d.date)}
              style={{ flex: "1 1 0", minWidth: 0, height: "100%", padding: 0, border: 0, borderRadius: 3, cursor: "pointer",
                display: "flex", flexDirection: "column-reverse", justifyContent: "flex-start", overflow: "hidden",
                background: on ? "var(--accent-subtle)" : future ? "var(--surface)" : "transparent",
                opacity: props.selected && !on ? 0.45 : d.inTrip ? 1 : 0.5, outlineOffset: 1 }}>
              {d.parts.filter((p) => p.usd > 0).map((p) => (
                <span key={p.key} style={{ display: "block", width: "100%", flex: "0 0 auto", height: (p.usd / max) * 100 + "%", background: categoryColor(iconName(p.key, props.unsorted)) }} />
              ))}
            </button>
          );
        })}
        {props.average > 0 ? (
          <div aria-hidden="true" style={{ position: "absolute", left: 0, right: 0, bottom: Math.min(100, (props.average / max) * 100) + "%", borderTop: "1.5px dashed var(--text2)", pointerEvents: "none" }}>
            <span style={{ position: "absolute", right: 0, bottom: 2, fontSize: 11, fontWeight: 600, color: "var(--text2)", background: "var(--bg)", padding: "0 4px", borderRadius: 4 }}>avg {usd(props.average)}</span>
          </div>
        ) : null}
      </div>
      <div aria-hidden="true" style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "var(--text2)" }}>
        <span>{shortDay(days[0].date)}</span>
        {days.length > 2 ? <span>{shortDay(mid.date)}</span> : null}
        <span>{shortDay(days[days.length - 1].date)}</span>
      </div>
    </div>
  );
}

// A rounded filter button. Coloured when a filter is on.
export function FilterPill(props: { label: string; on: boolean; onClick: () => void }) {
  return (
    <button type="button" aria-haspopup="dialog" onClick={props.onClick}
      style={{ flex: "0 0 auto", display: "inline-flex", alignItems: "center", gap: 2, minHeight: 38, padding: "0 8px 0 14px", border: 0, borderRadius: 999, cursor: "pointer",
        background: props.on ? "var(--accent)" : "var(--surface)", color: props.on ? "var(--on-accent)" : "var(--text)", font: "600 14px var(--font)", whiteSpace: "nowrap" }}>
      {props.label}
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6" /></svg>
    </button>
  );
}

export type PickOption = { value: string; label: string; icon: React.ReactNode; sub?: string; amount?: string };

// The slide-up list behind a filter pill: each choice with its count and total, a tick on the current one.
export function PickSheet(props: { title: string; options: PickOption[]; current: string; onPick: (value: string) => void; onClose: () => void; footer?: React.ReactNode }) {
  return (
    <BottomSheet title={props.title} onClose={props.onClose}>
      <div role="listbox" aria-label={props.title} style={{ display: "grid", gap: 2, paddingBottom: 12 }}>
        {props.options.map((o) => {
          const on = o.value === props.current;
          return (
            <button key={o.value || "(all)"} type="button" role="option" aria-selected={on} onClick={() => props.onPick(o.value)}
              style={{ display: "flex", alignItems: "center", gap: 12, minHeight: 56, padding: "6px 8px", border: 0, borderRadius: 12, cursor: "pointer", textAlign: "left",
                background: on ? "var(--accent-subtle)" : "transparent", color: "var(--text)", font: "inherit" }}>
              {o.icon}
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ ...rowTitle, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{o.label}</span>
                {o.sub ? <span style={rowMeta}>{o.sub}</span> : null}
              </span>
              {o.amount ? <span style={amountStyle}>{o.amount}</span> : null}
              <span aria-hidden="true" style={{ width: 22, flex: "0 0 22px", color: "var(--accent)", fontWeight: 800, textAlign: "center" }}>{on ? "✓" : ""}</span>
            </button>
          );
        })}
        {props.footer}
      </div>
    </BottomSheet>
  );
}

export function PlainIcon(props: { text: string }) {
  return (
    <span aria-hidden="true" style={{ width: 38, height: 38, flex: "0 0 38px", borderRadius: 13, background: "var(--surface)", color: "var(--text)", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 15, fontWeight: 700 }}>{props.text}</span>
  );
}

function Bars(props: { rows: { key: string; label: string; icon: React.ReactNode; usd: number; sub: string; color: string; onPick: () => void }[]; total: number }) {
  return (
    <div style={{ display: "grid" }}>
      {props.rows.map((r) => (
        <button key={r.key} type="button" onClick={r.onPick}
          style={{ display: "flex", alignItems: "center", gap: 12, minHeight: 56, padding: "6px 2px", border: 0, background: "transparent", color: "var(--text)", font: "inherit", textAlign: "left", cursor: "pointer" }}>
          {r.icon}
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span style={{ ...rowTitle, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{r.label}</span>
              <span style={amountStyle}>{usd(r.usd)}</span>
            </span>
            <span style={{ display: "block", height: 6, borderRadius: 6, background: "var(--surface)", margin: "5px 0 3px", overflow: "hidden" }}>
              <span style={{ display: "block", height: "100%", width: Math.max(0, Math.min(100, props.total > 0 ? (r.usd / props.total) * 100 : 0)) + "%", background: r.color, borderRadius: 6 }} />
            </span>
            <span style={rowMeta}>{r.sub}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

function Tile(props: { value: string; label: string }) {
  return (
    <div style={{ ...card, padding: 12, minWidth: 0 }}>
      <div style={{ fontSize: 20, fontWeight: 750, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{props.value}</div>
      <div style={muted}>{props.label}</div>
    </div>
  );
}

function Block(props: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ display: "grid", gap: 2 }}>
      <h2 style={{ margin: "6px 0 2px", fontSize: 17 }}>{props.title}</h2>
      {props.children}
    </section>
  );
}

// The Stats tab: tiles, by subcategory, cash or card, priciest days and the biggest spends.
// Tapping a line filters the transaction list to it.
export function TripStatsTab<T extends { id: string; kind: string; usd: number | null; date: string | null; category: string }>(props: {
  subs: StatGroup[]; kinds: StatGroup[]; days: StatDay[]; average: number; top: T[]; count: number; unsorted: string;
  title: (e: T) => string;
  onSub: (key: string) => void; onKind: (key: string) => void; onDay: (date: string) => void; onOpen: (e: T) => void;
}) {
  const total = props.subs.reduce((t, g) => t + g.usd, 0);
  const priciest = props.days.filter((d) => d.total > 0).sort((a, b) => b.total - a.total).slice(0, 6);
  const pct = (v: number) => (total > 0 ? Math.round((v / total) * 1000) / 10 + "%" : "");
  if (!props.count) return <p style={{ ...muted, padding: "24px 0", textAlign: "center" }}>No spending on this trip yet.</p>;
  return (
    <div style={{ display: "grid", gap: 14, paddingBottom: 80 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(9em, 1fr))", gap: 8 }}>
        <Tile value={usd(total)} label={"spent in " + props.count + (props.count === 1 ? " expense" : " expenses")} />
        <Tile value={usd(props.average)} label="a day" />
        {priciest[0] ? <Tile value={usd(priciest[0].total)} label={"priciest day, " + shortDay(priciest[0].date)} /> : null}
        <Tile value={usd(props.count ? total / props.count : 0)} label="average expense" />
      </div>
      <Block title="By subcategory">
        <Bars total={props.subs[0]?.usd || 0} rows={props.subs.map((g) => ({
          key: g.key, label: g.key, icon: <CategoryIcon name={iconName(g.key, props.unsorted)} size={38} />, usd: g.usd,
          sub: pct(g.usd) + " · " + g.count + (g.count === 1 ? " expense" : " expenses"), color: categoryColor(iconName(g.key, props.unsorted)), onPick: () => props.onSub(g.key),
        }))} />
      </Block>
      <Block title="Cash or card">
        <Bars total={props.kinds[0]?.usd || 0} rows={props.kinds.map((g) => ({
          key: g.key, label: g.key === "card" ? "Card" : "Cash", icon: <PlainIcon text={g.key === "card" ? "💳" : "💵"} />, usd: g.usd,
          sub: pct(g.usd) + " · " + g.count + (g.count === 1 ? " expense" : " expenses"), color: g.key === "card" ? "var(--dv0)" : "var(--dv1)", onPick: () => props.onKind(g.key),
        }))} />
      </Block>
      {priciest.length ? (
        <Block title="Priciest days">
          {priciest.map((d) => (
            <button key={d.date} type="button" onClick={() => props.onDay(d.date)}
              style={{ display: "flex", alignItems: "center", gap: 12, minHeight: 52, padding: "6px 2px", border: 0, background: "transparent", color: "var(--text)", font: "inherit", textAlign: "left", cursor: "pointer" }}>
              <PlainIcon text={String(Number(d.date.slice(8, 10)))} />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span style={rowTitle}>{prettyDate(d.date)}</span>
                  <span style={amountStyle}>{usd(d.total)}</span>
                </span>
                <span style={{ display: "flex", height: 6, borderRadius: 6, background: "var(--surface)", marginTop: 5, overflow: "hidden" }}>
                  {d.parts.filter((p) => p.usd > 0).map((p) => (
                    <span key={p.key} style={{ display: "block", height: "100%", width: (p.usd / priciest[0].total) * 100 + "%", background: categoryColor(iconName(p.key, props.unsorted)) }} />
                  ))}
                </span>
              </span>
            </button>
          ))}
        </Block>
      ) : null}
      {props.top.length ? (
        <Block title="Biggest expenses">
          {props.top.map((e) => (
            <button key={e.kind + ":" + e.id} type="button" onClick={() => props.onOpen(e)}
              style={{ display: "flex", alignItems: "center", gap: 12, minHeight: 56, padding: "6px 2px", border: 0, background: "transparent", color: "var(--text)", font: "inherit", textAlign: "left", cursor: "pointer" }}>
              <CategoryIcon name={iconName(e.category || props.unsorted, props.unsorted)} size={38} />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ ...rowTitle, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{props.title(e)}</span>
                <span style={rowMeta}>{(e.kind === "card" ? "Card" : "Cash") + " · " + (e.category || props.unsorted) + (e.date ? " · " + prettyDate(e.date) : "")}</span>
              </span>
              <span style={amountStyle}>{usd(Number(e.usd) || 0)}</span>
            </button>
          ))}
        </Block>
      ) : null}
    </div>
  );
}

// Expenses / Stats switch under the header.
export function TabSwitch(props: { tab: "list" | "stats"; onTab: (t: "list" | "stats") => void }) {
  const one = (t: "list" | "stats", label: string) => (
    <button type="button" role="tab" aria-selected={props.tab === t} onClick={() => props.onTab(t)}
      style={{ flex: 1, minHeight: 38, border: 0, borderRadius: 999, cursor: "pointer", font: (props.tab === t ? "650 " : "500 ") + "14px var(--font)",
        background: props.tab === t ? "var(--bg)" : "transparent", color: "var(--text)", boxShadow: props.tab === t ? "0 1px 3px rgba(0,0,0,.18)" : "none" }}>{label}</button>
  );
  return (
    <div role="tablist" aria-label="Trip view" style={{ display: "flex", gap: 2, padding: 3, borderRadius: 999, background: "var(--surface)" }}>
      {one("list", "Expenses")}{one("stats", "Stats")}
    </div>
  );
}
