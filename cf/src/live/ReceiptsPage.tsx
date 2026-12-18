import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, explain } from "./api";
import { prettyDate, usd, amountLabel, tileStyle } from "./format";
import { Banner, Empty, Icon, Loading, PageHeader, btn, card, linkBtn, muted, pageStyle, primary } from "./ui";
import { TransactionSheet } from "./TransactionRow";
import {
  InboxMatch as Match, InboxReceipt as Receipt, InboxTab, activeMatches, bestMatch, chipKind, emailIdFromSearch, fullTime,
  dateWord, inTab, isBold, isHiddenReceipt, matchesQuery, noMatchText, rowDates, parseFrom, receivedDay, searchWithEmail, senderHue, senderInitial, senderName, tabCounts,
} from "./receipts_inbox";

// Receipts (revamped 2026-12-18): tabs To review / No match / Matched / All, rows grouped by
// the day they arrived, each row showing its amount and the bank charge it goes with. A
// suggested charge is confirmed or turned down right on the row ("Match" / "Not it"); the opened
// email leads with the amount and the charge, then the email itself.
// Earlier design, still true (owner's request, 2026-12-07):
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

function subjectText(row: Receipt): string {
  return (row.subject || "").trim() || "(no subject)";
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

function chargeText(m: Match): string {
  const when = prettyDate((m.txn_posted || "").slice(0, 10));
  return [txnName(m), when, txnAmountText(m)].filter(Boolean).join(" · ");
}

// The line under a row's subject: what the receipt goes with, or what it is waiting for.
// Tapping the charge opens the same transaction view as the Transactions page.
function RowMatchLine(props: { row: Receipt; onMatch: (m: Match, status: "accepted" | "rejected") => void; onCharge: (transactionId: string) => void }) {
  const { row } = props;
  const kind = chipKind(row);
  const m = bestMatch(row);
  const line = (color: string, text: string, icon?: React.ReactNode) => (
    <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, fontSize: 13, color }}>
      {icon}<span style={{ minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{text}</span>
    </span>
  );
  const chargeBtn = (mm: Match, children: React.ReactNode, extra?: React.CSSProperties) => (
    <button type="button" data-open-charge={mm.transaction_id} aria-label={"Open bank charge: " + chargeText(mm)}
      onClick={(e) => { e.stopPropagation(); if (mm.transaction_id) props.onCharge(mm.transaction_id); }}
      style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", minHeight: 32, padding: 0, border: 0, background: "transparent", color: "inherit", font: "inherit", textAlign: "left", cursor: "pointer", ...extra }}>
      {children}
    </button>
  );
  if (kind === "matched" && m) return chargeBtn(m, <>{line("var(--success)", "Matched · " + chargeText(m), <Icon size={14}><path d="m5 12 5 5L20 7" /></Icon>)}<Chevron /></>);
  if (kind === "suggested" && m) {
    return (
      <span style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4, padding: "8px 10px", borderRadius: 10, background: "color-mix(in srgb, var(--accent) 9%, transparent)" }}>
        <span style={{ fontSize: 13, color: "var(--text2)" }}>Looks like this bank charge:</span>
        {chargeBtn(m, <><span style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: 600, overflowWrap: "anywhere" }}>{chargeText(m)}</span><Chevron /></>)}
        <span style={{ display: "flex", gap: 8 }}>
          <button type="button" onClick={(e) => { e.stopPropagation(); props.onMatch(m, "accepted"); }}
            style={{ ...primary, minHeight: 36, padding: "0 16px", display: "inline-flex", alignItems: "center", fontSize: 14 }}>Match</button>
          <button type="button" onClick={(e) => { e.stopPropagation(); props.onMatch(m, "rejected"); }}
            style={{ ...btn, minHeight: 36, padding: "0 14px", display: "inline-flex", alignItems: "center", fontSize: 14 }}>Not it</button>
        </span>
      </span>
    );
  }
  if (row.parse_status === "not_receipt") return line("var(--text2)", (row.memo || "Not a receipt").replace(/^Not a receipt: /, "Not a receipt · "));
  if (kind === "ambiguous") {
    const n = activeMatches(row).length;
    return line("var(--accent)", n + " charges could match · tap to pick one");
  }
  return line("var(--text2)", noMatchText(row));
}

