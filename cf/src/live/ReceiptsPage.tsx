import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, explain } from "./api";
import { prettyDate, usd, amountLabel, tileStyle } from "./format";
import { Banner, Empty, Icon, Loading, btn, card, linkBtn, muted, pageStyle } from "./ui";
import {
  InboxMatch as Match, InboxReceipt as Receipt, activeMatches, bestMatch, chipKind, emailIdFromSearch, fullTime,
  inboxTime, isBold, matchesQuery, parseFrom, searchWithEmail, senderHue, senderInitial, senderName,
} from "./receipts_inbox";

// Receipts inbox, Gmail-style (owner's request, 2026-12-07):
//   * rows look like Gmail: round sender avatar, bold sender when not matched yet, subject,
//     gray one-line snippet, time on the right, a small status chip;
//   * tapping a row opens the email (/budget/receipts?email=<id>), so Back returns to the list;
//   * swiping a row left or right deletes it (soft delete: the existing Dismiss flag, migration
//     0013), with a "Deleted · Undo" snackbar for 5 seconds. The opened email has a trash icon.
// The site keeps extracted fields only (sender, subject, amount, memo), not the raw email body,
// so the opened email shows those details as its body.

const SNACK_MS = 5000;
const SLIDE_MS = 200;
const COLLAPSE_MS = 180;
const EDGE_PX = 24;

function amountText(row: Receipt): string {
  if (row.amount == null || !Number.isFinite(Number(row.amount))) return "";
  const code = (row.currency || "USD").toUpperCase();
  if (code === "USD") return usd(Number(row.amount));
  // The currency comes from an email: an unknown code must not crash the page.
  try {
    return Number(row.amount).toLocaleString("en-US", { style: "currency", currency: code });
  } catch (e) {
    return Number(row.amount).toFixed(2) + " " + String(code).slice(0, 8);
  }
}

function txnAmountText(m: Match): string {
  return m.txn_amount == null ? "" : amountLabel(m.txn_amount).text;
}

function txnName(m: Match): string {
  return (m.txn_merchant || m.txn_name || m.transaction_id || "transaction").trim();
}

function txnLine(m: Match): string {
  const when = prettyDate((m.txn_posted || "").slice(0, 10)) || (m.txn_posted || "");
  return [when, txnName(m), txnAmountText(m)].filter(Boolean).join(" · ");
}

function subjectText(row: Receipt): string {
  return (row.subject || "").trim() || "(no subject)";
}

