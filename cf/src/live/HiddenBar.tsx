// The reminder bar for "Hide for now" (hidden.ts): shown on the pages whose lists and totals
// leave hidden charges out, so the owner never forgets the numbers are adjusted. "See" lists
// them, each with Show; "Show all" brings everything back. Text only, never HTML.
import { useState } from "react";
import { HiddenCharge, hideCharges, showAllHidden, unhideCharges, useHidden } from "./hidden";
import { BottomSheet } from "./TransactionRow";
import { amountLabel, prettyDate } from "./format";
import { btn, linkBtn, primary } from "./ui";
import { showToast } from "./toast";

export default function HiddenBar() {
  const list = useHidden();
  const [open, setOpen] = useState(false);
  if (!list.length) return null;
  const n = list.length;
  const showAll = () => {
    const before: HiddenCharge[] = list.slice();
    showAllHidden();
    setOpen(false);
    showToast("Showing all charges again.", { label: "Undo", run: () => { hideCharges(before); } });
  };
  return (
    <>
      <div role="status" data-hidden-bar style={{ display: "flex", alignItems: "center", gap: 8, margin: "10px 0 0", padding: "4px 4px 4px 12px", borderRadius: 12, background: "var(--accent-subtle)", color: "var(--text)", fontSize: 14 }}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: "0 0 auto" }}>
          <path d="M3 3l18 18M10.6 5.1A9.8 9.8 0 0 1 12 5c5 0 9 4.5 10 7a12.6 12.6 0 0 1-3.2 4.4M6.6 6.6C4.4 8 2.8 10.1 2 12c1 2.5 5 7 10 7 1.8 0 3.4-.6 4.8-1.4M9.9 9.9a3 3 0 0 0 4.2 4.2" />
        </svg>
        <span style={{ flex: 1, minWidth: 0 }}>{n === 1 ? "1 charge" : n + " charges"} hidden for now. Totals leave {n === 1 ? "it" : "them"} out.</span>
        <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" style={{ ...linkBtn, padding: "0 8px" }}>See</button>
        <button type="button" data-show-all onClick={showAll} style={{ ...linkBtn, padding: "0 8px", fontWeight: 700 }}>Show all</button>
      </div>
      {open ? (
        <BottomSheet title={n === 1 ? "1 charge hidden for now" : n + " charges hidden for now"} onClose={() => setOpen(false)}
          footer={<button type="button" style={{ ...primary, width: "100%" }} onClick={showAll}>Show all</button>}>
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--text2)" }}>Only on this phone. Your books, the Archive and other people's view don't change.</p>
          <div style={{ display: "grid" }}>
            {list.map((c) => {
              const amt = amountLabel(c.amount);
              return (
                <div key={c.id} style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 56, borderBottom: "1px solid var(--hairline)" }}>
                  <span style={{ flex: 1, minWidth: 0, display: "grid" }}>
                    <span style={{ fontSize: 15, fontWeight: 550, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.merchant || "(no name)"}</span>
                    <span style={{ fontSize: 12.5, color: "var(--text2)" }}>{prettyDate(c.date)}</span>
                  </span>
                  <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600, color: amt.color, whiteSpace: "nowrap" }}>{amt.text}</span>
                  <button type="button" style={btn} onClick={() => unhideCharges([c.id])}>Show</button>
                </div>
              );
            })}
          </div>
        </BottomSheet>
      ) : null}
    </>
  );
}
