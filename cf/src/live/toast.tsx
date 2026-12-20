// The "Saved" pop-up: one short message at the bottom of the screen, above the tabs and any
// open sheet, that fades on its own. Any page calls showToast(); <Toaster /> is mounted once
// in books_ui.tsx. A toast can carry one button (Undo archive). Text only, never HTML.
import { useEffect, useState } from "react";

export type Toast = { id: number; text: string; action?: { label: string; run: () => void }; ms?: number };

let nextId = 1;
let listener: ((t: Toast | null) => void) | null = null;

export function showToast(text: string, action?: Toast["action"], ms?: number) {
  if (!text) return;
  const t: Toast = { id: nextId++, text, action, ms };
  if (listener) listener(t);
}

export function hideToast() {
  if (listener) listener(null);
}

export function Toaster() {
  const [toast, setToast] = useState<Toast | null>(null);
  useEffect(() => {
    listener = setToast;
    return () => { if (listener === setToast) listener = null; };
  }, []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast((cur) => (cur && cur.id === toast.id ? null : cur)), toast.ms || (toast.action ? 6000 : 2500));
    return () => clearTimeout(t);
  }, [toast]);
  if (!toast) return null;
  return (
    <div role="status" aria-live="polite" data-toast key={toast.id} className="bx-toast"
      style={{ position: "fixed", left: 16, right: 16, bottom: "calc(var(--bx-nav-h, 0px) + 12px)", zIndex: 10000, maxWidth: 520, margin: "0 auto",
        display: "flex", alignItems: "center", gap: 10, minHeight: 48, padding: "6px 6px 6px 14px", borderRadius: 14,
        background: "var(--primary)", color: "var(--bg)", boxShadow: "0 6px 24px rgba(0,0,0,.22)", fontSize: 14.5, lineHeight: "19px" }}>
      <style>{"@keyframes bx-toast-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}.bx-toast{animation:bx-toast-in .18s ease-out both}@media (prefers-reduced-motion: reduce){.bx-toast{animation:none}}"}</style>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: "0 0 auto" }}><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>
      <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere", padding: "6px 0" }}>{toast.text}</span>
      {toast.action ? (
        <button type="button" onClick={() => { const a = toast.action!; setToast(null); a.run(); }}
          style={{ minHeight: 44, padding: "0 12px", border: 0, borderRadius: 10, background: "transparent", color: "var(--bg)", font: "inherit", fontWeight: 700, textDecoration: "underline", cursor: "pointer", flex: "0 0 auto" }}>{toast.action.label}</button>
      ) : null}
      <button type="button" aria-label="Dismiss" onClick={() => setToast(null)}
        style={{ width: 36, height: 44, border: 0, background: "transparent", color: "var(--bg)", opacity: 0.75, fontSize: 20, cursor: "pointer", flex: "0 0 auto" }}>×</button>
    </div>
  );
}
