import { useEffect, useState } from "react";
import { api, apiBase, explain } from "./api";
import { invalidateActivity } from "./activity";
import { BEFORE_LABEL, START_DATE } from "./config";
import { accountDisplayName, prettyDate } from "./format";
import TransactionRow, { archiveResultMessage, useTransactionActions } from "./TransactionRow";
import { Account, Banner, Cat, Empty, Loading, Money, PageHeader, Section, TAP, Txn, btn, card, field, muted, pageStyle, primary, linkBtn } from "./ui";

const PATH = "/api/books/archive";
const PAGE = 50;
const MAX_IDS = 200;
const blank = { q: "", from: "", to: "", account_id: "", reason: "" };
type Filters = typeof blank;
type Pair = { account_id: string; charge: Txn; credit: Txn };
type ArchiveData = { ready: boolean; transactions: Txn[]; total: number; accounts?: Account[]; reasons?: string[] };

const filterGrid = { display: "flex", flexWrap: "wrap", gap: 8 } as const;
const filterField = { display: "flex", flexDirection: "column", gap: 4, flex: "1 1 135px", minWidth: 0, fontSize: 13 } as const;

function paramsFor(filters: Filters) {
  return new URLSearchParams(Object.entries(filters).filter(([, value]) => value.trim()));
}

function archiveDate(tx: Txn) {
  if (!tx.archived_at) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short",
  }).format(new Date(tx.archived_at));
}

