// Trip Mode's list pieces (cf/src/live/TripPage.tsx uses them): one row for every trip
// transaction (card and cash alike), the sheet that edits one, the subcategory manager and the
// sheet that adds card charges from the trip's dates. Every amount shown here comes from the
// server or from the owner's typing; nothing here works money out.
import { useState } from "react";
import { prettyDate, usd } from "./format";
import { LocalWord, fmtLocal, isWhole, localWord, roundLocal } from "./trip_currency";
import { BottomSheet, CategoryPickerSheet } from "./TransactionRow";
import { CategoryIcon, amountStyle, btn, chip, dangerBtn, field, linkBtn, muted, primary, rowMeta, rowTitle } from "./ui";

export const UNSORTED = "Not sorted";

// A bank row the server thinks could be this typed card charge or ATM cash entry (close calls only).
export type TripMatchOption = { transaction_id: string; date: string; usd: number; name: string; pending: number; score: number };
// The bank withdrawal an ATM cash entry is linked to, and fee refunds that came back on it.
export type TripFundingBank = { transaction_id: string; name: string; usd: number; pending: number; date: string; removed: number };
export type TripRefund = { transaction_id: string; name: string; usd: number };
export type TripRowEntry = {
  id: string; kind: "spend" | "topup" | "card" | "funding"; wallet?: "cash" | "free" | "card"; date: string | null; usd: number | null; amount: number | null;
  currency: string; rate: number | null; name?: string; category: string; trip: string; note: string; days?: number; test?: number;
  duplicates?: { transaction_id: string; date: string; usd: number; name: string }[];
  // Bank card rows: still pending, the bank's own wording, and the typed charge it replaced.
  pending?: number; statement_name?: string; match?: { manual_id: string; status: string } | null;
  // Typed card charges: the card picked and close bank rows to choose from.
  card?: string | null; options?: TripMatchOption[];
  // Pesos received rows.
  source?: string; bank_id?: string | null; bank?: TripFundingBank | null; refunds?: TripRefund[]; refund_usd?: number;
};
export type CardCandidate = { transaction_id: string; date: string; usd: number; name: string; category: string; note: string; pending?: number };
// What the edit sheet can change. Card charges: note and sub only.
export type TripEdit = { name?: string; note?: string; sub?: string; amount?: number; date?: string; days?: number };

export function cop(n: number): string {
  return fmtLocal(n);
}
function money(n: number, cur: string): string {
  return cur === "USD" ? usd(n) : fmtLocal(n, cur);
}

export function tripTitle(e: TripRowEntry): string {
  if (e.kind === "topup") return "ATM cash in";
  return e.name || e.note || e.category || "Transaction";
}

// Spending rows (cash spends and card charges) have a subcategory; money coming in does not.
export function isSpending(e: TripRowEntry): boolean {
  return e.kind === "card" || e.kind === "spend";
}

// How a row was paid, as the small tag and the sheet's first line say it.
export function tripPaidWith(e: TripRowEntry, pooled: boolean, short?: boolean): string {
  if (e.kind === "card") return e.pending ? "Card · pending" : "Card";
  if (e.kind === "funding") return LocalWord() + (short ? " in" : " received");
  if (e.kind === "topup") return short ? "ATM cash" : "ATM cash in";
  if (e.wallet === "card") return "Card · waiting for bank";
  return pooled ? "Cash" : e.wallet === "free" ? "Cash I brought" : "ATM cash";
}