// One gray line under the subject: the memo if there is one, else the amount and merchant.
function snippetText(row: Receipt): string {
  const memo = (row.memo || "").replace(/\s+/g, " ").trim();
  if (memo && !/^https?:\/\//i.test(memo)) return memo;
  const bits = [amountText(row), row.direction ? (row.direction === "in" ? "Money in" : "Money out") : ""].filter(Boolean);
  if (bits.length) return bits.join(" · ");
  return memo || "No details";
}

function StatusChip(props: { row: Receipt }) {
  const kind = chipKind(props.row);
  let text = "";
  let color = "var(--text2)";
  let bg = "var(--surface)";
  if (kind === "matched") {
    const m = bestMatch(props.row);
    const amt = m ? txnAmountText(m) : "";
    text = "Matched" + (amt ? " · " + amt : "");
    color = "var(--success)";
    bg = "color-mix(in srgb, var(--success) 14%, transparent)";
  } else if (kind === "suggested") {
    text = "Suggested match";
    color = "var(--accent)";
    bg = "color-mix(in srgb, var(--accent) 14%, transparent)";
  } else if (kind === "ambiguous") {
    text = "Several matches";
    color = "var(--accent)";
    bg = "color-mix(in srgb, var(--accent) 14%, transparent)";
  } else if (kind === "not_receipt") {
    text = "Not a receipt";
  } else if (kind === "deleted") {
    text = "Deleted";
  } else {
    text = "Unmatched";
  }
  return (
    <span style={{ display: "inline-flex", alignItems: "center", maxWidth: "100%", padding: "1px 7px", borderRadius: 6, background: bg, color,
      fontSize: 11, lineHeight: "16px", fontWeight: 650, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{text}</span>
  );
}

function Avatar(props: { name: string; size?: number }) {
  const s = props.size || 40;
  return (
    <span aria-hidden="true" style={{ width: s, height: s, flex: "0 0 " + s + "px", borderRadius: "50%", ...tileStyle(senderHue(props.name)),
      display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: Math.round(s * 0.44), fontWeight: 600, lineHeight: 1 }}>
      {senderInitial(props.name)}
    </span>
  );
}

function TrashIcon(props: { size?: number }) {
  return <Icon size={props.size || 22}><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></Icon>;
}

// Gmail-style swipe to delete, either direction. Pointer events cover touch, mouse and pen.
// touch-action: pan-y lets the browser keep vertical scrolling; a mostly-vertical move ends
// the swipe. Past about a third of the row the swipe is "armed" (the trash grows); letting go
// then slides the row away and deletes it. Letting go earlier slides the row back.
function SwipeDelete(props: { enabled: boolean; onDelete: () => void; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const axis = useRef<"" | "h" | "v">("");
  const moved = useRef(false);
  const armedRef = useRef(false);
  const leavingRef = useRef(false);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [armed, setArmed] = useState(false);
  const [leaving, setLeaving] = useState<0 | 1 | -1>(0);
  const [height, setHeight] = useState<number | null>(null);
  const timers = useRef<number[]>([]);
  useEffect(() => () => { timers.current.forEach((t) => window.clearTimeout(t)); }, []);

  const trigger = () => Math.min(170, Math.max(100, (box.current?.offsetWidth || 360) * 0.35));

  const reset = () => {
    start.current = null;
    axis.current = "";
    armedRef.current = false;
    setArmed(false);
    setDragging(false);
    setDx(0);
  };

  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!props.enabled || leavingRef.current) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // Leave the screen edges to Android's Back gesture: a touch that starts there never swipes.
    if (e.pointerType !== "mouse") {
      const w = window.innerWidth || 360;
      if (e.clientX < EDGE_PX || e.clientX > w - EDGE_PX) return;
    }
    start.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
    axis.current = "";
  };
  const move = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = start.current;
    if (!s || s.id !== e.pointerId || axis.current === "v") return;
    // A mouse moving over the row with no button held (the press ended outside it) is not a drag.
    if (e.pointerType === "mouse" && e.buttons === 0) { reset(); return; }
    const mx = e.clientX - s.x;
    const my = e.clientY - s.y;
    if (!axis.current) {
      if (Math.abs(mx) < 10 && Math.abs(my) < 10) return;
      if (Math.abs(my) >= Math.abs(mx)) { axis.current = "v"; return; }
      axis.current = "h";
      moved.current = true;
      setDragging(true);
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) {}
    }
    const width = box.current?.offsetWidth || 360;
    const t = trigger();
    const mag = Math.abs(mx);
    // Follows the finger, with resistance past the trigger point.
    const shown = mag <= t ? mag : t + (mag - t) * 0.6;
    setDx(Math.sign(mx) * Math.min(width, shown));
    const nowArmed = mag >= t;
    if (nowArmed !== armedRef.current) {
      armedRef.current = nowArmed;
      setArmed(nowArmed);
      if (nowArmed) { try { navigator.vibrate?.(12); } catch (err) {} }
    }
  };
  const up = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = start.current;
    if (!s || s.id !== e.pointerId) return;
    const fire = axis.current === "h" && armedRef.current;
    const dir: 1 | -1 = dx >= 0 ? 1 : -1;
    if (moved.current) window.setTimeout(() => { moved.current = false; }, 120);
    if (fire) {
      leavingRef.current = true;
      start.current = null;
      setDragging(false);
      setLeaving(dir);
      const width = box.current?.offsetWidth || 360;
      setDx(dir * width);
      // Pin the current height first so the collapse to 0 can animate.
      timers.current.push(window.setTimeout(() => {
        setHeight(box.current?.offsetHeight || 0);
        requestAnimationFrame(() => requestAnimationFrame(() => setHeight(0)));
      }, SLIDE_MS));
      timers.current.push(window.setTimeout(() => props.onDelete(), SLIDE_MS + COLLAPSE_MS));
      return;
    }
    reset();
  };
  const cancel = () => { if (!leavingRef.current) reset(); };
  // Android may take the gesture over for its Back swipe (from the screen edge); the browser then
  // cancels the pointer. If the swipe was already armed, finish the delete like letting go.
  const cancelled = (e: React.PointerEvent<HTMLDivElement>) => {
    if (axis.current === "h" && armedRef.current && !leavingRef.current) up(e);
    else cancel();
  };

  const dir = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const collapsed = height === 0;
  return (
    <div ref={box} data-receipt-swipe style={{ position: "relative", overflow: "hidden", touchAction: "pan-y",
      maxHeight: height == null ? undefined : height, opacity: collapsed ? 0 : 1,
      transition: "max-height " + COLLAPSE_MS + "ms ease, opacity " + COLLAPSE_MS + "ms ease" }}>
      <div aria-hidden="true" style={{ position: "absolute", inset: 0, zIndex: 0, display: dir ? "flex" : "none", alignItems: "center",
        justifyContent: dir > 0 ? "flex-start" : "flex-end", padding: "0 24px", background: "var(--danger)", color: "var(--bg)" }}>
        <span style={{ display: "inline-flex", transform: armed || leaving ? "scale(1.25)" : "scale(1)", transition: "transform .12s" }}><TrashIcon /></span>
      </div>
      <div
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancelled}
        onDragStart={(e) => e.preventDefault()}
        onClickCapture={(e) => { if (moved.current || leavingRef.current) { e.preventDefault(); e.stopPropagation(); } }}
        style={{ position: "relative", zIndex: 1, background: "var(--bg)", transform: "translateX(" + dx + "px)",
          transition: dragging ? "none" : "transform " + SLIDE_MS + "ms ease-out", touchAction: "pan-y" }}>
        {props.children}
      </div>
    </div>
  );
}

