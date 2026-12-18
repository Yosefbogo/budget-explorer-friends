import { useEffect, useRef, useState } from "react";

type Mode = "system" | "light" | "dark";
function ThemeSwitch() {
  const [mode, setMode] = useState<Mode>(() => {
    // Anything else saved here (such as the old "paper" theme) falls back to System.
    try { const m = localStorage.getItem("bx-theme"); return m === "light" || m === "dark" ? m : "system"; } catch { return "system"; }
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
  const opts: [Mode, string, JSX.Element][] = [
    ["system", "Auto", <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>],
    ["light", "Light", <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" /></svg>],
    ["dark", "Dark", <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" /></svg>],
  ];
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
        {open && <div className="bx-theme-menu" role="group" aria-label="Theme options">
          <div className="bx-seg" role="radiogroup" aria-label="Theme">
            {opts.map(([value, label, icon]) => <button key={value} type="button" role="radio" aria-checked={mode === value} onClick={() => setMode(value)}>
              {icon}<span>{label}</span>
            </button>)}
          </div>
          {/* A manual reload: the Android app has no address bar or pull-to-refresh. */}
          <button type="button" className="bx-menu-row" onClick={() => { setOpen(false); window.location.reload(); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 4v5h-5" /></svg>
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
