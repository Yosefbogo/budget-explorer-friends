// Rules: how budget-bot picks a category for new transactions as they sync.
import { useEffect, useRef, useState } from "react";
import { api, explain } from "./api";
import { maskLabel, usd } from "./format";
import { Banner, Cat, CategoryIcon, Empty, Loading, PageHeader, btn, card, chip, dangerBtn, field, muted, pageStyle, primary, sortCategories } from "./ui";
import { INCOME_SOURCES } from "./config";
import { CategoryField } from "./TransactionRow";

type Rule = {
  id: number;
  priority?: number | null;
  field?: string;
  match_type?: string;
  pattern?: string;
  amount_min?: number | null;
  amount_max?: number | null;
  account_mask?: string;
  category?: string;
  income_source?: string;
};
type Form = { id: number; match_type: string; field: string; pattern: string; category: string; income_source: string; amount_min: string; amount_max: string; account_mask: string; position: "top" | "bottom"; applyExisting: boolean };

// field "" = merchant name or bank text (budget-bot checks both). Plaid often leaves the
// merchant name empty, so this is the default.
const EMPTY: Form = { id: 0, match_type: "contains", field: "", pattern: "", category: "", income_source: "", amount_min: "", amount_max: "", account_mask: "", position: "top", applyExisting: true };
const FIELD_LABELS: Record<string, string> = { "": "Merchant or bank text", merchant_name: "Merchant only", name: "Bank text only" };
const MATCH_LABELS: Record<string, string> = { contains: "contains", exact: "is exactly", prefix: "starts with" };

// Returns [error, number-or-null]. Accepts "25", "25.5", "$25.50", and "-2500" for money in
// (amounts keep the bank's sign: money in is negative). Rejects anything else instead of
// quietly dropping the limit.
function money(raw: string): [string, number | null] {
  const t = raw.trim().replace(/^[−–]/, "-");
  const neg = t.startsWith("-");
  const s = (neg ? t.slice(1) : t).trim().replace(/^\$/, "").replace(/,/g, "");
  if (!s) return ["", null];
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return ["Amounts must be numbers, like 25 or 25.50 (or -2500 for money in).", null];
  return ["", neg ? -Number(s) : Number(s)];
}

function validate(form: Form): string {
  if (!form.pattern.trim()) return "Enter the text the rule should match.";
  if (!form.category) return "Pick a category.";
  const [e1, min] = money(form.amount_min);
  const [e2, max] = money(form.amount_max);
  if (e1 || e2) return e1 || e2;
  if (min != null && max != null && min > max) return "The minimum amount is above the maximum.";
  const mask = form.account_mask.trim();
  if (mask && !/^[A-Za-z0-9]{2,8}$/.test(mask)) return "Account last 4 should be 2 to 8 letters or digits.";
  return "";
}