function InboxRow(props: { row: Receipt; now: Date; onOpen: () => void }) {
  const row = props.row;
  const sender = senderName(row);
  const bold = isBold(row);
  return (
    <button type="button" onClick={props.onOpen} aria-label={"Open email: " + sender + ", " + subjectText(row)}
      style={{ display: "flex", gap: 14, alignItems: "flex-start", width: "100%", minHeight: 72, padding: "12px 16px", boxSizing: "border-box",
        border: 0, borderBottom: "1px solid var(--hairline)", background: "transparent", color: "var(--text)", textAlign: "left", cursor: "pointer", font: "inherit" }}>
      <Avatar name={sender} />
      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 1 }}>
        <span style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 15, fontWeight: bold ? 700 : 500, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{sender}</span>
          <span style={{ flex: "0 0 auto", fontSize: 12, fontWeight: bold ? 700 : 500, color: bold ? "var(--text)" : "var(--text2)" }}>{inboxTime(row.received_at, props.now)}</span>
        </span>
        <span style={{ fontSize: 14, fontWeight: bold ? 650 : 400, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{subjectText(row)}</span>
        <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 14, color: "var(--text2)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{snippetText(row)}</span>
          <StatusChip row={row} />
        </span>
      </span>
    </button>
  );
}

const iconBtn: React.CSSProperties = {
  width: 44, height: 44, flex: "0 0 44px", display: "inline-flex", alignItems: "center", justifyContent: "center",
  border: 0, borderRadius: "50%", background: "transparent", color: "var(--text)", cursor: "pointer", padding: 0,
};

function memoNode(row: Receipt) {
  const memo = (row.memo || "").trim();
  if (!memo) return null;
  if (row.parse_status === "gmail_verify" && /^https:\/\/mail\.google\.com\//i.test(memo)) {
    return <a href={memo} target="_blank" rel="noreferrer" style={{ color: "var(--accent)", overflowWrap: "anywhere" }}>{memo}</a>;
  }
  return <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{memo}</span>;
}

function DetailLine(props: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: "flex", gap: 12, padding: "8px 0", borderBottom: "1px solid var(--hairline)", fontSize: 14 }}>
      <span style={{ flex: "0 0 96px", color: "var(--text2)" }}>{props.label}</span>
      <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{props.children}</span>
    </div>
  );
}