// One row of the trip list. Cash and card look the same; a small tag says which.
export function TripRow(props: { e: TripRowEntry; waiting: boolean; pooled: boolean; dismissed: boolean; onOpen: () => void; onDismiss: () => void }) {
  const { e, waiting } = props;
  const spending = isSpending(e);
  const sub = spending ? e.category || UNSORTED : "";
  const coming = e.kind === "funding" || e.kind === "topup" || (e.amount != null && e.amount < 0);
  const dupes = !props.dismissed && e.duplicates && e.duplicates.length ? e.duplicates : [];
  const tag = tripPaidWith(e, props.pooled, true);
  const amountText = (coming ? "+" : "") + money(e.amount ?? 0, e.currency);
  return (
    <div style={{ borderBottom: "1px solid var(--hairline)" }}>
      <button type="button" aria-haspopup="dialog" aria-label={"Details for " + tripTitle(e)} onClick={props.onOpen}
        style={{ display: "flex", alignItems: "center", gap: 12, width: "100%", minHeight: 62, padding: "8px 2px", border: 0, background: "transparent", color: "inherit", font: "inherit", textAlign: "left", cursor: "pointer" }}>
        <CategoryIcon name={spending ? (e.category || "Uncategorized") : "Transfer"} size={38} />
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ ...rowTitle, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{tripTitle(e)}</span>
          <span style={{ ...rowMeta, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ padding: "0 6px", borderRadius: 6, fontSize: 11, fontWeight: 700, lineHeight: "18px", letterSpacing: ".02em",
              background: e.kind === "card" ? "var(--accent-subtle)" : "var(--surface)", color: e.kind === "card" ? "var(--accent)" : "var(--text2)", border: "1px solid var(--hairline)" }}>{tag}</span>
            {sub ? <span style={{ color: e.category ? "var(--text2)" : "var(--warn, var(--danger))" }}>{sub}</span> : null}
            {e.days && e.days > 1 ? <span>· {e.days} days</span> : null}
            {waiting ? <span>· waiting to sync</span> : null}
          </span>
          {e.note && e.name !== e.note ? (
            <span style={{ ...rowMeta, fontStyle: "italic", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>“{e.note}”</span>
          ) : null}
        </span>
        <span style={{ textAlign: "right", flex: "0 0 auto" }}>
          <span style={{ ...amountStyle, display: "block", color: coming ? "var(--success)" : "var(--text)" }}>{amountText}</span>
          {e.currency !== "USD" && e.usd != null ? <span style={rowMeta}>{usd(e.usd)}</span> : null}
        </span>
      </button>
      {dupes.length ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "-4px 0 8px 50px", fontSize: 12, color: "var(--text2)" }}>
          <span style={{ flex: 1, minWidth: 0 }}>⚠ Same as card charge {usd(dupes[0].usd)} {dupes[0].name || ""}?</span>
          <button type="button" style={{ ...linkBtn, minHeight: 32, fontSize: 12 }} onClick={props.onDismiss}>No</button>
        </div>
      ) : null}
    </div>
  );
}

// Subcategory chips with their totals. Tap one to see only its rows; tap again for all.
export function SubcatChips(props: { rows: { category: string; usd: number; count: number }[]; active: string | null; onPick: (name: string | null) => void; onManage: () => void }) {
  if (!props.rows.length) return null;
  return (
    <div role="group" aria-label="By subcategory" style={{ flex: "0 0 auto", display: "flex", gap: 8, overflowX: "auto", scrollbarWidth: "none", padding: "2px 0", margin: "0 -16px", paddingInline: 16 }}>
      {props.rows.map((r) => {
        const on = props.active === r.category;
        return (
          <button key={r.category} type="button" aria-pressed={on} onClick={() => props.onPick(on ? null : r.category)}
            style={{ ...chip(on), display: "inline-flex", alignItems: "center", gap: 6, padding: "0 12px 0 4px", minHeight: 40 }}>
            <CategoryIcon name={r.category === UNSORTED ? "Uncategorized" : r.category} size={30} />
            <span>{r.category}</span>
            <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums", opacity: 0.85 }}>{usd(r.usd)}</span>
          </button>
        );
      })}
      <button type="button" style={{ ...chip(false), minHeight: 40 }} onClick={props.onManage}>Edit list</button>
    </div>
  );
}

