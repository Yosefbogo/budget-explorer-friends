// Banks: link, reconnect, sync, and disconnect bank logins through budget-bot (Plaid).
// Plaid allows a limited number of bank connections for life, so Reconnect (Plaid
// update mode) is used to fix a login instead of linking the same bank again.
import { useEffect, useState } from "react";
import { PrivateAmount } from "./PrivateAmount";
import { api, explain } from "./api";
import { MISSING_ACCOUNT_BADGE, accountDisplayName, maskLabel, prettyDate } from "./format";
import { Banner, Loading, Icon, RADIUS, btn, card as cardStyle, dangerBtn, field, linkBtn, muted, pageStyle, primary, rowMeta, rowTitle, statLabel } from "./ui";

// The Android app adds "BudgetExplorerApp/" to its user agent (budget-explorer-android).
const IN_ANDROID_APP = typeof navigator !== "undefined" && /BudgetExplorerApp\//.test(navigator.userAgent || "");

type BankItem = {
  item_id: string;
  institution?: string;
  status?: string;
  last_synced_at?: string | null;
  last_error?: string | null;
  last_error_code?: string | null;
  last_error_at?: string | null;
  accounts?: BankAccount[];
};
type BankAccount = {
  account_id?: string;
  name?: string;
  mask?: string;
  type?: string;
  institution?: string;
  status?: string;
  nickname?: string;
  current_balance?: number | null;
  available_balance?: number | null;
  currency?: string | null;
  balance_fetched_at?: string | null;
};
type KeepAccount = { account_id?: string; name?: string; mask?: string; status?: string };
type SyncItem = { item_id: string; institution: string; added: number; modified: number; removed: number; error: string | null; login_required: boolean; skipped: boolean };

function BankBalance({ account }: { account: BankAccount }) {
  if (typeof account.current_balance !== "number") return <>Balance unavailable</>;
  const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: account.currency || "USD" }).format(account.current_balance);
  if (account.type === "credit" || account.type === "loan") return <>{amount}</>;
  return <PrivateAmount label={(account.nickname || account.name || "Account") + " balance"}>{amount}</PrivateAmount>;
}

const STATUS: Record<string, { label: string; tone: "ok" | "warn" | "bad" | "off" }> = {
  active: { label: "Connected", tone: "ok" },
  expiring: { label: "Sign-in ending soon", tone: "warn" },
  login_required: { label: "Needs sign-in", tone: "bad" },
  removed: { label: "Disconnected", tone: "off" },
};
// "Sign-in ending soon" is a warning, not a failure, so it is amber rather than red.
const toneColor = { ok: "var(--success)", warn: "var(--dv1)", bad: "var(--danger)", off: "var(--text2)" };

function loadPlaid(): Promise<any> {
  const w = window as any;
  if (w.Plaid) return Promise.resolve(w.Plaid);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
    s.async = true;
    s.onload = () => (w.Plaid ? resolve(w.Plaid) : reject(new Error("plaid-missing")));
    s.onerror = () => reject(new Error("plaid-load"));
    document.head.appendChild(s);
  });
}

