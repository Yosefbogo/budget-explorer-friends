// Categories (More -> Categories), redesigned 2026-11-30: grouped list with icons, sort chips,
// and a bottom sheet per category (see its charges, rename, merge or delete). All months.
import { useEffect, useState } from "react";
import { api, apiBase, explain } from "./api";
import { usd } from "./format";
import { BottomSheet, CategoryField } from "./TransactionRow";
import { Banner, Cat, CategoryIcon, Loading, PageHeader, btn, chip, chipRow, dangerBtn, field, linkBtn, muted, pageStyle, primary, rowMeta, rowTitle } from "./ui";

type Category = { name: string; count: number; total: number; protected: boolean; internal: boolean };
type Sort = "name" | "count" | "total";
const endpoint = "/api/books/categories";
// The one built-in category that can be retired into Income (owner's decision 2026-11-29).
const RETIRABLE = "To savings – outside budget";
const sectionTitle: React.CSSProperties = { fontSize: 12, fontWeight: 700, letterSpacing: ".05em", textTransform: "uppercase", color: "var(--text2)", margin: "18px 0 4px" };

export default function CategoriesPage() {
  const [rows, setRows] = useState<Category[]>([]);
  const [meta, setMeta] = useState<Cat[]>([]);
  const [ready, setReady] = useState(false);
  const [sort, setSort] = useState<Sort>("total");
  const [open, setOpen] = useState<Category | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const refresh = async () => {
    const [ledger, m] = await Promise.all([api(endpoint), api("/api/books/meta").catch(() => ({ categories: [] }))]);
    setRows(ledger.categories);
    setMeta(m.categories || []);
    setReady(true);
  };
  useEffect(() => { refresh().catch((e) => setError(explain(e))); }, []);

  const isIncome = (c: Category) => !!meta.find((m) => m.name === c.name && m.income) || c.name === "Income";
  const order = (list: Category[]) => [...list].sort((a, b) => {
    const d = sort === "count" ? b.count - a.count : sort === "total" ? Math.abs(b.total) - Math.abs(a.total) : 0;
    return d || a.name.localeCompare(b.name);
  });
  const spending = order(rows.filter((c) => !c.internal && !isIncome(c)));
  const income = order(rows.filter((c) => !c.internal && isIncome(c)));
  const transfers = order(rows.filter((c) => c.internal));
  const spendNames = spending.map((c) => c.name);

  const row = (c: Category) => {
    const moneyIn = c.total < 0;
    return (
      <button key={c.name} type="button" onClick={() => { setOpen(c); setDone(""); setError(""); }}
        style={{ display: "flex", alignItems: "center", gap: 12, width: "100%", minHeight: 56, padding: "6px 2px", border: 0, borderBottom: "1px solid var(--hairline)", background: "transparent", color: "var(--text)", font: "inherit", textAlign: "left", cursor: "pointer" }}>
        <CategoryIcon name={c.name} />
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ ...rowTitle, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.name}</span>
          <span style={rowMeta}>{c.count === 0 ? "No transactions" : c.count === 1 ? "1 transaction" : c.count + " transactions"}</span>
        </span>
        {c.internal ? null : <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600, fontSize: 15, whiteSpace: "nowrap", color: moneyIn ? "var(--success)" : "var(--text)" }}>{moneyIn ? "+" : ""}{usd(Math.abs(c.total))}</span>}
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text2)" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
      </button>
    );
  };

  return (
    <div style={pageStyle}>
      <PageHeader title="Categories" sub="All months. Tap a category to see its charges, rename it, or merge it." />
      <Banner text={error} />
      <Banner text={done} tone="quiet" />
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <div style={{ ...chipRow, flex: 1 }} role="group" aria-label="Sort">
          {([["total", "Biggest"], ["count", "Most used"], ["name", "A–Z"]] as [Sort, string][]).map(([v, label]) => (
            <button key={v} type="button" aria-pressed={sort === v} onClick={() => setSort(v)} style={{ ...chip(sort === v), flex: "0 0 auto" }}>{label}</button>
          ))}
        </div>
        <button type="button" aria-label="Add category" onClick={() => { setAdding(true); setError(""); }}
          style={{ width: 44, height: 44, flex: "0 0 auto", borderRadius: 22, border: 0, background: "var(--accent)", color: "var(--on-accent)", fontSize: 26, lineHeight: "44px", cursor: "pointer" }}>+</button>
      </div>
      {!ready && !error ? <Loading /> : null}
      {ready ? <div>
        <div style={sectionTitle}>Spending</div>
        {spending.length ? spending.map(row) : <p style={muted}>No spending categories yet.</p>}
        {income.length ? <><div style={sectionTitle}>Income</div>{income.map(row)}</> : null}
        {transfers.length ? <><div style={sectionTitle}>Transfers · never counted in totals</div>{transfers.map(row)}</> : null}
      </div> : null}
      {open ? <CategorySheet c={open} spendNames={spendNames} onClose={() => setOpen(null)}
        onDone={async (message) => { setOpen(null); setDone(message); try { await refresh(); } catch (e) { setError(explain(e)); } }} /> : null}
      {adding ? <AddSheet onClose={() => setAdding(false)} onDone={async (name) => { setAdding(false); setDone("Added " + name + "."); try { await refresh(); } catch (e) { setError(explain(e)); } }} /> : null}
    </div>
  );
}