// Tap a row: everything about it, editable in place.
export function TripEditSheet(props: {
  entry: TripRowEntry; waiting: boolean; pooled: boolean; subcats: string[]; spendingCategories: string[];
  onClose: () => void; onSave: (edit: TripEdit) => void; onAddSubcat: (name: string) => void; onManageSubcats: () => void;
  onDelete: () => void; onRemoveFunding: () => void; onNotTrip: (category: string) => void;
  onUnlinkCard?: (manualId: string) => void; onLinkCard?: (bankId: string) => void; onEditFunding?: () => void;
}) {
  const e = props.entry;
  const card = e.kind === "card";
  const spend = e.kind === "spend" && e.category !== "Cash count adjustment";
  const [name, setName] = useState(e.name || "");
  const [note, setNote] = useState(e.note || "");
  const [sub, setSub] = useState(e.category || "");
  const [amount, setAmount] = useState(e.amount != null ? String(e.amount) : "");
  const [date, setDate] = useState(e.date || "");
  const [days, setDays] = useState(e.days && e.days > 1 ? e.days : 1);
  const [adding, setAdding] = useState(false);
  const [newSub, setNewSub] = useState("");
  const [sure, setSure] = useState(false);
  const [notTrip, setNotTrip] = useState(false);
  const amt = Number(amount.replace(/[^\d.]/g, ""));
  const edit: TripEdit = {};
  if (note.trim() !== (e.note || "").trim()) edit.note = note.trim();
  if ((card || spend) && sub !== (e.category || "") && (sub || card)) edit.sub = sub;
  if (spend) {
    if (name.trim() && name.trim() !== (e.name || "")) edit.name = name.trim();
    if (amt > 0 && amt !== e.amount) edit.amount = e.currency === "USD" ? Math.round(amt * 100) / 100 : roundLocal(amt, e.currency);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date !== e.date) edit.date = date;
    if (days !== (e.days && e.days > 1 ? e.days : 1)) edit.days = days;
  }
  const changed = Object.keys(edit).length > 0;
  const subs = sub && !props.subcats.includes(sub) ? [...props.subcats, sub] : props.subcats;
  const coming = e.kind === "funding" || e.kind === "topup";
  const addSub = () => {
    const n = newSub.replace(/\s+/g, " ").trim().slice(0, 40);
    if (!n) return;
    const existing = props.subcats.find((x) => x.toLowerCase() === n.toLowerCase());
    if (!existing) props.onAddSubcat(n);
    setSub(existing || n); setNewSub(""); setAdding(false);
  };
  const label = { display: "grid", gap: 4, fontSize: 13, fontWeight: 600, color: "var(--text2)" } as const;
  if (notTrip) {
    return (
      <CategoryPickerSheet categories={props.spendingCategories} title={"Not part of the trip · " + tripTitle(e)}
        onPick={(c) => props.onNotTrip(c)} onClose={() => setNotTrip(false)} onBack={() => setNotTrip(false)} backLabel="Back"
        footer={<button type="button" style={{ ...linkBtn, margin: "8px 0" }} onClick={() => props.onNotTrip("")}>Leave it unfiled (it goes to Review)</button>} />
    );
  }
  return (
    <BottomSheet title={tripTitle(e)} wrapTitle onClose={props.onClose}
      footer={(card || spend || e.kind === "topup") ? (
        <div style={{ display: "flex", gap: 8, padding: "8px 0" }}>
          <button type="button" style={{ ...btn, flex: 1 }} onClick={props.onClose}>{changed ? "Cancel" : "Close"}</button>
          <button type="button" style={{ ...primary, flex: 2 }} disabled={!changed} onClick={() => props.onSave(edit)}>Save</button>
        </div>
      ) : undefined}>
      <div style={{ display: "grid", gap: 14, paddingBottom: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12 }}>
          <span style={muted}>
            {tripPaidWith(e, props.pooled)}
            {" · "}{prettyDate(e.date) || "No date"}{props.waiting ? " · waiting to sync" : ""}
          </span>
          <span style={{ textAlign: "right" }}>
            <strong style={{ ...amountStyle, fontSize: 20, color: coming ? "var(--success)" : "var(--text)" }}>{(coming ? "+" : "") + money(e.amount ?? 0, e.currency)}</strong>
            {e.currency !== "USD" && e.usd != null ? <span style={{ ...rowMeta, display: "block" }}>{usd(e.usd)}{e.rate ? " at " + Math.round(e.rate).toLocaleString("en-US") + "/$" : ""}</span> : null}
          </span>
        </div>

        {(card || spend) ? (
          <div style={{ display: "grid", gap: 6 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={label}>Subcategory</span>
              <button type="button" style={{ ...linkBtn, minHeight: 32 }} onClick={props.onManageSubcats}>Edit list</button>
            </div>
            <div role="radiogroup" aria-label="Subcategory" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {subs.map((n) => (
                <button key={n} type="button" role="radio" aria-checked={sub === n} onClick={() => setSub(sub === n && card ? "" : n)}
                  style={{ ...chip(sub === n), minHeight: 38, display: "inline-flex", alignItems: "center", gap: 6, padding: "0 12px 0 4px" }}>
                  <CategoryIcon name={n} size={28} />{n}
                </button>
              ))}
              {adding ? (
                <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                  <input autoFocus aria-label="New subcategory" value={newSub} maxLength={40} placeholder="New subcategory" enterKeyHint="done"
                    onChange={(ev) => setNewSub(ev.target.value)} onKeyDown={(ev) => { if (ev.key === "Enter") { ev.preventDefault(); addSub(); } }}
                    style={{ ...field, minHeight: 38, width: 160, borderRadius: 999 }} />
                  <button type="button" style={{ ...btn, minHeight: 38 }} onClick={addSub}>Add</button>
                </span>
              ) : (
                <button type="button" style={{ ...chip(false), minHeight: 38, borderStyle: "dashed" }} onClick={() => setAdding(true)}>+ New</button>
              )}
            </div>
          </div>
        ) : null}

        {spend ? (
          <label style={label}>Name
            <input style={field} value={name} maxLength={120} onChange={(ev) => setName(ev.target.value)} />
          </label>
        ) : card ? <div style={{ fontSize: 15 }}><span style={label}>Name on the statement</span>{e.statement_name || e.name}</div> : null}

        {(card || spend || e.kind === "topup") ? (
          <label style={label}>Note
            <textarea value={note} maxLength={500} rows={3} placeholder="Add a note (what it was, who was there…)" onChange={(ev) => setNote(ev.target.value)}
              style={{ ...field, minHeight: 84, padding: "10px 12px", resize: "vertical", lineHeight: "20px" }} />
          </label>
        ) : e.note ? <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{e.note}</div> : null}

        {spend ? (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <label style={label}>Amount ({e.currency === "USD" ? "dollars" : localWord(e.currency)})
              <input style={field} inputMode={e.currency !== "USD" && isWhole(e.currency) ? "numeric" : "decimal"} value={amount} onChange={(ev) => setAmount(ev.target.value)} />
            </label>
            <label style={label}>Date
              <input style={{ ...field, colorScheme: "dark light" }} type="date" value={date} onChange={(ev) => setDate(ev.target.value)} />
            </label>
            <div style={{ ...label, gridColumn: "1 / -1", display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ flex: 1 }}>Covers {days === 1 ? "1 day" : days + " days"} (a hotel for 3 nights = 3)</span>
              <button type="button" style={btn} aria-label="Fewer days" onClick={() => setDays(Math.max(1, days - 1))}>−</button>
              <button type="button" style={btn} aria-label="More days" onClick={() => setDays(Math.min(60, days + 1))}>+</button>
            </div>
          </div>
        ) : null}

        {spend ? (
          <button type="button" style={dangerBtn} onClick={sure ? props.onDelete : () => setSure(true)}>{sure ? "Tap again to delete" : "Delete this expense"}</button>
        ) : null}
        {card ? (
          <div style={{ display: "grid", gap: 6 }}>
            <p style={muted}>Card charges come from your bank, so their amount and date can't change here. A note added here also shows on the Transactions page.</p>
            <button type="button" style={btn} onClick={() => setNotTrip(true)}>Not part of the trip…</button>
          </div>
        ) : null}
        {card && e.match && props.onUnlinkCard ? (
          <div style={{ display: "grid", gap: 6 }}>
            <p style={muted}>Matched to the card charge you typed{e.match.status === "auto" ? " (found on its own)" : ""}, so it counts once. Its name, subcategory and days came from what you typed.</p>
            <button type="button" style={btn} onClick={() => props.onUnlinkCard!(e.match!.manual_id)}>Unlink · not the same charge</button>
          </div>
        ) : null}
        {e.wallet === "card" && e.kind === "spend" ? (
          <div style={{ display: "grid", gap: 6 }}>
            <p style={muted}>Waiting for the bank. When the charge syncs it is matched on its own and the bank's row takes this one's place, so it never counts twice.</p>
            {(e.options || []).length > 0 && props.onLinkCard ? <>
              <span style={label}>Is it one of these?</span>
              {(e.options || []).map((o) => (
                <button key={o.transaction_id} type="button" style={{ ...btn, justifyContent: "space-between", display: "flex", gap: 8 }} onClick={() => props.onLinkCard!(o.transaction_id)}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{prettyDate(o.date)} · {o.name}{o.pending ? " · pending" : ""}</span>
                  <span>{usd(o.usd)}</span>
                </button>
              ))}
            </> : null}
          </div>
        ) : null}
        {e.kind === "funding" ? (
          <div style={{ display: "grid", gap: 6 }}>
            {e.bank ? (
              <p style={muted}>Bank withdrawal · {e.bank.name || "Withdrawal"} · {usd(e.bank.usd)}{e.bank.pending ? " · pending" : ""}{e.bank.removed ? " · removed by the bank" : ""}. It is a Transfer, so it is not counted as spending.</p>
            ) : e.source === "atm" ? (
              <p style={muted}>Not linked to a bank withdrawal yet. It links on its own when the withdrawal syncs, and the dollars change to what the bank charged.</p>
            ) : null}
            {(e.refunds || []).map((r) => <p key={r.transaction_id} style={muted}>Fee refund · {r.name || "ATM fee refund"} · −{usd(r.usd)}</p>)}
            {props.onEditFunding ? <button type="button" style={btn} onClick={props.onEditFunding}>Edit {localWord()}, dollars, date or withdrawal</button> : null}
            <button type="button" style={dangerBtn} onClick={sure ? props.onRemoveFunding : () => setSure(true)}>{sure ? "Tap again to remove" : "Remove this cash source"}</button>
          </div>
        ) : null}
      </div>
    </BottomSheet>
  );
}

// The trip's own subcategory list: add, rename, move up, or remove (its rows move into another).
export function SubcatSheet(props: {
  subcats: string[]; totals: Map<string, { usd: number; count: number }>; onClose: () => void;
  onSave: (list: string[], renames: { from: string; to: string }[], removals: { name: string; into: string }[]) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const [into, setInto] = useState("");
  const [newName, setNewName] = useState("");
  const [err, setErr] = useState("");
  const list = props.subcats;
  const clean = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 40);
  const taken = (n: string, except?: string) => list.some((x) => x !== except && x.toLowerCase() === n.toLowerCase());
  const rename = (from: string) => {
    const to = clean(draft);
    if (!to || to === from) { setEditing(null); return; }
    if (taken(to, from)) { setErr("“" + to + "” is already on the list. Remove “" + from + "” and move its entries there instead."); return; }
    props.onSave(list.map((x) => (x === from ? to : x)), [{ from, to }], []);
    setEditing(null); setErr("");
  };
  const add = () => {
    const n = clean(newName);
    if (!n) return;
    if (taken(n)) { setErr("“" + n + "” is already on the list."); return; }
    props.onSave([...list, n], [], []);
    setNewName(""); setErr("");
  };
  const up = (i: number) => {
    if (i <= 0) return;
    const next = list.slice();
    [next[i - 1], next[i]] = [next[i], next[i - 1]];
    props.onSave(next, [], []);
  };
  const remove = (name: string) => {
    const n = props.totals.get(name)?.count || 0;
    const target = into || list.find((x) => x !== name) || "";
    if (n && !target) return;
    props.onSave(list.filter((x) => x !== name), [], n ? [{ name, into: target }] : []);
    setRemoving(null); setInto("");
  };
  return (
    <BottomSheet title="Trip subcategories" onClose={props.onClose}>
      <div style={{ display: "grid", gap: 2, paddingBottom: 16 }}>
        <p style={{ ...muted, marginBottom: 8 }}>These sort what you spend on this trip. Everything still counts as the trip in your monthly budget.</p>
        {list.map((n, i) => {
          const t = props.totals.get(n);
          if (editing === n) {
            return (
              <div key={n} style={{ display: "flex", gap: 6, alignItems: "center", minHeight: 56 }}>
                <input autoFocus aria-label={"New name for " + n} style={{ ...field, flex: 1 }} value={draft} maxLength={40} enterKeyHint="done"
                  onChange={(ev) => setDraft(ev.target.value)} onKeyDown={(ev) => { if (ev.key === "Enter") { ev.preventDefault(); rename(n); } }} />
                <button type="button" style={primary} onClick={() => rename(n)}>Save</button>
                <button type="button" style={btn} onClick={() => { setEditing(null); setErr(""); }}>Cancel</button>
              </div>
            );
          }
          if (removing === n) {
            const others = list.filter((x) => x !== n);
            return (
              <div key={n} style={{ display: "grid", gap: 6, padding: "8px 0", borderBottom: "1px solid var(--hairline)" }}>
                <strong>Remove {n}?</strong>
                {t && t.count ? (
                  <label style={{ ...muted, display: "grid", gap: 4 }}>Move its {t.count === 1 ? "1 entry" : t.count + " entries"} into
                    <select style={field} value={into || others[0] || ""} onChange={(ev) => setInto(ev.target.value)}>
                      {others.map((x) => <option key={x} value={x}>{x}</option>)}
                    </select>
                  </label>
                ) : <span style={muted}>Nothing uses it.</span>}
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" style={dangerBtn} disabled={Boolean(t && t.count) && !others.length} onClick={() => remove(n)}>Remove</button>
                  <button type="button" style={btn} onClick={() => { setRemoving(null); setInto(""); }}>Cancel</button>
                </div>
              </div>
            );
          }
          return (
            <div key={n} style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 56, borderBottom: "1px solid var(--hairline)" }}>
              <CategoryIcon name={n} size={32} />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={rowTitle}>{n}</span>
                <span style={rowMeta}>{t && t.count ? (t.count === 1 ? "1 entry" : t.count + " entries") + " · " + usd(t.usd) : "Not used yet"}</span>
              </span>
              <button type="button" style={{ ...linkBtn, minWidth: 36 }} aria-label={"Move " + n + " up"} disabled={i === 0} onClick={() => up(i)}>↑</button>
              <button type="button" style={linkBtn} onClick={() => { setEditing(n); setDraft(n); setErr(""); }}>Rename</button>
              <button type="button" style={{ ...linkBtn, color: "var(--danger)" }} aria-label={"Remove " + n} disabled={list.length <= 1} onClick={() => { setRemoving(n); setInto(""); }}>✕</button>
            </div>
          );
        })}
        <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 10 }}>
          <input aria-label="New subcategory" placeholder="New subcategory" style={{ ...field, flex: 1 }} value={newName} maxLength={40} enterKeyHint="done"
            onChange={(ev) => setNewName(ev.target.value)} onKeyDown={(ev) => { if (ev.key === "Enter") { ev.preventDefault(); add(); } }} />
          <button type="button" style={primary} disabled={!clean(newName)} onClick={add}>Add</button>
        </div>
        {err ? <p role="alert" style={{ ...muted, color: "var(--danger)", marginTop: 6 }}>{err}</p> : null}
      </div>
    </BottomSheet>
  );
}