function EmailView(props: {
  row: Receipt; busy: boolean; canDelete: boolean;
  onBack: () => void; onDelete: () => void; onRestore: () => void;
  onMatch: (m: Match, status: "accepted" | "rejected") => void;
}) {
  const row = props.row;
  const sender = senderName(row);
  const from = parseFrom(row.from_addr);
  const matches = activeMatches(row);
  const purchaseDay = row.txn_date && row.txn_date.length >= 10 ? prettyDate(row.txn_date.slice(0, 10)) : "";
  return (
    <div data-screen="receipt-email">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", margin: "0 -10px", minHeight: 52 }}>
        <button type="button" aria-label="Back to inbox" onClick={props.onBack} style={iconBtn}>
          <Icon size={24}><path d="M19 12H5M12 19l-7-7 7-7" /></Icon>
        </button>
        {row.dismissed ? (
          <button type="button" style={linkBtn} disabled={props.busy} onClick={props.onRestore}>Bring back</button>
        ) : props.canDelete ? (
          <button type="button" aria-label="Delete email" title="Delete" disabled={props.busy} onClick={props.onDelete} style={iconBtn}><TrashIcon /></button>
        ) : null}
      </div>

      <div style={{ display: "flex", alignItems: "flex-start", gap: 10, margin: "6px 0 14px" }}>
        <h2 style={{ flex: 1, minWidth: 0, margin: 0, fontSize: 21, lineHeight: "28px", fontWeight: 500, overflowWrap: "anywhere" }}>{subjectText(row)}</h2>
        <span style={{ flex: "0 0 auto", marginTop: 4 }}><StatusChip row={row} /></span>
      </div>

      <div style={{ display: "flex", gap: 12, alignItems: "center", paddingBottom: 14, borderBottom: "1px solid var(--hairline)" }}>
        <Avatar name={sender} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
            <span style={{ flex: 1, minWidth: 0, fontSize: 15, fontWeight: 700, overflowWrap: "anywhere" }}>{sender}</span>
            <span style={{ flex: "0 0 auto", fontSize: 12, color: "var(--text2)" }}>{fullTime(row.received_at)}</span>
          </div>
          <div style={{ fontSize: 13, color: "var(--text2)", overflowWrap: "anywhere" }}>
            {from.address ? "from " + from.address + " · " : ""}to me
          </div>
        </div>
      </div>

      <div style={{ padding: "16px 0", fontSize: 15, lineHeight: "22px" }}>
        {memoNode(row) || <span style={muted}>No extra text was saved from this email.</span>}
      </div>

      {amountText(row) || row.merchant || row.counterparty || purchaseDay || row.direction ? (
      <div style={{ ...card, padding: "4px 14px", marginBottom: 16 }}>
        {amountText(row) ? <DetailLine label="Amount">{amountText(row)}</DetailLine> : null}
        {row.merchant ? <DetailLine label="Merchant">{row.merchant}</DetailLine> : null}
        {row.counterparty && row.counterparty !== row.merchant ? <DetailLine label="Counterparty">{row.counterparty}</DetailLine> : null}
        {purchaseDay ? <DetailLine label="Purchase date">{purchaseDay}</DetailLine> : null}
        {row.direction ? <DetailLine label="Direction">{row.direction === "in" ? "Money in" : "Money out"}</DetailLine> : null}
      </div>
      ) : null}

      <h3 style={{ margin: "0 0 8px", fontSize: 15, fontWeight: 700 }}>Linked transaction</h3>
      {matches.length === 0 ? (
        <p style={muted}>{row.parse_status === "gmail_verify" ? "This is Gmail's forwarding confirmation, not a receipt." : "No transaction is linked to this email."}</p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {matches.map((m) => (
            <div key={String(m.transaction_id) + String(m.status)} style={{ ...card, display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <span style={{ flex: "1 1 180px", minWidth: 0, fontSize: 14, overflowWrap: "anywhere" }}>
                {txnLine(m)}
                <span style={{ display: "block", fontSize: 12, color: "var(--text2)", marginTop: 2 }}>
                  {m.status === "accepted" ? "Matched" : m.status === "ambiguous" ? "One of several possible matches" : "Suggested match"}
                  {m.txn_category ? " · " + m.txn_category : ""}
                </span>
              </span>
              {(m.status === "suggested" || m.status === "ambiguous") ? (
                <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <button type="button" style={btn} disabled={props.busy} onClick={() => props.onMatch(m, "accepted")}>Accept</button>
                  <button type="button" style={linkBtn} disabled={props.busy} onClick={() => props.onMatch(m, "rejected")}>Reject</button>
                </span>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

type Snack = { ids: number[]; key: number };

export default function ReceiptsPage() {
  const [rows, setRows] = useState<Receipt[] | null>(null);
  const [hiddenRows, setHiddenRows] = useState<Receipt[] | null>(null);
  const [ready, setReady] = useState(true);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [dismissReady, setDismissReady] = useState(false);
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<number | null>(() => emailIdFromSearch(window.location.search));
  // Rows deleted on screen but not yet (or just) confirmed by the server, so they vanish at once.
  const [gone, setGone] = useState<number[]>([]);
  const [snack, setSnack] = useState<Snack | null>(null);
  useEffect(() => {
    const before = document.title;
    document.title = "Receipts · Budget";
    return () => { document.title = before; };
  }, []);
  const now = useRef(new Date());
  const listScroll = useRef(0);

  const applyList = (data: any, hidden: boolean) => {
    setReady(!(data && data.ready === false));
    const list = Array.isArray(data && data.receipts) ? data.receipts : [];
    if (hidden) {
      // ?hidden=1 returns everything; keep only the hidden ones for the "Deleted" view.
      setHiddenRows(list.filter((r: Receipt) => r.dismissed || r.parse_status === "gmail_verify"));
    } else {
      setRows(list);
    }
    setHiddenCount(Number(data && data.hidden) || 0);
    setDismissReady(!!(data && data.dismiss_ready));
  };

  const load = (hidden = showHidden) => api("/api/books/receipts" + (hidden ? "?hidden=1" : "")).then((data) => {
    applyList(data, hidden);
    setErr("");
  }).catch((e) => {
    setErr(explain(e));
    if (hidden) setHiddenRows([]); else setRows([]);
  });

  useEffect(() => { load(showHidden).catch(() => {}); }, [showHidden]);

  // Keep the opened email in sync with the URL (tap a row pushes ?email=id; Back pops it).
  useEffect(() => {
    const sync = () => setOpenId(emailIdFromSearch(window.location.search));
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  // If a linked email is hidden (deleted), fetch the hidden list so it can still be shown.
  useEffect(() => {
    if (openId == null || rows == null) return;
    if (rows.some((r) => r.id === openId)) return;
    if (hiddenRows != null) return;
    api("/api/books/receipts?hidden=1").then((data) => {
      const list = Array.isArray(data && data.receipts) ? data.receipts : [];
      setHiddenRows(list.filter((r: Receipt) => r.dismissed || r.parse_status === "gmail_verify"));
    }).catch(() => setHiddenRows([]));
  }, [openId, rows, hiddenRows]);

  const openEmail = (id: number) => {
    listScroll.current = window.scrollY;
    try {
      history.pushState({ bxReceiptEmail: id }, "", window.location.pathname + searchWithEmail(window.location.search, id) + window.location.hash);
    } catch (e) {}
    setOpenId(id);
    window.scrollTo(0, 0);
  };
  const closeEmail = () => {
    try {
      if (history.state && history.state.bxReceiptEmail) { history.back(); return; }
      history.replaceState(history.state, "", window.location.pathname + searchWithEmail(window.location.search, null) + window.location.hash);
    } catch (e) {}
    setOpenId(null);
  };
  // After the opened email is deleted, show the list without adding a history entry, so Back
  // doesn't reopen the deleted email. If this email was pushed from the list, drop its entry
  // (Back then goes wherever the list came from). If it was opened from a direct link, just
  // swap the URL to the list and keep that entry, so Back still leaves the site normally.
  const closeAfterDelete = () => {
    try {
      if (history.state && history.state.bxReceiptEmail) { history.back(); return; }
      history.replaceState(history.state, "", window.location.pathname + searchWithEmail(window.location.search, null) + window.location.hash);
    } catch (e) {}
    setOpenId(null);
  };

  useLayoutEffect(() => {
    if (openId == null) window.scrollTo(0, listScroll.current);
  }, [openId]);

  // Snackbar timer: 5 seconds after the latest delete.
  useEffect(() => {
    if (!snack) return;
    const t = window.setTimeout(() => setSnack(null), SNACK_MS);
    return () => window.clearTimeout(t);
  }, [snack]);

  // The server call for each delete, so Undo can wait for it: an Undo that reached the server
  // before the delete would be overwritten by the delete.
  const pending = useRef(new Map<number, Promise<boolean>>());

  const softDelete = (id: number, fromEmail: boolean) => {
    setGone((g) => (g.includes(id) ? g : g.concat(id)));
    setSnack((s) => ({ ids: (s ? s.ids : []).concat(id), key: Date.now() }));
    setErr("");
    if (fromEmail) closeAfterDelete();
    const job = api("/api/books/receipts/dismiss", { id, dismissed: true }).then(() => true).catch((e) => {
      setErr(explain(e));
      setGone((g) => g.filter((x) => x !== id));
      setSnack((s) => (s ? { ...s, ids: s.ids.filter((x) => x !== id) } : s));
      return false;
    }).then((ok) => {
      setHiddenRows(null);
      load().catch(() => {});
      return ok;
    });
    pending.current.set(id, job);
  };

  // Suggestions cleared by a delete come back once matching runs again (it skips dismissed receipts).
  const rematch = () => api("/api/books/receipts/match", {}).catch(() => {});

  const undoDelete = async () => {
    const ids = snack ? snack.ids : [];
    setSnack(null);
    if (!ids.length) return;
    setBusy(true);
    try {
      for (const id of ids) {
        const job = pending.current.get(id);
        if (job && !(await job)) continue; // the delete failed, so the row is already back
        pending.current.delete(id);
        await api("/api/books/receipts/dismiss", { id, dismissed: false });
      }
      await rematch();
      setGone((g) => g.filter((x) => !ids.includes(x)));
      setHiddenRows(null);
      await load();
    } catch (e) {
      setErr(explain(e));
    } finally { setBusy(false); }
  };

  const restore = async (id: number) => {
    setBusy(true); setErr("");
    try {
      await api("/api/books/receipts/dismiss", { id, dismissed: false });
      await rematch();
      setGone((g) => g.filter((x) => x !== id));
      setHiddenRows(null);
      await load();
    } catch (e) {
      setErr(explain(e));
    } finally { setBusy(false); }
  };

  const setMatch = async (row: Receipt, match: Match, status: "accepted" | "rejected") => {
    setBusy(true); setErr("");
    try {
      await api("/api/books/receipts/matches", { receipt_id: row.id, transaction_id: match.transaction_id, status });
      await load();
      if (showHidden || row.dismissed) setHiddenRows(null);
    } catch (e) {
      setErr(explain(e));
    } finally { setBusy(false); }
  };

  const list = showHidden ? hiddenRows : rows;
  const visible = (list || []).filter((r) => !gone.includes(r.id)).filter((r) => matchesQuery(r, query));
  const opened = openId == null ? null
    : (rows || []).find((r) => r.id === openId) || (hiddenRows || []).find((r) => r.id === openId) || null;
  const openedLookupDone = openId != null && rows != null && (rows.some((r) => r.id === openId) || hiddenRows != null);

  const snackbar = snack && snack.ids.length ? (
    <div role="status" aria-live="polite" style={{ position: "fixed", left: 12, right: 12, bottom: "calc(var(--bx-nav-h, 64px) + 12px)", zIndex: 80,
      maxWidth: 560, margin: "0 auto", display: "flex", alignItems: "center", gap: 8, padding: "6px 8px 6px 16px", borderRadius: 10,
      background: "var(--surface)", color: "var(--text)", border: "1px solid var(--hairline)", boxShadow: "0 4px 18px rgba(0,0,0,.28)" }}>
      <span style={{ flex: 1, minWidth: 0, fontSize: 14 }}>{snack.ids.length > 1 ? snack.ids.length + " deleted" : "Deleted"}</span>
      <button type="button" disabled={busy} onClick={() => undoDelete()}
        style={{ minHeight: 40, padding: "0 12px", border: 0, borderRadius: 8, background: "transparent", color: "var(--accent)", font: "700 14px var(--font)", cursor: "pointer" }}>Undo</button>
    </div>
  ) : null;

  if (openId != null) {
    return (
      <div data-screen="receipts" style={{ ...pageStyle, gap: 0 }}>
        {err ? <Banner text={err} /> : null}
        {opened ? (
          <EmailView row={opened} busy={busy} canDelete={dismissReady}
            onBack={closeEmail}
            onDelete={() => softDelete(opened.id, true)}
            onRestore={() => restore(opened.id)}
            onMatch={(m, status) => setMatch(opened, m, status)} />
        ) : openedLookupDone ? (
          <>
            <div style={{ margin: "0 -10px" }}>
              <button type="button" aria-label="Back to inbox" onClick={closeEmail} style={iconBtn}><Icon size={24}><path d="M19 12H5M12 19l-7-7 7-7" /></Icon></button>
            </div>
            <Empty text="This email isn't in the list anymore." />
          </>
        ) : <Loading text="Loading email…" />}
        {snackbar}
      </div>
    );
  }

  return (
    <div data-screen="receipts" style={{ ...pageStyle, gap: 10 }}>
      <div style={{ position: "relative" }}>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--text2)" strokeWidth="2.2" strokeLinecap="round" style={{ position: "absolute", left: 16, top: 14 }}><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.6-3.6" /></svg>
        <input type="search" aria-label="Search receipts" placeholder="Search receipts" value={query} onChange={(e) => setQuery(e.target.value)}
          style={{ width: "100%", boxSizing: "border-box", height: 46, borderRadius: 23, border: "1px solid transparent", background: "var(--surface)", color: "var(--text)",
            font: "400 16px var(--font)", paddingLeft: 46, paddingRight: query ? 46 : 16, outlineOffset: 2 }} />
        {query ? (
          <button type="button" aria-label="Clear search" onClick={() => setQuery("")}
            style={{ position: "absolute", right: 2, top: 1, width: 44, height: 44, border: 0, background: "transparent", color: "var(--text2)", fontSize: 22, cursor: "pointer" }}>×</button>
        ) : null}
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 28 }}>
        <span style={{ fontSize: 12, fontWeight: 700, letterSpacing: ".06em", textTransform: "uppercase", color: "var(--text2)" }}>{showHidden ? "Deleted and hidden" : "Inbox"}</span>
        {hiddenCount > 0 || showHidden ? (
          <button type="button" style={{ ...linkBtn, minHeight: 32 }} onClick={() => { setQuery(""); setShowHidden(!showHidden); }}>
            {showHidden ? "Back to inbox" : "Deleted and hidden (" + hiddenCount + ")"}
          </button>
        ) : null}
      </div>

      {err ? <Banner text={err} /> : null}
      {!ready ? <Banner text="Receipts need the 0011 database update before you can use this list." tone="warn" /> : null}
      {list == null ? <Loading text="Loading receipts…" /> : null}
      {list && visible.length === 0 && ready ? (
        <Empty text={query ? "No receipts match your search." : showHidden ? "No deleted or hidden receipts." : hiddenCount > 0 ? "Your inbox is empty. Deleted receipts are under Deleted and hidden." : "No receipts yet. Forward a receipt email to your receipts address."} />
      ) : null}

      {visible.length > 0 ? (
        // Full-bleed list: cancel the page's 16px side padding so rows and dividers reach the edges.
        <div role="list" style={{ margin: "0 -16px", borderTop: "1px solid var(--hairline)" }}>
          {visible.map((row) => (
            <div role="listitem" key={row.id}>
              <SwipeDelete enabled={dismissReady && !row.dismissed} onDelete={() => softDelete(row.id, false)}>
                <InboxRow row={row} now={now.current} onOpen={() => openEmail(row.id)} />
              </SwipeDelete>
            </div>
          ))}
        </div>
      ) : null}
      {dismissReady && visible.length > 0 && !showHidden ? (
        <p style={{ ...muted, fontSize: 12, textAlign: "center", marginTop: 4 }}>Swipe a row left or right to delete it.</p>
      ) : null}
      {snackbar}
    </div>
  );
}