function Chevron() {
  return <span aria-hidden="true" style={{ display: "inline-flex", flex: "0 0 auto", color: "var(--text2)" }}><Icon size={14}><path d="m9 6 6 6-6 6" /></Icon></span>;
}

function InboxRow(props: { row: Receipt; now: Date; onOpen: () => void; onMatch: (m: Match, status: "accepted" | "rejected") => void; onCharge: (transactionId: string) => void }) {
  const dates = rowDates(props.row, props.now);
  const row = props.row;
  const sender = senderName(row);
  const bold = isBold(row);
  const amt = amountText(row);
  return (
    // The whole row opens the email; the sender/subject part is the real (keyboard) button, and
    // Match / Not it are separate buttons that do not open it.
    <div onClick={props.onOpen}
      style={{ display: "flex", gap: 14, alignItems: "flex-start", width: "100%", minHeight: 72, padding: "12px 16px", boxSizing: "border-box",
        borderBottom: "1px solid var(--hairline)", background: "transparent", color: "var(--text)", textAlign: "left", cursor: "pointer" }}>
      <Avatar name={sender} />
      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        <button type="button" aria-label={"Open email: " + sender + ", " + subjectText(row)} onClick={(e) => { e.stopPropagation(); props.onOpen(); }}
          style={{ display: "flex", flexDirection: "column", gap: 2, width: "100%", padding: 0, border: 0, background: "transparent", color: "inherit", font: "inherit", textAlign: "left", cursor: "pointer" }}>
        <span style={{ display: "flex", alignItems: "baseline", gap: 8, width: "100%" }}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 15, fontWeight: bold ? 700 : 550, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{sender}</span>
          <span style={{ flex: "0 0 auto", fontSize: 15, fontWeight: 650, fontVariantNumeric: "tabular-nums" }}>{amt || <span style={{ fontSize: 12, fontWeight: 500, color: "var(--text2)" }}>No amount</span>}</span>
        </span>
        <span style={{ display: "block", maxWidth: "100%", fontSize: 14, color: "var(--text2)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{subjectText(row)}</span>
        {dates ? <span style={{ display: "block", fontSize: 12, color: "var(--text2)", fontVariantNumeric: "tabular-nums" }}>{dates}</span> : null}
        </button>
        <RowMatchLine row={row} onMatch={props.onMatch} onCharge={props.onCharge} />
      </span>
    </div>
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

// A small label that says where a piece of information comes from.
function SourceTag(props: { kind: "email" | "bank" | "site" }) {
  const t = props.kind === "email" ? "From the email" : props.kind === "bank" ? "From your bank" : "What the site read from it";
  const icon = props.kind === "email"
    ? <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></>
    : props.kind === "bank"
      ? <><path d="M3 10h18M5 10v8M9 10v8M15 10v8M19 10v8M3 20h18M12 3l9 5H3z" /></>
      : <><path d="M12 3v3M12 18v3M3 12h3M18 12h3" /><circle cx="12" cy="12" r="4" /></>;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase", color: "var(--text2)" }}>
      <Icon size={14}>{icon}</Icon>{t}
    </span>
  );
}

function EmailView(props: {
  row: Receipt; busy: boolean; canDelete: boolean;
  onBack: () => void; onDelete: () => void; onRestore: () => void;
  onMatch: (m: Match, status: "accepted" | "rejected") => void;
  onCharge: (transactionId: string) => void;
}) {
  const row = props.row;
  const sender = senderName(row);
  const from = parseFrom(row.from_addr);
  const matches = activeMatches(row);
  const day = row.txn_date && row.txn_date.length >= 10 ? prettyDate(row.txn_date.slice(0, 10)) : "";
  const amt = amountText(row);
  const whoRead = (row.counterparty || row.merchant || "").trim();
  const section: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 8, marginBottom: 18 };
  return (
    <div data-screen="receipt-email">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", margin: "0 -10px", minHeight: 52 }}>
        <button type="button" aria-label="Back to inbox" onClick={props.onBack} style={iconBtn}>
          <Icon size={24}><path d="M19 12H5M12 19l-7-7 7-7" /></Icon>
        </button>
        {row.dismissed || row.parse_status === "not_receipt" ? (
          <button type="button" style={linkBtn} disabled={props.busy} onClick={props.onRestore}>{row.parse_status === "not_receipt" && !row.dismissed ? "It is a receipt" : "Bring back"}</button>
        ) : props.canDelete ? (
          <button type="button" aria-label="Delete email" title="Delete" disabled={props.busy} onClick={props.onDelete} style={iconBtn}><TrashIcon /></button>
        ) : null}
      </div>

      {/* 1. The email as it arrived: its own subject, sender and time. Nothing here is guessed. */}
      <div style={section}>
        <SourceTag kind="email" />
        <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
          <Avatar name={sender} size={44} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 17, fontWeight: 700, overflowWrap: "anywhere" }}>{subjectText(row)}</div>
            <div style={{ fontSize: 13, color: "var(--text2)", overflowWrap: "anywhere" }}>{from.name && from.address ? from.name + " <" + from.address + ">" : from.address || from.name || "Unknown sender"}</div>
            <div style={{ fontSize: 13, color: "var(--text2)" }}>{fullTime(row.received_at)}</div>
          </div>
        </div>
      </div>

      {/* 2. What the site pulled out of that email. */}
      <div style={section}>
        <SourceTag kind="site" />
        <div style={{ ...card, padding: "4px 14px" }}>
          <DetailLine label="Amount">{amt || <span style={muted}>Not found</span>}</DetailLine>
          <DetailLine label={dateWord(row)}>{day || <span style={muted}>Not found</span>}</DetailLine>
          <DetailLine label="Who">{whoRead || <span style={muted}>Not found</span>}</DetailLine>
          <DetailLine label="Money">{row.direction === "in" ? "Coming in" : row.direction === "out" ? "Going out" : <span style={muted}>Not sure</span>}</DetailLine>
          {(row.memo || "").trim() && row.memo !== row.subject ? <DetailLine label={row.direction === "in" || row.counterparty ? "Memo" : "Items"}>{memoNode(row)}</DetailLine> : null}
          <p style={{ ...muted, fontSize: 12, margin: "8px 0" }}>The site reads these from the email when it arrives and uses them to file the bank charge. Only these details and the subject are kept, not the full email.</p>
        </div>
      </div>

      {/* 3. The bank charge it goes with. Tap it for the usual transaction view. */}
      <div style={section}>
        <SourceTag kind="bank" />
        {matches.length === 0 ? (
          <div style={card}>
            <p style={muted}>{row.parse_status === "gmail_verify" ? "This is Gmail's forwarding confirmation, not a receipt."
              : row.parse_status === "not_receipt" ? "This email doesn't look like a receipt (" + (row.memo || "").replace(/^Not a receipt: /, "") + "), so it is hidden and never matched. Tap \u201cIt is a receipt\u201d at the top if that's wrong."
              : noMatchText(row) + ". Receipts are checked again after every bank sync."}</p>
          </div>
        ) : (
          <>
            {matches.length > 1 && matches.some((m) => m.status !== "accepted") ? <p style={muted}>Several charges could be this one. Pick the right one.</p> : null}
            {matches.map((m) => (
              <div key={String(m.transaction_id) + String(m.status)} style={{ ...card, display: "flex", flexDirection: "column", gap: 10,
                ...(m.status === "accepted" ? { borderColor: "color-mix(in srgb, var(--success) 45%, transparent)" } : {}) }}>
                <button type="button" data-open-charge={m.transaction_id} onClick={() => m.transaction_id && props.onCharge(m.transaction_id)}
                  style={{ display: "flex", gap: 10, alignItems: "center", width: "100%", padding: 0, border: 0, background: "transparent", color: "inherit", font: "inherit", textAlign: "left", cursor: "pointer" }}>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: "block", fontSize: 15, fontWeight: 650, overflowWrap: "anywhere" }}>{txnName(m)}</span>
                    <span style={{ display: "block", fontSize: 13, color: "var(--text2)" }}>
                      {[prettyDate((m.txn_posted || "").slice(0, 10)), m.txn_category || "", m.status === "accepted" ? "Matched" : m.status === "ambiguous" ? "Possible match" : "Suggested match"].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  <span style={{ flex: "0 0 auto", fontSize: 15, fontWeight: 650, fontVariantNumeric: "tabular-nums" }}>{txnAmountText(m)}</span>
                  <Chevron />
                </button>
                {(m.status === "suggested" || m.status === "ambiguous") ? (
                  <span style={{ display: "flex", gap: 8 }}>
                    <button type="button" style={{ ...primary, flex: 1 }} onClick={() => props.onMatch(m, "accepted")}>Match</button>
                    <button type="button" style={{ ...btn, flex: 1 }} onClick={() => props.onMatch(m, "rejected")}>Not it</button>
                  </span>
                ) : null}
              </div>
            ))}
          </>
        )}
      </div>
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
  const [total, setTotal] = useState(0);
  // The bank charge opened in the usual transaction view (same sheet as Transactions).
  const [chargeId, setChargeId] = useState("");
  const [dismissReady, setDismissReady] = useState(false);
  const [query, setQuery] = useState("");
  // null: not picked yet, so the page opens on "To review" when anything is waiting, else All.
  const [tabPick, setTabPick] = useState<InboxTab | null>(null);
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
      setHiddenRows(list.filter((r: Receipt) => isHiddenReceipt(r)));
    } else {
      setRows(list);
    }
    setHiddenCount(Number(data && data.hidden) || 0);
    if (!hidden) setTotal(Number(data && data.total) || 0);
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

  // A charge that fits but has no suggestion yet (it arrived after the last matching run):
  // run matching once now instead of waiting for the next bank sync.
  // Re-check stored emails with the current "is it a receipt?" rules once per visit (moves an
  // obvious newsletter out of the list and drops its suggested match). It only writes when
  // something changes; a failure just leaves the list as it was.
  useEffect(() => {
    let seen = false;
    try { seen = sessionStorage.getItem("bx-receipts-rechecked") === "1"; sessionStorage.setItem("bx-receipts-rechecked", "1"); } catch (e) {}
    if (seen) return;
    api("/api/books/receipts/reparse", {}).then((r) => { if (r && Number(r.updated) > 0) load(false).catch(() => {}); }).catch(() => {});
  }, []);

  const rematchedOnce = useRef(false);
  useEffect(() => {
    if (rematchedOnce.current || !rows || !rows.some((r) => r.no_match && r.no_match.code === "waiting")) return;
    rematchedOnce.current = true;
    api("/api/books/receipts/match", {}).then(() => load(false)).catch(() => {});
  }, [rows]);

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
      setHiddenRows(list.filter((r: Receipt) => isHiddenReceipt(r)));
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

  // Optimistic (owner, 2026-12-18: "when I press Match it doesn't happen instantly"): the row
  // changes on tap, the server call runs behind it, and a failure puts the row back.
  const setMatch = async (row: Receipt, match: Match, status: "accepted" | "rejected") => {
    setErr("");
    const patch = (r: Receipt): Receipt => {
      if (r.id !== row.id) return r;
      const list = (r.matches || []).map((m) => m.transaction_id === match.transaction_id ? { ...m, status }
        : status === "accepted" && (m.status === "suggested" || m.status === "ambiguous") ? { ...m, status: "rejected" } : m);
      const left = list.filter((m) => m.status !== "rejected");
      const ms = left.some((m) => m.status === "accepted") ? "matched" : left.some((m) => m.status === "suggested") ? "suggested"
        : left.some((m) => m.status === "ambiguous") ? "ambiguous" : "unmatched";
      return { ...r, matches: list, match_status: ms, no_match: ms === "unmatched" ? { code: status === "rejected" ? "rejected" : "none" } : r.no_match };
    };
    const beforeRows = rows, beforeHidden = hiddenRows;
    setRows((rs) => rs && rs.map(patch));
    setHiddenRows((rs) => rs && rs.map(patch));
    try {
      await api("/api/books/receipts/matches", { receipt_id: row.id, transaction_id: match.transaction_id, status });
      load(false).catch(() => {});
    } catch (e) {
      setRows(beforeRows); setHiddenRows(beforeHidden);
      setErr(explain(e));
    }
  };

  const list = showHidden ? hiddenRows : rows;
  const live = (rows || []).filter((r) => !gone.includes(r.id));
  const counts = tabCounts(live);
  const tab: InboxTab = tabPick || (counts.review > 0 ? "review" : "all");
  const visible = (list || []).filter((r) => !gone.includes(r.id)).filter((r) => showHidden || query.trim() || inTab(r, tab)).filter((r) => matchesQuery(r, query));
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
            onMatch={(m, status) => setMatch(opened, m, status)} onCharge={setChargeId} />
        ) : openedLookupDone ? (
          <>
            <div style={{ margin: "0 -10px" }}>
              <button type="button" aria-label="Back to inbox" onClick={closeEmail} style={iconBtn}><Icon size={24}><path d="M19 12H5M12 19l-7-7 7-7" /></Icon></button>
            </div>
            <Empty text="This email isn't in the list anymore." />
          </>
        ) : <Loading text="Loading email…" />}
        {chargeId ? <TransactionSheet transactionId={chargeId} onClose={() => setChargeId("")} onChanged={() => { load(false).catch(() => {}); }}
          openReceipt={(id) => { setChargeId(""); if (id !== openId) openEmail(id); }} /> : null}
        {snackbar}
      </div>
    );
  }

  const TABS: [InboxTab, string][] = [["review", "To review"], ["none", "No match"], ["matched", "Matched"], ["all", "All"]];
  // Day headers, like Transactions: the day each email arrived.
  const groups: { day: string; rows: Receipt[] }[] = [];
  for (const r of visible) {
    const day = receivedDay(r.received_at);
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.rows.push(r); else groups.push({ day, rows: [r] });
  }
  const dayLabel = (d: string) => {
    if (!d) return "Date unknown";
    const today = receivedDay(now.current.toISOString());
    const y = new Date(now.current.getTime() - 86400000);
    if (d === today) return "Today";
    if (d === receivedDay(y.toISOString())) return "Yesterday";
    return prettyDate(d);
  };
  const emptyText = query ? "No receipts match your search."
    : showHidden ? "No deleted or hidden receipts."
    : (rows || []).length === 0 ? (hiddenCount > 0 ? "No receipts here. Deleted ones are under Deleted and hidden." : "No receipts yet. Forward receipt emails to your receipts address and they show up here, matched to your bank charges.")
    : tab === "review" ? "Nothing to review. Every suggested match is settled."
    : tab === "none" ? "Every receipt has a charge or a suggestion."
    : tab === "matched" ? "No matched receipts yet."
    : "No receipts.";

  return (
    <div data-screen="receipts" style={{ ...pageStyle, gap: 12 }}>
      <PageHeader title="Receipts" sub="Receipt emails you forward. After every bank sync the matching charge is found for you; tap Match to confirm it." />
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

      {showHidden ? (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 32 }}>
          <span style={{ fontSize: 12, fontWeight: 700, letterSpacing: ".06em", textTransform: "uppercase", color: "var(--text2)" }}>Deleted and hidden</span>
          <button type="button" style={{ ...linkBtn, minHeight: 32 }} onClick={() => { setQuery(""); setShowHidden(false); }}>Back to receipts</button>
        </div>
      ) : (
        <div role="tablist" aria-label="Show" style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 2, padding: 3, borderRadius: 12, background: "var(--surface)", opacity: query.trim() ? 0.5 : 1 }}>
          {TABS.map(([id, label]) => {
            const on = tab === id;
            const n = counts[id];
            return (
              <button key={id} type="button" role="tab" aria-selected={on} onClick={() => setTabPick(id)}
                style={{ minHeight: 40, border: 0, borderRadius: 9, padding: "0 4px", cursor: "pointer", font: "inherit", fontSize: 13, fontWeight: on ? 700 : 550,
                  background: on ? "var(--bg)" : "transparent", color: on ? "var(--text)" : "var(--text2)", boxShadow: on ? "0 1px 3px rgba(0,0,0,.12)" : "none",
                  whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {label}{n ? <span style={{ marginLeft: 4, fontVariantNumeric: "tabular-nums", color: id === "review" ? "var(--accent)" : "inherit" }}>{n}</span> : null}
              </button>
            );
          })}
        </div>
      )}

      {err ? <Banner text={err} /> : null}
      {!ready ? <Banner text="Receipts need the 0011 database update before you can use this list." tone="warn" /> : null}
      {list == null ? <Loading text="Loading receipts…" /> : null}
      {list && visible.length === 0 && ready ? <Empty text={emptyText} /> : null}

      {groups.length > 0 ? (
        // Full-bleed list: cancel the page's 16px side padding so rows and dividers reach the edges.
        <div style={{ margin: "0 -16px" }}>
          {groups.map((g) => (
            <div key={g.day || "unknown"}>
              <div style={{ padding: "6px 16px", background: "var(--surface)", fontSize: 13, fontWeight: 650, color: "var(--text2)" }}>{dayLabel(g.day)}</div>
              <div role="list">
                {g.rows.map((row) => (
                  <div role="listitem" key={row.id}>
                    <SwipeDelete enabled={dismissReady && !row.dismissed} onDelete={() => softDelete(row.id, false)}>
                      <InboxRow row={row} now={now.current} onOpen={() => openEmail(row.id)} onMatch={(m, status) => setMatch(row, m, status)} onCharge={setChargeId} />
                    </SwipeDelete>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {!showHidden && rows && total > rows.length ? (
        <p style={{ ...muted, fontSize: 12, textAlign: "center" }}>Showing the newest {rows.length} of {total} receipts.</p>
      ) : null}
      {!showHidden && (hiddenCount > 0 || (dismissReady && visible.length > 0)) ? (
        <p style={{ ...muted, fontSize: 12, textAlign: "center", marginTop: 4 }}>
          {dismissReady && visible.length > 0 ? "Swipe a row left or right to delete it." : ""}
          {hiddenCount > 0 ? <>{dismissReady && visible.length > 0 ? " " : ""}<button type="button" style={{ ...linkBtn, minHeight: 32, fontSize: 12 }} onClick={() => { setQuery(""); setShowHidden(true); }}>Deleted and hidden ({hiddenCount})</button></> : null}
        </p>
      ) : null}
      {chargeId ? <TransactionSheet transactionId={chargeId} onClose={() => setChargeId("")} onChanged={() => { load(false).catch(() => {}); }}
        openReceipt={(id) => { setChargeId(""); if (id !== openId) openEmail(id); }} /> : null}
      {snackbar}
    </div>
  );
}