function when(value?: string | null): string {
  if (!value) return "Not synced yet";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? prettyDate(value.slice(0, 10)) : date.toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function accountLabel(a: { name?: string; mask?: string; nickname?: string }): string {
  return accountDisplayName(a.name, a.mask, a.nickname) + (a.mask ? " " + maskLabel(a.mask) : "");
}

function booksChanged() {
  try { window.dispatchEvent(new Event("bx-books-changed")); } catch (e) {}
}

function reconnectSummary(r: any, fallback: string): { ok: string; warn: string } {
  const added = Array.isArray(r.accounts_added) ? r.accounts_added : [];
  const missing = Array.isArray(r.accounts_missing) ? r.accounts_missing : [];
  const merged = Array.isArray(r.accounts_merged) ? r.accounts_merged : [];
  const bits = ["Reconnected " + (r.institution || fallback || "the bank") + "."];
  if (added.length) bits.push("Added " + added.map(accountLabel).join(", ") + ".");
  else if (!missing.length && !merged.length) bits.push("Added " + (r.added || 0) + ", updated " + (r.modified || 0) + ".");
  if (merged.length) bits.push("Merged " + merged.map(accountLabel).join(", ") + ".");
  const warn = missing.length ? missing.map(accountLabel).join(", ") + ": " + MISSING_ACCOUNT_BADGE + "." : "";
  return { ok: bits.join(" "), warn };
}

export default function BanksPage() {
  const [items, setItems] = useState<BankItem[]>([]);
  const [ready, setReady] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [syncRows, setSyncRows] = useState<SyncItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [expandedId, setExpandedId] = useState("");
  const [confirmId, setConfirmId] = useState("");
  const [confirmText, setConfirmText] = useState("");
  const [showRemoved, setShowRemoved] = useState(false);
  const [keepFor, setKeepFor] = useState("");
  const [keepList, setKeepList] = useState<KeepAccount[]>([]);
  const [deleteId, setDeleteId] = useState("");
  const [warn, setWarn] = useState("");

  const load = () => {
    setErr("");
    api("/api/books/banks").then((data) => setItems(data.items || [])).catch((e) => setErr(explain(e))).finally(() => setReady(true));
  };
  useEffect(load, []);

  // New bank, or Reconnect when itemId is given (update mode: no new connection slot).
  const openLink = async (itemId?: string) => {
    setErr(""); setMsg(""); setSyncRows([]); setBusy(true);
    try {
      const tok = await api("/api/books/banks/link-token", itemId ? { item_id: itemId } : {});
      const Plaid = await loadPlaid();
      setBusy(false);
      const handler = Plaid.create({
        token: tok.link_token,
        onSuccess: (publicToken: string, metadata: any) => {
          setBusy(true);
          if (itemId) {
            setMsg("Sign-in updated. Syncing this bank…");
            api("/api/books/banks/reconnected", { item_id: itemId }).then((r) => {
              const summary = reconnectSummary(r, "the bank");
              setMsg(summary.ok);
              setWarn(summary.warn);
              setKeepFor("");
              booksChanged();
              load();
            }).catch((e) => { setMsg(""); setErr(explain(e)); load(); }).finally(() => setBusy(false));
            return;
          }
          const inst = metadata && metadata.institution ? metadata.institution : null;
          const institution = inst ? { id: String(inst.institution_id || ""), name: String(inst.name || "") } : undefined;
          setMsg("Finishing the link and pulling up to two years of history. This can take a minute…");
          api("/api/books/banks/exchange", { public_token: publicToken, institution }).then((r) => {
            setMsg("Linked " + (r.institution || "the bank") + " and synced it.");
            booksChanged();
            load();
          }).catch((e) => { setMsg(""); setErr(explain(e)); load(); }).finally(() => setBusy(false));
        },
        onExit: (error: any) => {
          if (error) setErr("The bank window closed before it finished" + (error.error_code ? " (" + error.error_code + ")" : "") + ". Nothing was changed.");
        },
      });
      handler.open();
    } catch (e) {
      setBusy(false);
      setErr(explain(e));
    }
  };

  const sync = async () => {
    setBusy(true); setErr(""); setMsg(""); setSyncRows([]);
    try {
      const data = await api("/api/books/banks/sync", {});
      const rows: SyncItem[] = data.items || [];
      const failed = rows.filter((r) => r.error);
      setSyncRows(failed);
      setMsg((failed.length ? "Synced with problems. " : "Synced. ") + "Added " + (data.added || 0) + ", updated " + (data.modified || 0) + ", removed " + (data.removed || 0) + ".");
      booksChanged();
      load();
    } catch (e) {
      setErr(explain(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (itemId: string) => {
    setBusy(true); setErr("");
    try {
      await api("/api/books/banks/remove", { item_id: itemId });
      setConfirmId(""); setConfirmText("");
      setMsg("Bank disconnected.");
      booksChanged();
      load();
    } catch (e) {
      setErr(explain(e));
    } finally {
      setBusy(false);
    }
  };

  const prepareReconnect = async (item: BankItem) => {
    setErr(""); setMsg(""); setWarn(""); setSyncRows([]);
    setConfirmId(""); setConfirmText(""); setDeleteId("");
    setExpandedId(item.item_id);
    const local = (item.accounts || []).filter((a) => a.status !== "hidden" && a.status !== "deleted" && a.status !== "merged");
    setKeepFor(item.item_id);
    setKeepList(local);
    try {
      const data = await api("/api/books/banks/accounts-to-keep?item_id=" + encodeURIComponent(item.item_id));
      if (Array.isArray(data.accounts)) setKeepList(data.accounts);
    } catch (e) {
      // The accounts already on this bank stay listed, so Reconnect can still continue.
    }
  };

  const setHidden = async (accountId: string, hide: boolean) => {
    setBusy(true); setErr(""); setMsg(""); setWarn("");
    try {
      await api(hide ? "/api/books/banks/accounts/hide" : "/api/books/banks/accounts/unhide", { account_id: accountId });
      setMsg(hide ? "Account hidden. It no longer counts in totals." : "Account is counting again.");
      setDeleteId("");
      booksChanged();
      load();
    } catch (e) {
      setErr(explain(e));
    } finally {
      setBusy(false);
    }
  };

  const deleteAccount = async (accountId: string) => {
    setBusy(true); setErr(""); setMsg(""); setWarn("");
    try {
      await api("/api/books/banks/accounts/delete", { account_id: accountId, confirm: true });
      setDeleteId("");
      setMsg("That account and its transactions were removed from the live budget. Other accounts at the bank were not changed. Uncheck it on the bank’s sharing screen the next time you Reconnect.");
      booksChanged();
      load();
    } catch (e) {
      setErr(explain(e));
    } finally {
      setBusy(false);
    }
  };

  const live = items.filter((i) => (i.status || "active") !== "removed");
  const removed = items.filter((i) => i.status === "removed");
  const totalAccounts = live.reduce((sum, item) => sum + (item.accounts || []).length, 0);
  const attention = live.filter((i) => i.status === "login_required" || i.status === "expiring");

  const card = (item: BankItem) => {
    const accounts = item.accounts || [];
    const status = item.status || "active";
    const info = STATUS[status] || { label: status, tone: "warn" as const };
    const isRemoved = status === "removed";
    const expanded = expandedId === item.item_id;
    const confirming = confirmId === item.item_id;
    const needsFix = status === "login_required" || status === "expiring";
    return (
      <section key={item.item_id} style={{ padding: 0, borderBottom: "1px solid var(--hairline)", overflow: "hidden", opacity: isRemoved ? 0.75 : 1 }}>
        <button type="button" aria-expanded={expanded || confirming || keepFor === item.item_id} onClick={() => { if (expanded) { setExpandedId(""); if (keepFor === item.item_id) setKeepFor(""); } else setExpandedId(item.item_id); }}
          style={{ width: "100%", minHeight: 64, display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, textAlign: "left", padding: "10px 2px", background: "transparent", color: "var(--text)", border: 0, cursor: "pointer", font: "inherit" }}>
          <span style={{ minWidth: 0, flex: 1 }}>
            <span style={rowTitle}>{item.institution || "Bank"}</span>
            <span style={rowMeta}>{accounts.length} {accounts.length === 1 ? "account" : "accounts"}</span>
          </span>
          <span style={{ flexShrink: 1, display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span style={{ fontSize: 12, fontWeight: 650, color: toneColor[info.tone], overflowWrap: "anywhere" }}>{info.label}</span>
            <Icon size={14}><path d={expanded ? "m6 15 6-6 6 6" : "m9 6 6 6-6 6"} /></Icon>
          </span>
        </button>
        {needsFix || (item.last_error && !isRemoved) ? (
          <div style={{ padding: "0 14px 14px", display: "flex", flexDirection: "column", gap: 8 }}>
            {item.last_error ? <div role="note" style={{ fontSize: 14, lineHeight: "20px", color: status === "login_required" ? "var(--danger)" : "var(--text2)" }}>{item.last_error}{item.last_error_at ? " (" + when(item.last_error_at) + ")" : ""}</div> : null}
            {needsFix || item.last_error_code === "NEW_ACCOUNTS_AVAILABLE" ? (
              <button type="button" disabled={busy} onClick={() => prepareReconnect(item)} style={{ ...primary, alignSelf: "stretch" }}>Reconnect {item.institution || "bank"}</button>
            ) : null}
          </div>
        ) : null}
        {expanded || confirming || keepFor === item.item_id ? (
          <div style={{ borderTop: "1px solid var(--hairline)", padding: 14, display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
            {keepFor === item.item_id ? (
              <div style={{ border: "1px solid var(--hairline)", borderRadius: RADIUS, padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ fontWeight: 700 }}>Keep these accounts checked</div>
                <p style={{ ...muted, fontSize: 14, lineHeight: "20px" }}>On the bank’s sharing screen, leave these checked. Unchecking one stops it from updating and can create a second copy of the same account.</p>
                {keepList.length === 0 ? <p style={muted}>No accounts to keep. You can add accounts on the next screen.</p> : (
                  <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 6 }}>
                    {keepList.map((a, i) => <li key={(a.account_id || a.mask || "keep") + i} style={{ fontSize: 15, lineHeight: "20px", overflowWrap: "anywhere" }}>{accountLabel(a)}</li>)}
                  </ul>
                )}
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                  <button type="button" disabled={busy} onClick={() => openLink(item.item_id)} style={{ ...primary, flex: "1 1 180px" }}>{busy ? "Working…" : "Continue to Reconnect"}</button>
                  <button type="button" disabled={busy} onClick={() => setKeepFor("")} style={{ ...btn, flex: "1 1 100px" }}>Cancel</button>
                </div>
              </div>
            ) : null}
            <div style={rowMeta}>{item.last_synced_at ? "Last synced " + when(item.last_synced_at) : "Not synced yet"}</div>
            <div style={statLabel}>Accounts</div>
            {accounts.length === 0 ? <p style={muted}>No accounts listed for this connection.</p> : accounts.map((a, idx) => {
              const id = a.account_id || "";
              const deleting = !!id && deleteId === id;
              return (
                <div key={id || item.item_id + idx} style={{ display: "flex", flexDirection: "column", gap: 8, padding: "10px 12px", background: "var(--surface)", borderRadius: RADIUS, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
                    <div style={{ minWidth: 0, flex: "1 1 140px" }}>
                      <div style={rowTitle}>{accountDisplayName(a.name, a.mask, a.nickname)}</div>
                      <div style={rowMeta}>{[a.mask ? maskLabel(a.mask) : "", a.type === "credit" || a.type === "loan" ? "Amount owed" : "Current balance"].filter(Boolean).join(" · ")}</div>
                      {a.status === "missing" ? <div style={{ marginTop: 4, fontSize: 12, lineHeight: "16px", fontWeight: 650, color: "var(--dv1)", overflowWrap: "anywhere" }}>{MISSING_ACCOUNT_BADGE}</div> : null}
                      {a.status === "hidden" ? <div style={rowMeta}>Hidden. It does not count in totals.</div> : null}
                    </div>
                    <div style={{ flex: "0 1 auto", textAlign: "right", minWidth: 0 }}>
                      <div style={{ fontSize: 15, fontWeight: 600, fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" }}><BankBalance account={a} /></div>
                      {a.balance_fetched_at ? <div style={rowMeta}>As of {when(a.balance_fetched_at)}</div> : null}
                    </div>
                  </div>
                  {!isRemoved && id ? (deleting ? (
                    <div style={{ border: "1px solid var(--danger)", borderRadius: RADIUS, padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>
                      <div style={{ fontWeight: 700, color: "var(--danger)" }}>Delete this account?</div>
                      <p style={{ ...muted, fontSize: 14, lineHeight: "20px" }}>This removes this one account and all its transactions from the live budget. Other accounts at {item.institution || "this bank"} are not affected. Also uncheck it on the bank’s sharing screen during Reconnect, or the bank can add it again.</p>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                        <button type="button" disabled={busy} onClick={() => deleteAccount(id)} style={{ ...dangerBtn, flex: "1 1 160px" }}>Delete this account</button>
                        <button type="button" disabled={busy} onClick={() => setDeleteId("")} style={{ ...btn, flex: "1 1 120px" }}>Cancel</button>
                      </div>
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      <button type="button" disabled={busy} aria-pressed={a.status === "hidden"} onClick={() => setHidden(id, a.status !== "hidden")} style={{ ...btn, flex: "1 1 120px" }}>{a.status === "hidden" ? "Unhide" : "Hide"}</button>
                      <button type="button" disabled={busy} onClick={() => { setDeleteId(id); setConfirmId(""); setConfirmText(""); }} style={{ ...dangerBtn, flex: "1 1 150px" }}>Delete account</button>
                    </div>
                  )) : null}
                </div>
              );
            })}
            {isRemoved ? (
              <p style={muted}>Disconnected from Plaid. Its past transactions stay in your books. Linking it again uses a new connection slot.</p>
            ) : confirming ? (
              <div style={{ border: "1px solid var(--danger)", borderRadius: RADIUS, padding: 14, display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ fontWeight: 700, color: "var(--danger)" }}>Disconnect this bank?</div>
                <div style={{ ...muted, fontSize: 14, lineHeight: "20px" }}>This disconnects the bank from Plaid and stops future syncing. If it just needs a new sign-in, use Reconnect instead: disconnecting and linking again uses another of your limited Plaid connection slots.</div>
                <label style={{ fontSize: 14, lineHeight: 1.5 }}>
                  To confirm, type <strong>{item.institution || item.item_id}</strong> exactly:
                  <input aria-label="Type bank name to confirm removal" autoComplete="off" spellCheck={false} value={confirmText} onChange={(e) => setConfirmText(e.target.value)} style={{ ...field, marginTop: 7 }} />
                </label>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                  <button type="button" disabled={busy || confirmText !== (item.institution || item.item_id)} onClick={() => remove(item.item_id)} style={{ ...dangerBtn, opacity: busy || confirmText !== (item.institution || item.item_id) ? 0.45 : 1 }}>Disconnect bank</button>
                  <button type="button" disabled={busy} onClick={() => { setConfirmId(""); setConfirmText(""); }} style={btn}>Cancel</button>
                </div>
              </div>
            ) : (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {keepFor === item.item_id ? null : <button type="button" disabled={busy} onClick={() => prepareReconnect(item)} style={{ ...btn, flex: "1 1 180px" }}>Reconnect / add accounts</button>}
                <button type="button" disabled={busy} onClick={() => { setConfirmId(item.item_id); setConfirmText(""); setDeleteId(""); setExpandedId(item.item_id); }} style={{ ...btn, flex: "1 1 150px", color: "var(--danger)" }}>Disconnect bank</button>
              </div>
            )}
          </div>
        ) : null}
      </section>
    );
  };

  return (
    <div data-screen="banks" style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 21, letterSpacing: "-.025em" }}>Linked banks</h2>
          {ready && <div style={rowMeta}>{live.length} {live.length === 1 ? "bank" : "banks"} · {totalAccounts} {totalAccounts === 1 ? "account" : "accounts"}</div>}
        </div>
        <button type="button" onClick={sync} disabled={busy} style={{ ...linkBtn, minHeight: 44 }}>{busy ? "Working…" : "Sync now"}</button>
      </div>
      {IN_ANDROID_APP ? <p style={{ ...muted, margin: 0 }}>In the Budget Explorer app, link a new bank or Reconnect from Chrome instead. Banks such as Chase sign you in on their own website, and the app cannot hand you back to finish linking. Everything else works here.</p> : null}
      <button type="button" onClick={() => openLink()} disabled={busy} style={{ ...primary, alignSelf: "flex-start", borderRadius: 10 }}>+ Link a new bank</button>
      {!ready && <Loading />}
      <Banner text={err} />
      <Banner text={warn} tone="warn" />
      <Banner text={msg} tone="quiet" />
      {(() => {
        const missing = live.flatMap((item) => (item.accounts || []).filter((a) => a.status === "missing"));
        return missing.length ? <Banner tone="warn" text={missing.map(accountLabel).join(", ") + ": " + MISSING_ACCOUNT_BADGE + "."} /> : null;
      })()}
      {(() => {
        const groups = new Map<string, { institution: string; mask: string; names: string[] }>();
        for (const item of live) {
          for (const a of item.accounts || []) {
            if ((a.status || "active") !== "active" || !a.mask) continue;
            const inst = (a.institution || item.institution || "").trim();
            const key = inst.toLowerCase() + "|" + a.mask.trim().toUpperCase();
            const g = groups.get(key) || { institution: inst || "the same bank", mask: a.mask.trim().toUpperCase(), names: [] };
            g.names.push(accountDisplayName(a.name, a.mask, a.nickname));
            groups.set(key, g);
          }
        }
        return [...groups.values()].filter((g) => g.names.length >= 2).map((g) => (
          <Banner key={g.institution + g.mask} text={"Two active accounts at " + g.institution + " share " + maskLabel(g.mask) + " (" + g.names.join(", ") + "). Hide or delete the extra one so it is not counted twice."} />
        ));
      })()}
      {syncRows.map((r) => (
        <p key={r.item_id} role="alert" style={{ margin: 0, fontSize: 14, lineHeight: "20px", color: "var(--danger)" }}>
          {(r.institution || "A bank") + ": " + r.error + (r.login_required ? " Use Reconnect on that bank below." : "")}
        </p>
      ))}
      {attention.length ? <p style={{ margin: 0, fontSize: 14, color: "var(--danger)", fontWeight: 600 }}>{attention.length === 1 ? "1 bank needs" : attention.length + " banks need"} attention. Transactions from it may be missing until it is reconnected.</p> : null}
      {ready && live.length === 0 ? (
        <div style={{ ...cardStyle, borderStyle: "dashed", textAlign: "center" }}>
          <div style={{ fontWeight: 650, marginBottom: 4 }}>No banks connected</div>
          <p style={muted}>Use Link a new bank above to connect your first institution.</p>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", borderTop: "1px solid var(--hairline)" }}>{live.map(card)}</div>
      )}
      {removed.length ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <button type="button" onClick={() => setShowRemoved((x) => !x)} style={{ ...linkBtn, alignSelf: "flex-start" }}>{showRemoved ? "Hide" : "Show"} {removed.length} disconnected</button>
          {showRemoved ? removed.map(card) : null}
        </div>
      ) : null}
    </div>
  );
}