function AddSheet(props: { onClose: () => void; onDone: (name: string) => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true); setError("");
    try { await api(endpoint, { action: "add", target: n }); props.onDone(n); } catch (e) { setError(explain(e)); setBusy(false); }
  };
  return (
    <BottomSheet title="New category" onClose={props.onClose}>
      <form onSubmit={(e) => { e.preventDefault(); save(); }} style={{ display: "grid", gap: 10, paddingBottom: 8 }}>
        <input aria-label="Category name" placeholder="Category name" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} style={field} />
        <Banner text={error} />
        <button type="submit" style={primary} disabled={busy || !name.trim()}>{busy ? "Adding…" : "Add category"}</button>
      </form>
    </BottomSheet>
  );
}

function CategorySheet(props: { c: Category; spendNames: string[]; onClose: () => void; onDone: (message: string) => void }) {
  const { c } = props;
  const [mode, setMode] = useState<"" | "rename" | "merge" | "retire">("");
  const [name, setName] = useState(c.name);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (body: Record<string, unknown>, message: string) => {
    setBusy(true); setError("");
    try { const r = await api(endpoint, body); props.onDone(typeof message === "string" ? message : ""); return r; } catch (e) { setError(explain(e)); setBusy(false); return null; }
  };
  const rename = async () => {
    const n = name.trim();
    if (!n || n === c.name) return setMode("");
    setBusy(true); setError("");
    try { await api(endpoint, { action: "rename", source: c.name, target: n }); props.onDone("Renamed to " + n + "."); }
    catch (e) {
      if ((e as Error).message === "category-exists") { setTarget(n); setMode("merge"); setError(""); }
      else setError(explain(e));
      setBusy(false);
    }
  };
  const moneyIn = c.total < 0;
  return (
    <BottomSheet title={c.name} onClose={props.onClose}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12 }}>
        <CategoryIcon name={c.name} size={40} />
        <div style={{ flex: 1 }}>
          {c.internal ? <span style={muted}>A transfer category: never counted as spending or income.</span>
            : <span style={{ fontSize: 22, fontWeight: 700, fontVariantNumeric: "tabular-nums", color: moneyIn ? "var(--success)" : "var(--text)" }}>{moneyIn ? "+" : ""}{usd(Math.abs(c.total))}</span>}
          <span style={rowMeta}>{c.count === 1 ? "1 transaction" : c.count + " transactions"}, all months</span>
        </div>
      </div>
      <a href={apiBase() + "/transactions?category=" + encodeURIComponent(c.name)} style={{ ...btn, display: "flex", alignItems: "center", justifyContent: "center", textDecoration: "none", width: "100%", boxSizing: "border-box" }}>See transactions</a>

      {c.name === RETIRABLE ? (
        <div style={{ display: "grid", gap: 8, marginTop: 16 }}>
          <span style={{ fontSize: 14 }}>Delete it: money that came in under it becomes <b>Income</b> (your income goes up by that much), and money that went out waits in Needs attention for you.</span>
          <button type="button" style={dangerBtn} disabled={busy} onClick={async () => {
            setBusy(true); setError("");
            try {
              const r = await api(endpoint, { action: "retire-to-income", source: c.name, confirm: true });
              props.onDone((r.to_income === 1 ? "1 charge is" : r.to_income + " charges are") + " now Income." + (r.to_you ? " " + r.to_you + " went to Needs attention." : ""));
            } catch (e) { setError(explain(e)); setBusy(false); }
          }}>Make it Income and delete</button>
        </div>
      ) : c.protected ? (
        <p style={{ ...muted, marginTop: 14 }}>A built-in category: the money rules depend on its name, so it can't be renamed or deleted.</p>
      ) : (
        <div style={{ marginTop: 16, display: "grid", gap: 10 }}>
          {mode === "" ? (
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" style={{ ...btn, flex: 1 }} onClick={() => { setMode("rename"); setName(c.name); }}>Rename</button>
              <button type="button" style={{ ...btn, flex: 1 }} onClick={() => { setMode("merge"); setTarget(""); }}>Merge or delete</button>
            </div>
          ) : null}
          {mode === "rename" ? (
            <form onSubmit={(e) => { e.preventDefault(); rename(); }} style={{ display: "grid", gap: 8 }}>
              <input aria-label="New name" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} style={field} />
              <div style={{ display: "flex", gap: 8 }}>
                <button type="submit" style={{ ...primary, flex: 1 }} disabled={busy || !name.trim()}>Save name</button>
                <button type="button" style={linkBtn} onClick={() => setMode("")}>Cancel</button>
              </div>
            </form>
          ) : null}
          {mode === "merge" ? (
            <div style={{ display: "grid", gap: 8 }}>
              <span style={{ fontSize: 14 }}>Move its {c.count === 1 ? "transaction" : c.count + " transactions"}, rules and budgets into another category, then delete “{c.name}”.</span>
              <CategoryField label="Move into" placeholder="Choose a category" categories={props.spendNames.filter((n) => n !== c.name)} value={target} onChange={setTarget} />
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" style={{ ...dangerBtn, flex: 1 }} disabled={busy || !target}
                  onClick={() => run({ action: "merge", source: c.name, target, confirm: true }, "Moved into " + target + " and deleted " + c.name + ".")}>Move and delete</button>
                <button type="button" style={linkBtn} onClick={() => setMode("")}>Cancel</button>
              </div>
            </div>
          ) : null}
        </div>
      )}
      <Banner text={error} />
      <div style={{ height: 8 }} />
    </BottomSheet>
  );
}
