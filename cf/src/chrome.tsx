import { useEffect, useRef, useState } from "react";

type Mode = "system" | "light" | "dark" | "paper";
function ThemeSwitch() {
  const [mode, setMode] = useState<Mode>(() => {
    try { const m = localStorage.getItem("bx-theme"); return m === "light" || m === "dark" || m === "paper" ? m : "system"; } catch { return "system"; }
  });
  useEffect(() => {
    const el = document.documentElement;
    if (mode === "system") el.removeAttribute("data-theme"); else el.setAttribute("data-theme", mode);
    try { if (mode === "system") localStorage.removeItem("bx-theme"); else localStorage.setItem("bx-theme", mode); } catch {}
  }, [mode]);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); trigger.current?.focus(); } };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  const opts: [Mode, string][] = [["system", "System"], ["light", "Light"], ["dark", "Dark"], ["paper", "Paper"]];
  return (
    <div className="bx-theme" role="group" aria-label="Appearance">
      <button type="button" aria-label="Toggle light and dark theme" title="Toggle light and dark theme" onClick={() => {
        const dark = mode === "dark" || (mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
        setMode(dark ? "light" : "dark");
      }}>
        <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <circle cx="12" cy="12" r="9" /><path d="M12 3v18m0-12 4.6-4.6M12 14.3l7.3-7.3M12 19.6l8.8-8.8" />
        </svg>
      </button>
      <div ref={root} style={{ position: "relative" }} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false); }}>
        <button ref={trigger} type="button" aria-label="Choose theme" aria-expanded={open} onClick={() => setOpen(v => !v)} style={{ width: 32, minWidth: 32 }}>
          <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m4 6 4 4 4-4" /></svg>
        </button>
        {open && <div role="group" aria-label="Theme options" style={{ position: "absolute", top: "100%", right: 0, zIndex: 100, width: 148, padding: 4, border: "1px solid var(--hairline)", borderRadius: 10, background: "var(--bg)", boxShadow: "0 4px 16px rgba(0,0,0,.18)" }}>
          {opts.map(([value, label]) => <button key={value} type="button" aria-pressed={mode === value} onClick={() => { setMode(value); setOpen(false); trigger.current?.focus(); }} style={{ display: "flex", justifyContent: "space-between", width: "100%", minWidth: 0, height: 36, minHeight: 36, padding: "0 10px", color: mode === value ? "var(--accent)" : "var(--text)", background: mode === value ? "var(--surface)" : "transparent" }}>
            {label}{mode === value && <span aria-hidden="true">✓</span>}
          </button>)}
          {/* A manual reload: the Android app has no address bar or pull-to-refresh. */}
          <div aria-hidden="true" style={{ height: 1, margin: "4px 2px", background: "var(--hairline)" }} />
          <button type="button" onClick={() => { setOpen(false); window.location.reload(); }} style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", minWidth: 0, height: 44, minHeight: 44, padding: "0 10px", color: "var(--text)", background: "transparent" }}>
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 4v5h-5" /></svg>
            Reload page
          </button>
        </div>}
      </div>
    </div>
  );
}

export function AppHeader(props: { title?: string } = {}) {
  return (
    <header className="bx-top">
      <h1>{props.title || "Budget Explorer"}</h1>
      <ThemeSwitch />
    </header>
  );
}
