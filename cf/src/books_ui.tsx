// Live app shell (/budget/): the page tabs and simple client-side routing.
// Each page lives in its own file under cf/src/live/ and starts with <PageHeader>
// (cf/src/live/ui.tsx). The old sheet dashboard is template.tsx, not this file.
import { Toaster } from "./live/toast";
import HiddenBar from "./live/HiddenBar";
import React, { useEffect, useState } from "react";
import { api, apiBase } from "./live/api";
import { ACCENT, Icon } from "./live/ui";
import SnapshotPage from "./live/SnapshotPage";
import TransactionsPage from "./live/TransactionsPage";
import StatsPage from "./live/StatsPage";
import RulesPage from "./live/RulesPage";
import ArchivePage from "./live/ArchivePage";
import DataPage from "./live/DataPage";
import AiTestPage from "./live/AiTestPage";
import CategoriesPage from "./live/CategoriesPage";
import ReceiptsPage from "./live/ReceiptsPage";
import AskPage from "./live/AskPage";
import SettingsPage from "./live/SettingsPage";
import { applySiteSettings, rememberSiteSettings } from "./live/config";

// id is the internal page id; slug is the URL after /budget/. The Worker's LIVE_SLUGS
// (cf/src/worker_head.js) must list the same slugs. The first page is the default.
// Snapshot, Budget (the old Envelopes), Income, Trends and Net Worth are the old
// dashboard's tabs, now reading D1; Transactions replaces its Activity tab.
const PAGES: { id: string; slug: string; label: string; icon: React.ReactNode; render: () => React.ReactNode }[] = [
  { id: "snapshot", slug: "snapshot", label: "Snapshot", render: () => <SnapshotPage />,
    icon: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></> },
  { id: "ledger", slug: "transactions", label: "Transactions", render: () => <TransactionsPage />,
    icon: <><path d="M9 6h12M9 12h12M9 18h12" /><path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01" strokeWidth="3" strokeLinecap="round" /></> },
  { id: "ask", slug: "ask", label: "Ask", render: () => <AskPage />,
    icon: <><path d="M12 2.5c.5 4.6 2.9 7 7.5 7.5-4.6.5-7 2.9-7.5 7.5-.5-4.6-2.9-7-7.5-7.5 4.6-.5 7-2.9 7.5-7.5Z" /><path d="M19 15.5c.2 1.8 1.2 2.8 3 3-1.8.2-2.8 1.2-3 3-.2-1.8-1.2-2.8-3-3 1.8-.2 2.8-1.2 3-3Z" /></> },
  { id: "stats", slug: "stats", label: "Stats", render: () => <StatsPage />,
    icon: <><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" /></> },
  { id: "rules", slug: "rules", label: "Rules", render: () => <RulesPage />,
    icon: <><path d="M4 6h16M4 12h16M4 18h16" /><circle cx="9" cy="6" r="2" fill="var(--bg)" /><circle cx="15" cy="12" r="2" fill="var(--bg)" /><circle cx="9" cy="18" r="2" fill="var(--bg)" /></> },
  { id: "archive", slug: "archive", label: "Archive", render: () => <ArchivePage />,
    icon: <><path d="M4 8v12h16V8M3 4h18v4H3zM10 12h4" /></> },
  { id: "data", slug: "data", label: "Import & export", render: () => <DataPage start={dataStart()} />,
    icon: <path d="M12 3v13m-5-5 5 5 5-5M4 20h16" /> },
  { id: "aitest", slug: "ai-test", label: "AI test", render: () => <AiTestPage />,
    icon: <><path d="M9 3h6M10 3v6l-5.5 9.5A1.7 1.7 0 0 0 6 21h12a1.7 1.7 0 0 0 1.5-2.5L14 9V3" /><path d="M7.5 15h9" /></> },
  { id: "categories", slug: "categories", label: "Categories", render: () => <CategoriesPage />,
    icon: <path d="M3 4h8l10 10-8 8L3 12zM7 8h1" /> },
  { id: "receipts", slug: "receipts", label: "Receipts", render: () => <ReceiptsPage />,
    icon: <><path d="M6 3h12v18l-2-1.2-2 1.2-2-1.2-2 1.2-2-1.2-2 1.2z" /><path d="M9 8h6M9 12h6M9 16h4" /></> },
  { id: "settings", slug: "settings", label: "Settings", render: () => <SettingsPage />,
    icon: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" /></> },
];

// /import opens Import & export on the Import side.
function dataStart(): "export" | "import" {
  try { return /\/import\/?$/.test(window.location.pathname) ? "import" : "export"; } catch (e) { return "export"; }
}

function liveHref(id: string): string {
  const page = PAGES.find((p) => p.id === id);
  // Snapshot is the home page, so it lives at /budget/ itself.
  if (!page || page.id === PAGES[0].id) return apiBase() + "/";
  return apiBase() + "/" + page.slug;
}

function pageFromPath(): string {
  try {
    // The slug is the last part of the path: /budget/<slug> (or /<slug> without the mount).
    // An old /budget/live/<slug> URL is redirected by the Worker, but read it the same way.
    let path = window.location.pathname.replace(/\/+$/, "");
    const base = apiBase();
    if (base && path.startsWith(base)) path = path.slice(base.length);
    path = path.replace(/^\/live(?=\/|$)/, "");
    const slug = path.replace(/^\//, "");
    if (!slug) return PAGES[0].id;
    const page = PAGES.find((p) => p.slug === (slug === "review" || slug === "income" ? "transactions" : slug === "budget" ? "snapshot" : slug === "trends" ? "stats" : slug === "import" || slug === "export" ? "data" : slug));
    if (page) return page.id;
  } catch (e) {}
  return PAGES[0].id;
}

// Pages that used to sit in the More menu; they now open from Settings, so Settings is lit while one is open.
const SETTINGS_PAGES = new Set(["rules", "archive", "data", "aitest", "categories", "receipts"]);

function Tabs(props: { view: string; onNavigate: (id: string) => void }) {
  // Bottom bar, left to right: Snapshot, Transactions, Ask, Stats, Settings.
  // No More menu (2026-12-07): its pages (Rules, Archive, Import & export, AI test,
  // Categories, Receipts) are listed in Settings. Accounts lives in Settings too.
  const bar = ["snapshot", "ledger", "ask", "stats", "settings"];
  const tabLink = (p: (typeof PAGES)[number]) => {
    const on = p.id === props.view || (p.id === "settings" && SETTINGS_PAGES.has(props.view));
    return (
      <a key={p.id} href={liveHref(p.id)} aria-current={on ? "page" : undefined}
        style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 3, flex: "1 1 0", minWidth: 0, padding: "6px 2px 8px", minHeight: 60, borderTop: "3px solid " + (on ? ACCENT : "transparent"), color: on ? ACCENT : "var(--text2)", fontSize: "clamp(9px, 2.5vw, 12px)", fontWeight: on ? 700 : 500, textDecoration: "none", whiteSpace: "nowrap", boxSizing: "border-box" }}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          navigate(p.id);
        }}>
        <Icon>{p.icon}</Icon>
        <span>{p.label}</span>
      </a>
    );
  };

  // Hidden while the on-screen keyboard shrinks the viewport (focus fallback only), like
  // phone apps, so the bar never sits on the keyboard or covers the field.
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    const isField = (el: Element | null) => !!el && (el.tagName === "TEXTAREA" || el.tagName === "SELECT" ||
      (el.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "range", "file", "color"].includes((el as HTMLInputElement).type)));
    const vv = window.visualViewport;
    const check = () => setTyping(vv ? vv.height < window.innerHeight - 150 : isField(document.activeElement));
    const later = () => setTimeout(check, 0);
    // Keep the field being typed in above the keyboard (2026-11-30: the Ask box and category
    // searches were sometimes hidden). The keyboard opens over a few frames and the tab bar
    // hides at the same moment, so look again a little later and scroll it back into view.
    const timers: number[] = [];
    const reveal = () => {
      const el = document.activeElement as HTMLElement | null;
      if (!isField(el) || !el) return;
      const top = vv ? vv.offsetTop : 0, bottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
      const r = el.getBoundingClientRect();
      if (r.bottom > bottom - 8 || r.top < top + 8) el.scrollIntoView({ block: "center", inline: "nearest" });
    };
    const soon = () => { timers.splice(0).forEach((t) => clearTimeout(t)); [120, 350, 700].forEach((ms) => timers.push(window.setTimeout(reveal, ms))); };
    const onFocus = () => { check(); soon(); };
    const onResize = () => { check(); soon(); };
    document.addEventListener("focusin", onFocus);
    document.addEventListener("focusout", later);
    vv?.addEventListener("resize", onResize);
    window.addEventListener("resize", onResize);
    return () => {
      timers.forEach((t) => clearTimeout(t));
      document.removeEventListener("focusin", onFocus); document.removeEventListener("focusout", later);
      vv?.removeEventListener("resize", onResize); window.removeEventListener("resize", onResize);
    };
  }, []);
  // Pages read --bx-nav-h to keep their bottom bars (Ask's box, Settings' Save) above the tabs.
  useEffect(() => {
    document.documentElement.style.setProperty("--bx-nav-h", typing ? "0px" : "calc(62px + env(safe-area-inset-bottom, 0px))");
  }, [typing]);

  const navigate = (id: string) => { props.onNavigate(id); };
  return (
    <nav aria-label="Live pages" style={{ position: "fixed", left: 0, right: 0, bottom: 0, zIndex: 50, maxWidth: 720, margin: "0 auto", background: "var(--bg)", borderTop: "1px solid var(--hairline)", minWidth: 0, display: typing ? "none" : "flex", paddingBottom: "env(safe-area-inset-bottom, 0px)", boxShadow: "0 -2px 10px rgba(0,0,0,.04)" }}>
      {bar.map((id) => PAGES.find((p) => p.id === id)).filter((p): p is (typeof PAGES)[number] => !!p).map(tabLink)}
    </nav>
  );
}