// Card charges dated during the trip that aren't filed under it yet. All are ticked; untick any
// that aren't the trip's, or hide one for good with "Not trip".
export function CardCandidatesSheet(props: {
  trip: string; candidates: CardCandidate[]; busy: boolean; error: string;
  onClose: () => void; onAdd: (ids: string[]) => void; onSkip: (id: string) => void;
}) {
  const [off, setOff] = useState<string[]>([]);
  const chosen = props.candidates.filter((c) => !off.includes(c.transaction_id));
  const total = chosen.reduce((s, c) => s + c.usd, 0);
  return (
    <BottomSheet title={"Card charges during " + props.trip} onClose={props.onClose}
      footer={
        <div style={{ display: "grid", gap: 6, padding: "8px 0" }}>
          {props.error ? <p role="alert" style={{ ...muted, color: "var(--danger)" }}>{props.error}</p> : null}
          <button type="button" style={primary} disabled={props.busy || !chosen.length} onClick={() => props.onAdd(chosen.map((c) => c.transaction_id))}>
            {props.busy ? "Adding…" : "Add " + (chosen.length === 1 ? "1 charge" : chosen.length + " charges") + " to the trip · " + usd(total)}
          </button>
        </div>
      }>
      <p style={{ ...muted, marginBottom: 8 }}>These are dated during the trip but filed somewhere else, so they count in your monthly spending. Added ones move to {props.trip} and keep their old category as the subcategory.</p>
      {props.candidates.map((c) => {
        const on = !off.includes(c.transaction_id);
        return (
          <div key={c.transaction_id} style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 58, borderBottom: "1px solid var(--hairline)" }}>
            <button type="button" role="checkbox" aria-checked={on} aria-label={(on ? "Don't add " : "Add ") + c.name}
              onClick={() => setOff(on ? [...off, c.transaction_id] : off.filter((x) => x !== c.transaction_id))}
              style={{ display: "flex", alignItems: "center", gap: 10, flex: 1, minWidth: 0, border: 0, background: "transparent", color: "inherit", font: "inherit", textAlign: "left", padding: "6px 0", cursor: "pointer" }}>
              <span aria-hidden="true" style={{ width: 22, height: 22, flex: "0 0 22px", borderRadius: 6, border: on ? 0 : "2px solid var(--border)", background: on ? "var(--accent)" : "transparent", color: "var(--on-accent)", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 14, fontWeight: 800, boxSizing: "border-box" }}>{on ? "✓" : ""}</span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ ...rowTitle, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{c.name}</span>
                <span style={rowMeta}>{prettyDate(c.date)} · {c.category || "Not filed"}{c.pending ? " · pending" : ""}</span>
              </span>
              <span style={amountStyle}>{usd(c.usd)}</span>
            </button>
            <button type="button" style={{ ...linkBtn, fontSize: 13 }} onClick={() => props.onSkip(c.transaction_id)}>Not trip</button>
          </div>
        );
      })}
    </BottomSheet>
  );
}
