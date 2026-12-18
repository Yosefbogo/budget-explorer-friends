// Trips (Settings -> Trips), each with its spending to date across all months. Trips are left
// out of monthly spending, "usual" and net on Snapshot and Stats (see monthly.ts), so they
// are shown here on their own.
import { apiBase } from "./api";
import { Item, tripTotals } from "./activity";
import { usd } from "./format";
import { CategoryIcon, rowMeta, rowTitle } from "./ui";

const short = (d: string) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "");
const year = (d: string) => d.slice(0, 4);

export function tripRows(items: Item[]) {
  return tripTotals(items).sort((a, b) => b.from.localeCompare(a.from));
}

export default function TripsList(props: { items: Item[]; only?: string[] }) {
  const rows = tripRows(props.items).filter((t) => !props.only || props.only.includes(t.category));
  if (!rows.length) return null;
  return (
    <div>
      {rows.map((t) => (
        <a key={t.category} href={apiBase() + "/transactions?category=" + encodeURIComponent(t.category)}
          style={{ display: "flex", alignItems: "center", gap: 12, minHeight: 56, padding: "6px 0", borderBottom: "1px solid var(--hairline)", color: "var(--text)", textDecoration: "none" }}>
          <CategoryIcon name={t.category} />
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ ...rowTitle, display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.category}</span>
            <span style={rowMeta}>{short(t.from)} – {short(t.to)}, {year(t.to)}{t.count ? " · " + (t.count === 1 ? "1 charge" : t.count + " charges") : " · nothing yet"}</span>
          </span>
          <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 650, fontSize: 15, whiteSpace: "nowrap", color: t.total < 0 ? "var(--success)" : "var(--text)" }}>{t.total < 0 ? "+" + usd(-t.total) : usd(t.total)}</span>
        </a>
      ))}
    </div>
  );
}