export default function BooksApp() {
  const [page, setPage] = useState(pageFromPath);
  useEffect(() => {
    const sync = () => setPage(pageFromPath());
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  const go = (id: string) => {
    try {
      const href = liveHref(id);
      const now = window.location.pathname.replace(/\/+$/, "") || "/";
      if (now !== href) history.pushState({ bxLive: id }, "", href);
      window.scrollTo(0, 0);
    } catch (e) {}
    setPage(id);
  };
  // Automatic AI filing: once when the app opens, file new charges no rule filed (the
  // server limits how often it runs and what the AI may choose; see cf/src/ai_file.js).
  const [refresh, setRefresh] = useState(0);
  // Settings: the last ones seen are applied at load (config.ts); fetch the current ones and
  // redraw if they changed. After a save on the Settings page, each page picks them up when opened.
  useEffect(() => {
    api("/api/books/settings").then((r) => {
      if (!r || !r.settings) return;
      let before = "";
      try { before = localStorage.getItem("bx-site-settings") || ""; } catch (e) {}
      applySiteSettings(r.settings);
      rememberSiteSettings(r.settings);
      if (before !== JSON.stringify(r.settings)) setRefresh((n) => n + 1);
    }).catch(() => {});
  }, []);
  const [aiFiled, setAiFiled] = useState(0);
  useEffect(() => {
    api("/api/books/ai-file", {}).then((r) => {
      if (r && r.filed > 0) { setAiFiled(r.filed); setRefresh((n) => n + 1); }
    }).catch(() => {});
  }, []);
  const current = PAGES.find((p) => p.id === page) || PAGES[0];
  return (
    <section aria-label="Live budget" style={{ display: "flex", flexDirection: "column", gap: 0, minWidth: 0, maxWidth: 720, margin: "0 auto", padding: "0 16px calc(var(--bx-nav-h, 0px) + 20px)", boxSizing: "border-box" }}>
      <Tabs view={current.id} onNavigate={go} />
      {aiFiled > 0 ? (
        <div role="status" style={{ display: "flex", alignItems: "center", gap: 10, margin: "10px 0 0", padding: "9px 12px", borderRadius: 12, border: "1px solid var(--hairline)", background: "var(--surface)", fontSize: 14 }}>
          <span style={{ flex: 1, minWidth: 0 }}>AI filed {aiFiled === 1 ? "1 new charge" : aiFiled + " new charges"}. They're marked AI in Needs attention until you check them.</span>
          <button type="button" aria-label="Close" onClick={() => setAiFiled(0)} style={{ border: 0, background: "transparent", color: "var(--text2)", fontSize: 20, width: 36, height: 36, cursor: "pointer" }}>×</button>
        </div>
      ) : null}
      {/* Hide for now: pages that leave hidden charges out of their lists and totals. */}
      {current.id === "snapshot" || current.id === "ledger" || current.id === "stats" ? <HiddenBar /> : null}
      <React.Fragment key={current.id + ":" + refresh}>{current.render()}</React.Fragment>
      <Toaster />
    </section>
  );
}