export default function RulesPage() {
  const [rules, setRules] = useState<Rule[]>([]);
  const [cats, setCats] = useState<Cat[]>([]);
  const [form, setForm] = useState<Form>({ ...EMPTY });
  const [adding, setAdding] = useState(false);
  const [confirmId, setConfirmId] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [warn, setWarn] = useState("");
  const [ready, setReady] = useState(false);
  const [search, setSearch] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const editorRef = useRef<HTMLDivElement | null>(null);

  const load = () => {
    api("/api/books/rules").then((data) => {
      setRules(data.rules || []);
      setCats(data.categories || []);
      setWarn((data.warnings || []).indexOf("rules.priority") >= 0 ? "Reordering needs the rules.priority column in the database." : "");
    }).catch((e) => setErr(explain(e))).finally(() => setReady(true));
  };
  useEffect(load, []);

  const save = async () => {
    const problem = validate(form);
    if (problem) { setErr(problem); return; }
    setErr(""); setMsg(""); setBusy(true);
    const payload = {
      match_type: form.match_type,
      field: form.field || null,
      pattern: form.pattern.trim(),
      category: form.category,
      income_source: form.category === "Income" ? form.income_source.trim() : "",
      amount_min: money(form.amount_min)[1],
      amount_max: money(form.amount_max)[1],
      account_mask: form.account_mask.trim().toUpperCase(),
    };
    try {
      let applied: any = null;
      if (form.id) {
        await api("/api/books/rules/update", { id: form.id, ...payload });
        if (form.applyExisting) applied = await api("/api/books/rules/apply", {});
      } else {
        const res = await api("/api/books/rules/create", { ...payload, position: form.position, apply_existing: form.applyExisting });
        applied = res && res.applied;
      }
      const filed = applied && typeof applied.labeled === "number" ? " Filed " + applied.labeled + " waiting " + (applied.labeled === 1 ? "charge" : "charges") + " from Review." : applied && applied.error ? " Older charges were not filed: " + applied.error : "";
      setMsg((form.id ? "Rule saved." : form.position === "top" ? "Rule added at the top, so it is tried first." : "Rule added at the bottom, so it is tried last.") + filed);
      setForm({ ...EMPTY });
      setAdding(false);
      setExpandedId(null);
      load();
    } catch (e) {
      setErr(explain(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: number) => {
    setErr(""); setMsg("");
    try {
      await api("/api/books/rules/delete", { id });
      setConfirmId(0);
      load();
    } catch (e) {
      setErr(explain(e));
    }
  };

  const move = async (index: number, delta: number) => {
    if (busy) return;
    const next = rules.slice();
    const j = index + delta;
    if (j < 0 || j >= next.length) return;
    [next[index], next[j]] = [next[j], next[index]];
    setRules(next);
    setBusy(true);
    try {
      await api("/api/books/rules/reorder", { ids: next.map((r) => r.id) });
    } catch (e) {
      setErr(explain(e));
      load();
    } finally {
      setBusy(false);
    }
  };

  const editing = adding || !!form.id;
  const set = (p: Partial<Form>) => setForm((f) => ({ ...f, ...p }));
  // Bring the form into view when Edit is tapped further down the list.
  useEffect(() => { if (form.id && editorRef.current) editorRef.current.scrollIntoView({ behavior: "smooth", block: "start" }); }, [form.id]);
  const editor = editing ? (
    <div ref={editorRef} style={{ ...card, display: "flex", flexDirection: "column", gap: 10, scrollMarginTop: 72 }}>
      <strong style={{ fontSize: 17 }}>{form.id ? "Edit rule" : "New rule"}</strong>
      <label style={{ fontSize: 13, color: "var(--text2)" }}>When transaction text</label>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {Object.entries(FIELD_LABELS).map(([id, label]) => (
          <button key={id || "any"} type="button" aria-pressed={form.field === id} onClick={() => set({ field: id })} style={chip(form.field === id)}>{label}</button>
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {["contains", "exact", "prefix"].map((m) => (
          <button key={m} type="button" aria-pressed={form.match_type === m} onClick={() => set({ match_type: m })} style={chip(form.match_type === m)}>{MATCH_LABELS[m]}</button>
        ))}
      </div>
      <input aria-label="Text to match" placeholder="Merchant or text to match" value={form.pattern} onChange={(e) => set({ pattern: e.target.value })} style={field} />
      <label style={{ fontSize: 13, color: "var(--text2)" }}>Assign category</label>
      <CategoryField label="Rule category" placeholder="Choose a category" categories={sortCategories(cats)} value={form.category} onChange={(name) => set({ category: name })} />
      {form.category === "Income" ? <>
        <label style={{ fontSize: 13, color: "var(--text2)" }}>Income source (optional)</label>
        <input aria-label="Rule income source" list="rule-income-sources" placeholder={INCOME_SOURCES.slice(0, 3).join(", ") + "…"} maxLength={120} value={form.income_source} onChange={(e) => set({ income_source: e.target.value })} style={field} />
        <datalist id="rule-income-sources">{INCOME_SOURCES.map((s) => <option key={s} value={s} />)}</datalist>
      </> : null}
      <button type="button" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)} style={{ ...btn, alignSelf: "flex-start" }}>{advanced ? "Hide optional conditions −" : "Optional conditions +"}</button>
      {advanced ? <>
      <div style={{ display: "flex", gap: 8 }}>
        <input aria-label="Minimum amount" inputMode="decimal" placeholder="Min $ (optional)" value={form.amount_min} onChange={(e) => set({ amount_min: e.target.value })} style={field} />
        <input aria-label="Maximum amount" inputMode="decimal" placeholder="Max $ (optional)" value={form.amount_max} onChange={(e) => set({ amount_max: e.target.value })} style={field} />
      </div>
      <p style={muted}>Amount limits apply to money out. For money in, such as a paycheck, use a minus sign: -2500 to -2500 matches a deposit of exactly $2,500.</p>
      <input aria-label="Account last 4" placeholder="Account last 4 (optional)" value={form.account_mask} onChange={(e) => set({ account_mask: e.target.value })} style={field} />
      </> : null}
      <label style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 44, fontSize: 14, cursor: "pointer" }}>
        <input type="checkbox" checked={form.applyExisting} onChange={(e) => set({ applyExisting: e.target.checked })} style={{ width: 19, height: 19 }} />
        Also file charges already waiting in Review
      </label>
      {!form.id ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <span style={muted}>Place it</span>
          <button type="button" aria-pressed={form.position === "top"} onClick={() => set({ position: "top" })} style={chip(form.position === "top")}>At the top (tried first)</button>
          <button type="button" aria-pressed={form.position === "bottom"} onClick={() => set({ position: "bottom" })} style={chip(form.position === "bottom")}>At the bottom</button>
        </div>
      ) : null}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" disabled={busy} onClick={save} style={primary}>{busy ? "Saving…" : "Save rule"}</button>
        <button type="button" onClick={() => { setAdding(false); setForm({ ...EMPTY }); setErr(""); }} style={btn}>Cancel</button>
      </div>
    </div>
  ) : (
    <button type="button" onClick={() => { setAdding(true); setAdvanced(false); setMsg(""); }} style={{ ...primary, alignSelf: "flex-start" }}>+ New rule</button>
  );

  const limit = (r: Rule) => r.amount_min != null && r.amount_min === r.amount_max && r.amount_min < 0
    ? " · deposit of exactly " + usd(Math.abs(r.amount_min))
    : r.amount_min != null || r.amount_max != null
    ? " · " + (r.amount_min != null ? (r.amount_min < 0 ? "−" : "") + usd(Math.abs(r.amount_min)) : usd(0)) + " to " + (r.amount_max != null ? (r.amount_max < 0 ? "−" : "") + usd(Math.abs(r.amount_max)) : "any amount")
    : "";
  return (
    <div data-screen="rules" style={pageStyle}>
      <PageHeader title="Rules" sub="File new charges into a category automatically." />
      <Banner text={err} />
      <Banner text={msg} tone="quiet" />
      <Banner text={warn} tone="quiet" />
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <strong style={{ fontSize: 17 }}>Automatic categorization</strong>
          <span style={{ ...muted, fontSize: 12 }}>{rules.length} rules · First matching rule wins</span>
        </div>
        {!editing ? editor : null}
      </div>
      <input aria-label="Search rules" placeholder="Search merchant, category or account" value={search} onChange={(e) => setSearch(e.target.value)} style={{ ...field, width: "100%", boxSizing: "border-box" }} />
      {editing ? editor : null}
      {editing ? <p style={{ ...muted, fontSize: 12, margin: 0 }}>Rules apply to new charges. Existing manually selected categories are preserved.</p> : null}
      {!ready ? <Loading /> : null}
      {rules.map((r, idx) => {
        if (search && ![r.pattern, r.category, r.account_mask, FIELD_LABELS[r.field || ""]].some((v) => String(v || "").toLowerCase().includes(search.toLowerCase()))) return null;
        const open = expandedId === r.id;
        return <div key={r.id} style={{ ...card, padding: 0, overflow: "hidden" }}>
          <button type="button" aria-expanded={open} onClick={() => setExpandedId(open ? null : r.id)}
            style={{ display: "flex", width: "100%", gap: 10, alignItems: "center", minHeight: 62, padding: "10px 12px", textAlign: "left", border: 0, background: "transparent", color: "inherit", cursor: "pointer" }}>
            <span style={{ fontSize: 12, color: "var(--text2)", minWidth: 21, fontVariantNumeric: "tabular-nums" }}>{idx + 1}</span>
            <CategoryIcon name={r.category || ""} />
            <span style={{ display: "flex", flexDirection: "column", gap: 3, flex: 1, minWidth: 0 }}>
              <strong style={{ fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.pattern}</strong>
              <span style={{ ...muted, fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{MATCH_LABELS[r.match_type || "contains"] || r.match_type} → {r.category || "Uncategorized"}{r.income_source ? " · " + r.income_source : ""}</span>
            </span>
            <span aria-hidden="true" style={{ color: "var(--text2)", fontSize: 17 }}>{open ? "⌃" : "⌄"}</span>
          </button>
          {open ? <div style={{ padding: "0 12px 12px", display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ ...muted, fontSize: 12, paddingLeft: 31 }}>
              Checks: {FIELD_LABELS[r.field === "merchant_name" || r.field === "name" ? r.field : ""]}{limit(r)}{r.account_mask ? " · " + maskLabel(r.account_mask) : ""}
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button type="button" aria-label={"Move " + r.pattern + " up"} disabled={idx === 0 || busy || !!search} onClick={() => move(idx, -1)} style={btn}>↑ Earlier</button>
              <button type="button" aria-label={"Move " + r.pattern + " down"} disabled={idx === rules.length - 1 || busy || !!search} onClick={() => move(idx, 1)} style={btn}>↓ Later</button>
              <button type="button" onClick={() => { setAdding(false); setAdvanced(!!(r.amount_min != null || r.amount_max != null || r.account_mask)); setErr(""); setMsg(""); setForm({ id: r.id, match_type: r.match_type || "contains", field: r.field === "merchant_name" || r.field === "name" ? r.field : "", pattern: r.pattern || "", category: r.category || "", income_source: r.income_source || "", amount_min: r.amount_min == null ? "" : String(r.amount_min), amount_max: r.amount_max == null ? "" : String(r.amount_max), account_mask: r.account_mask || "", position: "top", applyExisting: false }); }} style={btn}>Edit</button>
              {confirmId === r.id ? <>
                <button type="button" onClick={() => remove(r.id)} style={dangerBtn}>Confirm delete</button>
                <button type="button" onClick={() => setConfirmId(0)} style={btn}>Cancel</button>
              </> : <button type="button" onClick={() => setConfirmId(r.id)} style={btn}>Delete</button>}
            </div>
          </div> : null}
        </div>;
      })}
      {ready && !!search && !rules.some((r) => [r.pattern, r.category, r.account_mask].some((v) => String(v || "").toLowerCase().includes(search.toLowerCase()))) ? <Empty text="No matching rules." /> : null}
      {ready && rules.length === 0 && !err ? <Empty text="No rules yet. Add one, or turn on “Always for this merchant” while reviewing." /> : null}
    </div>
  );
}