export default function ArchivePage() {
  const [draft, setDraft] = useState<Filters>(blank);
  const [filter, setFilter] = useState<Filters>(blank);
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<ArchiveData | null>(null);
  const [categories, setCategories] = useState<Cat[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [helper, setHelper] = useState<"" | "pairs" | "before">("");
  const [helperText, setHelperText] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [pairs, setPairs] = useState<Pair[] | null>(null);
  const [selectedPairs, setSelectedPairs] = useState<string[]>([]);
  const [pairReason, setPairReason] = useState("");
  const [beforeCount, setBeforeCount] = useState<number | null>(null);

  const refresh = () => {
    setOffset(0);
    setRevision((n) => n + 1);
  };

  const actions = useTransactionActions((update, archiveChanged) => {
    if (archiveChanged) {
      setSelected([]);
      setSelectedPairs([]);
      setPairs(null);
      setBeforeCount(null);
      refresh();
    } else if (update) {
      setRevision((n) => n + 1);
    }
  });

  useEffect(() => {
    let cancelled = false;
    const query = paramsFor(filter);
    query.set("limit", String(PAGE));
    query.set("offset", String(offset));
    setLoading(true);
    setError("");
    api(PATH + "?" + query)
      .then((result) => { if (!cancelled) setData(result); })
      .catch((e) => { if (!cancelled) setError(explain(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [filter, offset, revision]);

  useEffect(() => {
    let cancelled = false;
    api("/api/books/meta").then((result) => {
      if (!cancelled) setCategories(result.categories || []);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const runHelper = async (name: "pairs" | "before", task: () => Promise<void>) => {
    setHelper(name);
    setHelperText("");
    try { await task(); }
    catch (e) { setHelperText(explain(e)); }
    finally { setHelper(""); }
  };

  const findPairs = () => runHelper("pairs", async () => {
    setPairs(null);
    setSelectedPairs([]);
    const result = await api(PATH + "/pairs");
    setPairs(result.pairs);
  });

  const previewBefore = () => runHelper("before", async () => {
    const result = await api(PATH + "/pre-start", {});
    setBeforeCount(result.total);
  });

  const applyBefore = () => runHelper("before", async () => {
    const result = await api(PATH + "/pre-start", { confirm: true });
    setBeforeCount(null);
    setSelected([]);
    setPairs(null);
    setSelectedPairs([]);
    invalidateActivity();
    refresh();
    setHelperText(archiveResultMessage(result.changed, true));
  });

  const busy = actions.busy || !!helper;
  const change = (key: keyof Filters, value: string) => setDraft((current) => ({ ...current, [key]: value }));
  const labelAccount = (a: Account) => accountDisplayName(a.name, a.mask, a.nickname) || "Account";
  const choose = (id: string, on: boolean, set: typeof setSelected) =>
    set((ids) => on ? [...ids, id] : ids.filter((item) => item !== id));

  return (
    <div data-screen="archive" style={pageStyle}>
      <PageHeader title="Archive" sub="Archived transactions are kept here. Unarchive a transaction to return it to the books." />
      <Banner text={error} />
      <Banner text={actions.error} />
      <Banner text={actions.message} tone="quiet" />
      {actions.archivedIds.length ? <button type="button" style={linkBtn} disabled={actions.busy} onClick={actions.undoArchive}>Undo archive</button> : null}
      <Banner text={helperText} />
      {!data && loading && <Loading />}
      {data?.ready === false && <Banner text="Archive needs the 0008 database update before you can use it." />}
      {data?.ready && <>
        <Section title="Find archived transactions">
          <form style={{ display: "flex", flexDirection: "column", gap: 8 }} onSubmit={(e) => {
            e.preventDefault();
            setSelected([]);
            setOffset(0);
            setFilter({ ...draft });
          }}>
            <label style={filterField}>Search<input type="search" style={field} value={draft.q}
              onChange={(e) => change("q", e.target.value)} maxLength={200} /></label>
            <div style={filterGrid}>
              <label style={filterField}>From<input type="date" style={field} value={draft.from}
                onChange={(e) => change("from", e.target.value)} /></label>
              <label style={filterField}>Through<input type="date" style={field} value={draft.to}
                onChange={(e) => change("to", e.target.value)} /></label>
            </div>
            <div style={filterGrid}>
              <label style={filterField}>Account<select style={field} value={draft.account_id}
                onChange={(e) => change("account_id", e.target.value)}>
                <option value="">All accounts</option>
                {data.accounts?.map((a) => <option value={a.account_id} key={a.account_id}>{labelAccount(a)}</option>)}
              </select></label>
              <label style={filterField}>Reason<select style={field} value={draft.reason}
                onChange={(e) => change("reason", e.target.value)}>
                <option value="">All reasons</option>
                {data.reasons?.map((reason) => <option value={reason} key={reason}>{reason}</option>)}
              </select></label>
            </div>
            <div style={filterGrid}>
              <button type="submit" style={btn} disabled={busy || loading}>Apply filters</button>
              <a style={{ ...btn, textDecoration: "none", display: "inline-flex", alignItems: "center" }}
                href={apiBase() + PATH + "/export?" + paramsFor(filter)}>Export archive CSV</a>
            </div>
          </form>
          <p role="status" style={muted}>{data.total} archived</p>
          {selected.length > 0 && <button type="button" style={primary} disabled={busy || loading}
            onClick={() => actions.setArchived(selected, false)}>Unarchive selected ({selected.length})</button>}
          {loading && <Loading />}
          {!loading && !data.transactions.length && <Empty text="No archived transactions match." />}
          {data.transactions.map((tx) => (
            <div key={tx.transaction_id} style={{ display: "flex", borderBottom: "1px solid var(--hairline)", alignItems: "flex-start" }}>
              <label style={{ width: TAP, minHeight: TAP, display: "grid", placeItems: "center", flexShrink: 0 }}>
                <input type="checkbox" aria-label={"Select " + (tx.merchant || tx.name || "transaction")}
                  checked={selected.includes(tx.transaction_id)} disabled={busy || loading || (selected.length >= MAX_IDS && !selected.includes(tx.transaction_id))}
                  onChange={(e) => choose(tx.transaction_id, e.target.checked, setSelected)} />
              </label>
              <div style={{ flex: 1, minWidth: 0 }}>
                <TransactionRow tx={tx} categories={categories} account={tx.account_name} detail={prettyDate(tx.date)}
                  actions={actions} allowArchive lastOfDay />
                <p style={{ ...muted, margin: "0 0 8px 2px", overflowWrap: "anywhere" }}>
                  {[tx.archived_at && "Archived " + archiveDate(tx), tx.archive_reason].filter(Boolean).join(" · ")}
                </p>
              </div>
            </div>
          ))}
          {(offset > 0 || offset + PAGE < data.total) && <div style={filterGrid}>
            <button type="button" style={btn} disabled={busy || loading || !offset}
              onClick={() => setOffset((n) => Math.max(0, n - PAGE))}>Previous</button>
            <button type="button" style={btn} disabled={busy || loading || offset + PAGE >= data.total}
              onClick={() => setOffset((n) => n + PAGE)}>Next</button>
          </div>}
        </Section>
        <Section title="Offsetting pairs" hint="Look for a charge and a credit on the same account that add up to zero. Check both before archiving.">
          <button type="button" style={btn} disabled={busy} onClick={findPairs}>
            {helper === "pairs" ? "Finding pairs…" : "Find offsetting pairs"}
          </button>
          {pairs?.length === 0 && <Empty text="No offsetting pairs found." />}
          {pairs?.map(({ charge, credit }) => (
            <label key={charge.transaction_id} style={{ ...card, ...filterGrid, flexWrap: "nowrap", alignItems: "center" }}>
              <input type="checkbox" aria-label={"Select pair for " + charge.merchant}
                checked={selectedPairs.includes(charge.transaction_id)}
                disabled={busy || (selectedPairs.length >= MAX_IDS / 2 && !selectedPairs.includes(charge.transaction_id))}
                onChange={(e) => choose(charge.transaction_id, e.target.checked, setSelectedPairs)} />
              <span style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>
                {[charge, credit].map((tx) => <span key={tx.transaction_id} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span>{tx.merchant}<span style={{ ...muted, display: "block" }}>{prettyDate(tx.date)}</span></span>
                  <Money value={Number(tx.amount)} />
                </span>)}
              </span>
            </label>
          ))}
          {pairs && pairs.length > 0 && <>
            <label style={filterField}>Pair archive reason (optional)
              <input style={field} value={pairReason} placeholder="offsetting pair" maxLength={160}
                onChange={(e) => setPairReason(e.target.value)} />
            </label>
            <button type="button" style={primary} disabled={busy || !selectedPairs.length} onClick={() => {
              const ids = pairs.filter((pair) => selectedPairs.includes(pair.charge.transaction_id))
                .flatMap((pair) => [pair.charge.transaction_id, pair.credit.transaction_id]);
              actions.setArchived(ids, true, pairReason.trim() || "offsetting pair");
            }}>Archive selected pairs{selectedPairs.length ? " (" + selectedPairs.length + ")" : ""}</button>
          </>}
        </Section>
        <Section title={"Archive everything " + BEFORE_LABEL.toLowerCase()} hint={"The budget starts " + prettyDate(START_DATE) + "."}>
          <button type="button" style={btn} disabled={busy} onClick={previewBefore}>Preview transactions before {prettyDate(START_DATE)}</button>
          {beforeCount !== null && <div style={card}>
            <p role="status" style={muted}>{beforeCount} {beforeCount === 1 ? "transaction" : "transactions"} would move to Archive.</p>
            {beforeCount > 0 && <button type="button" style={primary} disabled={busy} onClick={applyBefore}>
              Confirm archive {beforeCount} {beforeCount === 1 ? "transaction" : "transactions"}
            </button>}
            <button type="button" style={btn} disabled={busy} onClick={() => setBeforeCount(null)}>Cancel</button>
          </div>}
        </Section>
      </>}
    </div>
  );
}
