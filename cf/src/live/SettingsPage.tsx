// More -> Settings: the household's own details (server: cf/src/site_settings.js).
// Everything starts with the values that used to be built in, so saving nothing changes nothing.
import { useEffect, useRef, useState } from "react";
import { api, apiBase, explain } from "./api";
import { applySiteSettings, rememberSiteSettings, SiteSettings } from "./config";
import { accountDisplayName, prettyDate } from "./format";
import { Account, Banner, Cat, Icon, Loading, PageHeader, btn, field, linkBtn, muted, pageStyle, primary } from "./ui";
import { CategoryField } from "./TransactionRow";
import { TRIP_LOCAL_CURRENCIES, currencyName } from "./trip_currency";
import NetWorthPage from "./NetWorthPage";
import BanksPage from "./BanksPage";

// Settings (2026-12-07): a polished mobile settings screen. One long page of grouped,
// rounded cards. Each settings section is a row (icon, title, one-line subtitle, chevron)
// that opens its content below with a smooth height animation. Every section starts closed;
// ?section=<id> opens that section and scrolls to it. Former More pages are rows that
// navigate to their page (right chevron), iOS-settings style.
type SettingsItem = { id: string; title: string; subtitle: string; icon: React.ReactNode } & (
  | { kind: "settings" }
  | { kind: "page"; slug: string }
);
type SettingsGroup = { label: string; items: SettingsItem[] };

// Reworked 2026-12-18: money you have first (net worth, banks), then how the budget counts,
// trips, AI, data, and the AI test last under Advanced.
const SETTINGS_GROUPS: SettingsGroup[] = [
  { label: "Your money", items: [
    { id: "networth", title: "Net worth", subtitle: "What you have minus what you owe", kind: "settings",
      icon: <><path d="M4 19h16" /><path d="M6 15l4-4 3 3 5-6" /></> },
    { id: "banks", title: "Banks", subtitle: "Linked banks and syncing", kind: "settings",
      icon: <><path d="M3 21h18M5 21V10l7-6 7 6v11" /><path d="M10 21v-5h4v5" /></> },
    { id: "rename-accounts", title: "Account names", subtitle: "Short names for accounts", kind: "settings",
      icon: <><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z" /><path d="m13.5 6.5 4 4" /></> },
  ] },
  { label: "Budget", items: [
    { id: "budget-start", title: "Budget start", subtitle: "The day your budget counts from", kind: "settings",
      icon: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></> },
    { id: "income-sources", title: "Income sources", subtitle: "Choices for filing deposits", kind: "settings",
      icon: <><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M4 21h16" /></> },
    { id: "categories", title: "Categories", subtitle: "See, rename, or merge categories", kind: "page", slug: "categories",
      icon: <path d="M3 4h8l10 10-8 8L3 12zM7 8h1" /> },
    { id: "rules", title: "Rules", subtitle: "Auto-file new charges", kind: "page", slug: "rules",
      icon: <><path d="M4 6h16M4 12h16M4 18h16" /><circle cx="9" cy="6" r="2" fill="var(--surface)" /><circle cx="15" cy="12" r="2" fill="var(--surface)" /><circle cx="9" cy="18" r="2" fill="var(--surface)" /></> },
  ] },
  { label: "Trips", items: [
    { id: "trips", title: "Trips", subtitle: "Trip dates and Trip Mode", kind: "settings",
      icon: <><path d="M2 16l20-7-3 8-6 1-4 4-1-4-4-1z" /></> },
  ] },
  { label: "AI", items: [
    { id: "ai-filing", title: "AI filing", subtitle: "Auto-filing and the monthly AI limit", kind: "settings",
      icon: <><path d="M12 3l1.8 4.2L18 9l-4.2 1.8L12 15l-1.8-4.2L6 9l4.2-1.8Z" /><path d="M18 15l.9 2.1L21 18l-2.1.9L18 21l-.9-2.1L15 18l2.1-.9Z" /></> },
    { id: "notes", title: "Notes for the AI", subtitle: "How your household files things", kind: "settings",
      icon: <><path d="M5 4h14v12H9l-4 4z" /><path d="M8 8h8M8 12h5" /></> },
    { id: "connect-ai", title: "Connect an AI", subtitle: "Ask about your budget in another app", kind: "settings",
      icon: <path d="m10 13 4-4m-6 3-2 2a3 3 0 0 0 4 4l3-3m-2-6 3-3a3 3 0 0 1 4 4l-2 2" /> },
  ] },
  { label: "Data", items: [
    { id: "receipts", title: "Receipts", subtitle: "Receipt emails and matches", kind: "page", slug: "receipts",
      icon: <><path d="M6 3h12v18l-2-1.2-2 1.2-2-1.2-2 1.2-2-1.2-2 1.2z" /><path d="M9 8h6M9 12h6M9 16h4" /></> },
    { id: "data", title: "Import & export", subtitle: "Download or import transactions", kind: "page", slug: "data",
      icon: <path d="M12 3v13m-5-5 5 5 5-5M4 20h16" /> },
    { id: "archive", title: "Archive", subtitle: "Kept out of the books", kind: "page", slug: "archive",
      icon: <><path d="M4 8v12h16V8M3 4h18v4H3zM10 12h4" /></> },
  ] },
  { label: "Advanced", items: [
    { id: "ai-test", title: "AI test", subtitle: "How well would an AI file your charges?", kind: "page", slug: "ai-test",
      icon: <><circle cx="12" cy="12" r="9" /><path d="m9 12 2 2 4-4" /></> },
  ] },
];
// Old links: ?section=accounts (the former Accounts section) opens Net worth and Banks.
const SECTION_ALIASES: Record<string, string[]> = { accounts: ["networth", "banks"] };
const ALL_ITEMS: SettingsItem[] = SETTINGS_GROUPS.flatMap((g) => g.items);

function sectionFromUrl(): string {
  try {
    const raw = new URLSearchParams(window.location.search).get("section") || "";
    const want = SECTION_ALIASES[raw] ? SECTION_ALIASES[raw][0] : raw;
    if (ALL_ITEMS.some((x) => x.id === want && x.kind === "settings")) return want;
    // Former More pages: ?section=rules etc. still scrolls to that row.
    if (ALL_ITEMS.some((x) => x.id === want)) return want;
  } catch (e) {}
  return "";
}

// Every section starts closed; only the one named in ?section= opens.
function initialOpen(): Record<string, boolean> {
  const want = sectionFromUrl();
  let raw = "";
  try { raw = new URLSearchParams(window.location.search).get("section") || ""; } catch (e) {}
  const ids = SECTION_ALIASES[raw] || (want ? [want] : []);
  return Object.fromEntries(ids.map((id) => [id, true]));
}

function item(id: string): SettingsItem {
  const found = ALL_ITEMS.find((x) => x.id === id);
  if (!found) throw new Error("Unknown settings section " + id);
  return found;
}

const MOTION = "280ms cubic-bezier(.2,.8,.2,1)";

// Smooth open/close and chevron rotation, unless the phone asks for reduced motion.
const SETTINGS_MOTION_CSS = "@media (prefers-reduced-motion: reduce){[data-settings-motion]{transition:none !important}}";

function IconBubble(props: { children: React.ReactNode }) {
  return (
    <span aria-hidden="true" style={{ flex: "0 0 auto", width: 34, height: 34, borderRadius: "50%", display: "inline-flex", alignItems: "center", justifyContent: "center", background: "var(--accent-subtle)", color: "var(--accent)" }}>
      <Icon size={18}>{props.children}</Icon>
    </span>
  );
}

const rowButton: React.CSSProperties = {
  width: "100%", minHeight: 60, display: "flex", alignItems: "center", gap: 12, padding: "10px 16px",
  border: 0, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", font: "inherit",
  textDecoration: "none", boxSizing: "border-box",
};

function RowText(props: { title: string; subtitle: string }) {
  return (
    <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 1 }}>
      <span style={{ fontSize: 16, lineHeight: "21px", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{props.title}</span>
      <span style={{ fontSize: 13, lineHeight: "17px", color: "var(--text2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{props.subtitle}</span>
    </span>
  );
}

// A settings section: a row that opens its content below it, with a height animation.
function Collapsible(props: { item: SettingsItem; open: boolean; onToggle: () => void; divider: boolean; subtitle?: string; children?: React.ReactNode }) {
  const { item } = props;
  const bodyId = "settings-" + item.id + "-body";
  return (
    <section id={"settings-" + item.id} style={{ position: "relative", minWidth: 0, scrollMarginTop: 12 }}>
      {props.divider ? <span aria-hidden="true" style={{ position: "absolute", top: 0, left: 62, right: 0, height: 1, background: "var(--hairline)" }} /> : null}
      <h3 style={{ margin: 0 }}>
        <button type="button" aria-expanded={props.open} aria-controls={bodyId} onClick={props.onToggle} style={rowButton}>
          <IconBubble>{item.icon}</IconBubble>
          <RowText title={item.title} subtitle={props.subtitle || item.subtitle} />
          <span aria-hidden="true" data-settings-motion="" style={{ display: "inline-flex", color: "var(--text2)", transform: props.open ? "rotate(180deg)" : "rotate(0deg)", transition: "transform " + MOTION }}>
            <Icon size={18}><path d="m6 9 6 6 6-6" /></Icon>
          </span>
        </button>
      </h3>
      <div id={bodyId} data-settings-motion="" aria-hidden={!props.open} ref={(el) => { if (el) { if (props.open) el.removeAttribute("inert"); else el.setAttribute("inert", ""); } }} style={{ display: "grid", gridTemplateRows: props.open ? "1fr" : "0fr", transition: "grid-template-rows " + MOTION }}>
        <div style={{ overflow: "hidden", minHeight: 0 }}>
          <div style={{ padding: "2px 16px 18px", display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
            {props.children}
          </div>
        </div>
      </div>
    </section>
  );
}

// A former More page: the whole row goes to that page.
function LinkRow(props: { item: SettingsItem; divider: boolean }) {
  const { item } = props;
  const slug = item.kind === "page" ? item.slug : item.id;
  return (
    <a id={"settings-" + item.id} href={apiBase() + "/" + slug}
      style={{ ...rowButton, position: "relative", scrollMarginTop: 12 }}>
      {props.divider ? <span aria-hidden="true" style={{ position: "absolute", top: 0, left: 62, right: 0, height: 1, background: "var(--hairline)" }} /> : null}
      <IconBubble>{item.icon}</IconBubble>
      <RowText title={item.title} subtitle={item.subtitle} />
      <span aria-hidden="true" style={{ display: "inline-flex", color: "var(--text2)" }}>
        <Icon size={18}><path d="m9 6 6 6-6 6" /></Icon>
      </span>
    </a>
  );
}

function Group(props: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <h2 style={{ margin: "0 0 0 16px", fontSize: 12, lineHeight: "16px", fontWeight: 700, letterSpacing: ".08em", textTransform: "uppercase", color: "var(--text2)" }}>{props.label}</h2>
      <div style={{ borderRadius: 16, background: "var(--surface)", overflow: "hidden", minWidth: 0 }}>
        {props.children}
      </div>
    </div>
  );
}

function ConnectAi() {
  const url = window.location.origin + apiBase() + "/api/books/mcp";
  const [message, setMessage] = useState("");
  return <>
    <p style={muted}>In your AI app, add a remote MCP server, paste this URL, and sign in with Cloudflare. Choose Streamable HTTP and OAuth if prompted.</p>
    <input aria-label="MCP server URL" style={field} readOnly value={url} onFocus={e => e.currentTarget.select()} />
    <button style={btn} type="button" onClick={async () => {
      try { await navigator.clipboard.writeText(url); setMessage("URL copied"); }
      catch { setMessage("Tap the URL above, then choose Copy."); }
    }}>Copy server URL</button>
    <span role="status">{message}</span>
    <p style={muted}>Connected apps can read transactions (including notes), category totals, budgets and rules. Account balances stay private.</p>
  </>;
}


const row: React.CSSProperties = { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" };
type AiFileStatus = {
  on: boolean; ready: boolean; engine: string | null;
  last: { at: string; filed: number; unsure: number; reason: string } | null;
  waiting: { pending: number } | null;
};

// What the last auto-filing run did, in plain words.
const AI_FILE_REASONS: Record<string, string> = {
  "nothing-new": "nothing new to file",
  off: "it was turned off",
  "no-key": "no Claude key is set",
  "no-free-model": "the free model isn't available",
  limit: "the monthly AI limit was used up",
  "free-limit": "the free model's daily allowance was used up",
  "no-categories": "there are no spending categories",
  unreadable: "the AI's answer couldn't be read",
  "ai-error": "the AI didn't answer",
};

function whenET(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  return new Date(t).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
}

function lastRunText(last: AiFileStatus["last"]): string {
  if (!last) return "Hasn't run since this status was added. It runs when the app opens.";
  const when = whenET(last.at);
  if (last.filed || last.unsure) {
    const parts: string[] = [];
    if (last.filed) parts.push("filed " + (last.filed === 1 ? "1 charge" : last.filed + " charges"));
    if (last.unsure) parts.push("left " + last.unsure + " it wasn't sure about");
    return "Last run " + when + ": " + parts.join(", ") + ".";
  }
  return "Last run " + when + ": " + (AI_FILE_REASONS[last.reason] || "filed nothing") + ".";
}

const label: React.CSSProperties = { display: "block", fontSize: 13, color: "var(--text2)", margin: "10px 0 4px" };

export default function SettingsPage() {
  const [s, setS] = useState<SiteSettings | null>(null);
  const [saved, setSaved] = useState<string>("");
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [categories, setCategories] = useState<Cat[]>([]);
  const [workerLimit, setWorkerLimit] = useState<number>(1);
  const [aiFile, setAiFile] = useState<AiFileStatus | null>(null);
  const [newSource, setNewSource] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  // Which sections are open. All start closed; ?section=<id> opens and scrolls to one.
  const [open, setOpen] = useState<Record<string, boolean>>(initialOpen);
  const toggle = (id: string) => setOpen((o) => ({ ...o, [id]: !o[id] }));
  useEffect(() => {
    const sync = () => {
      const want = sectionFromUrl();
      if (want) setOpen((o) => (o[want] ? o : { ...o, [want]: true }));
    };
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  // Scroll to the section named in the URL once the page has content.
  const scrolled = useRef(false);
  const scrollToWanted = () => {
    if (scrolled.current) return;
    const want = sectionFromUrl();
    if (!want) { scrolled.current = true; return; }
    const el = document.getElementById("settings-" + want);
    if (!el) return;
    scrolled.current = true;
    el.scrollIntoView({ block: "start" });
  };

  useEffect(() => {
    api("/api/books/settings").then((r) => { setS(r.settings); setSaved(JSON.stringify(r.settings)); setWorkerLimit(r.ai_limit_from_worker); setAiFile(r.ai_file || null); }).catch((e) => setError(explain(e)));
    api("/api/books/meta").then((r) => { setAccounts(r.accounts || []); setCategories(r.categories || []); }).catch(() => {});
  }, []);

  useEffect(() => { scrollToWanted(); });

  const header = (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, padding: "4px 4px 0" }}>
      <h1 style={{ margin: 0, fontSize: 28, lineHeight: "34px", fontWeight: 750, letterSpacing: "-.01em" }}>Settings</h1>
      <p style={{ ...muted, fontSize: 14, lineHeight: "19px" }}>Your household's details. Every page and the AI use them.</p>
    </div>
  );

  if (!s) return (
    <div style={{ ...pageStyle, gap: 22 }}>
      <PageHeader title="Settings" />
      <style>{SETTINGS_MOTION_CSS}</style>
      {header}
      <Banner text={error} />
      {!error ? <Loading /> : null}
    </div>
  );
  const patch = (p: Partial<SiteSettings>) => { setS({ ...s, ...p }); setMessage(""); };
  const dirty = JSON.stringify(s) !== saved;
  const save = async () => {
    setBusy(true); setError(""); setMessage("");
    try {
      const r = await api("/api/books/settings", { settings: s });
      setS(r.settings); setSaved(JSON.stringify(r.settings));
      applySiteSettings(r.settings); rememberSiteSettings(r.settings);
      setMessage("Saved. Other pages use the new settings as soon as you open them.");
    } catch (e) {
      const data = (e as any)?.data;
      const names: Record<string, string> = { start_date: "the start date", start_name: "what the budget starts with", income_sources: "the income sources", account_nicknames: "the nicknames", trips: "a trip (each needs a category, a start and an end, in order)", conventions: "the notes for the AI", ai_monthly_limit_usd: "the AI limit (0 to 100 dollars)", ai_engine: "the AI engine" };
      setError(data?.error === "bad-setting" ? "Please check " + (names[data.field] || data.field) + "." : explain(e));
    } finally { setBusy(false); }
  };
  const nick = (a: Account) => (a.mask || "").trim().toUpperCase();
  const linkedKeys = new Set(accounts.map(nick).filter(Boolean));
  const spendCats = categories.filter((c) => !c.income && !c.internal).map((c) => c.name);
  const nickCount = Object.keys(s.account_nicknames).length;

  return (
    <div style={{ ...pageStyle, gap: 22, paddingBottom: 90 }}>
      <PageHeader title="Settings" />
      <style>{SETTINGS_MOTION_CSS}</style>
      {header}
      <Banner text={error} />

      <Group label="Your money">
        <Collapsible divider={false} item={item("networth")} open={!!open.networth} onToggle={() => toggle("networth")}>
          {open.networth && <NetWorthPage inline />}
        </Collapsible>

        <Collapsible divider={true} item={item("banks")} open={!!open.banks} onToggle={() => toggle("banks")}>
          {open.banks && <BanksPage />}
        </Collapsible>

        <Collapsible divider={true} item={item("rename-accounts")} subtitle={nickCount ? nickCount + (nickCount === 1 ? " nickname" : " nicknames") : undefined} open={!!open["rename-accounts"]} onToggle={() => toggle("rename-accounts")}>
            {accounts.length ? accounts.filter((a) => nick(a)).map((a) => (
              <div key={a.account_id} style={{ display: "grid", gap: 2, margin: "8px 0" }}>
                <span style={{ fontSize: 13, color: "var(--text2)" }}>{a.name || "Account"} …{a.mask}{a.institution ? " · " + a.institution : ""}</span>
                <input aria-label={"Nickname for " + (a.name || "account") + " ending " + a.mask} maxLength={40} placeholder={accountDisplayName(a.name, a.mask, "")}
                  value={s.account_nicknames[nick(a)] || ""} onChange={(e) => {
                    const next = { ...s.account_nicknames };
                    if (e.target.value.trim()) next[nick(a)] = e.target.value; else delete next[nick(a)];
                    patch({ account_nicknames: next });
                  }} style={field} />
              </div>
            )) : <p style={muted}>Connect a bank to name its accounts.</p>}
            {Object.keys(s.account_nicknames).some((k) => !linkedKeys.has(k)) ? <p style={muted}>Also kept for accounts not connected right now: {Object.entries(s.account_nicknames).filter(([k]) => !linkedKeys.has(k)).map(([, v]) => v).join(", ")}.</p> : null}
        </Collapsible>
      </Group>

      <Group label="Budget">
        <Collapsible divider={false} item={item("budget-start")} subtitle={s.start_date ? "Since " + (s.start_name || "the start") + " · " + prettyDate(s.start_date) : undefined} open={!!open["budget-start"]} onToggle={() => toggle("budget-start")}>
          <label style={label} htmlFor="set-start">Start date</label>
          <input id="set-start" type="date" value={s.start_date} onChange={(e) => patch({ start_date: e.target.value })} style={field} />
          <label style={label} htmlFor="set-start-name">What started it</label>
          <input id="set-start-name" maxLength={40} placeholder="the move" value={s.start_name} onChange={(e) => patch({ start_name: e.target.value })} style={field} />
          <p style={{ ...muted, marginTop: 6 }}>Filters will say “Since {s.start_name || "…"}” and “Before {s.start_name || "…"}” ({s.start_date ? prettyDate(s.start_date) : "no date"}).</p>
        </Collapsible>

        <Collapsible divider={true} item={item("income-sources")} subtitle={s.income_sources.length + (s.income_sources.length === 1 ? " source" : " sources") + ": " + s.income_sources.slice(0, 3).join(", ") + (s.income_sources.length > 3 ? "…" : "")} open={!!open["income-sources"]} onToggle={() => toggle("income-sources")}>
          <div style={row}>
            {s.income_sources.map((src) => (
              <span key={src} style={{ display: "inline-flex", alignItems: "center", gap: 4, border: "1px solid var(--border)", borderRadius: 18, padding: "4px 4px 4px 12px", fontSize: 14 }}>
                {src}
                <button type="button" aria-label={"Remove " + src} onClick={() => patch({ income_sources: s.income_sources.filter((x) => x !== src) })} style={{ border: 0, background: "transparent", color: "var(--text2)", width: 30, height: 30, fontSize: 18, cursor: "pointer" }}>×</button>
              </span>
            ))}
          </div>
          <form style={{ ...row, marginTop: 8 }} onSubmit={(e) => { e.preventDefault(); const v = newSource.trim(); if (v && !s.income_sources.includes(v)) patch({ income_sources: [...s.income_sources, v] }); setNewSource(""); }}>
            <input aria-label="New income source" placeholder="Add a source" maxLength={40} value={newSource} onChange={(e) => setNewSource(e.target.value)} style={{ ...field, flex: 1, minWidth: 0 }} />
            <button type="submit" style={btn} disabled={!newSource.trim()}>Add</button>
          </form>
        </Collapsible>
        <LinkRow item={item("categories")} divider={true} />
        <LinkRow item={item("rules")} divider={true} />
      </Group>

      <Group label="Trips">
        <Collapsible divider={false} item={item("trips")} subtitle={s.trips.length ? s.trips.length + (s.trips.length === 1 ? " trip" : " trips") + " · Trip Mode " + (s.trip_mode ? "on" : "off") : undefined} open={!!open["trips"]} onToggle={() => toggle("trips")}>
          {s.trips.map((t, i) => {
            const set = (p: Partial<typeof t>) => patch({ trips: s.trips.map((x, j) => (j === i ? { ...x, ...p } : x)) });
            return (
              <div key={i} style={{ display: "grid", gap: 6, padding: "10px 0", borderBottom: "1px solid var(--hairline)" }}>
                <CategoryField label="Trip category" placeholder="Choose its category" categories={[...new Set([t.category, ...spendCats].filter(Boolean))]} value={t.category} onChange={(name) => set({ category: name })} />
                <div style={row}>
                  <input aria-label="Trip start" type="date" value={t.from} onChange={(e) => set({ from: e.target.value })} style={{ ...field, flex: 1, minWidth: 130 }} />
                  <span style={muted}>to</span>
                  <input aria-label="Trip end" type="date" value={t.to} onChange={(e) => set({ to: e.target.value })} style={{ ...field, flex: 1, minWidth: 130 }} />
                  <button type="button" style={linkBtn} onClick={() => patch({ trips: s.trips.filter((_, j) => j !== i) })}>Remove</button>
                </div>
                <label style={row}>
                  <span style={muted}>Local currency</span>
                  <select aria-label="Trip currency" value={t.currency || "COP"} onChange={(e) => set({ currency: e.target.value === "COP" ? undefined : e.target.value })} style={{ ...field, flex: 1, minWidth: 160 }}>
                    {TRIP_LOCAL_CURRENCIES.map((c) => <option key={c} value={c}>{currencyName(c)}</option>)}
                  </select>
                </label>
              </div>
            );
          })}
          <button type="button" style={{ ...btn, marginTop: 8 }} onClick={() => patch({ trips: [...s.trips, { category: "", from: "", to: "" }] })}>Add a trip</button>
          <label style={{ ...row, marginTop: 14, minHeight: 44 }}>
            <input type="checkbox" checked={s.trip_mode === true} onChange={(e) => patch({ trip_mode: e.target.checked })} style={{ width: 22, height: 22 }} />
            <span style={{ flex: 1 }}>Trip Mode: open the Trip page first</span>
          </label>
          <p style={muted}>While on, opening Budget goes straight to <a href={apiBase() + "/trip"} style={{ color: "var(--accent)" }}>the Trip page</a> (its Back to Budget link still gets you home). Off by default. Save to apply.</p>
        </Collapsible>

      </Group>

      <Group label="AI">
        <Collapsible divider={false} item={item("ai-filing")} subtitle={"Auto-filing " + (s.ai_auto_file ? "on" : "off") + " · limit $" + (s.ai_monthly_limit_usd == null || String(s.ai_monthly_limit_usd) === "" ? workerLimit : s.ai_monthly_limit_usd) + " a month"} open={!!open["ai-filing"]} onToggle={() => toggle("ai-filing")}>
          <label style={{ display: "flex", alignItems: "flex-start", gap: 10, minHeight: 44, cursor: "pointer", fontSize: 15, lineHeight: "21px" }}>
            <input type="checkbox" checked={s.ai_auto_file} onChange={(e) => patch({ ai_auto_file: e.target.checked })} style={{ width: 20, height: 20, flex: "0 0 auto", marginTop: 1 }} />
            File new charges automatically (marked AI until you check them)
          </label>
          {aiFile ? (
            <div role="status" style={{ ...muted, margin: "2px 0 8px 30px", display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={{ fontWeight: 600, color: aiFile.on && aiFile.ready ? "var(--success)" : "var(--text2)" }}>
                {!aiFile.on ? "Off" : aiFile.ready ? "On" + (aiFile.engine === "free" ? " (free model)" : aiFile.engine === "claude" ? " (Claude Haiku)" : "") : "On, but no AI engine is available"}
              </span>
              <span>{lastRunText(aiFile.last)}</span>
              {aiFile.waiting && aiFile.waiting.pending ? <span>{aiFile.waiting.pending === 1 ? "1 charge is" : aiFile.waiting.pending + " charges are"} still pending at the bank; it files them once they post.</span> : null}
              <span>Charges you confirm (Looks right) or recategorize become yours, so they no longer show as AI.</span>
            </div>
          ) : null}
          <label style={label} htmlFor="set-limit">Monthly AI limit, in dollars</label>
          <input id="set-limit" inputMode="decimal" placeholder={String(workerLimit)} value={s.ai_monthly_limit_usd == null ? "" : String(s.ai_monthly_limit_usd)}
            onChange={(e) => { const v = e.target.value.replace(/[^0-9.]/g, ""); patch({ ai_monthly_limit_usd: v === "" ? null : (v as unknown as number) }); }} style={field} />
          <p style={{ ...muted, marginTop: 6 }}>Empty uses ${workerLimit}. When it's used up, Ask and auto-filing pause until the 1st.</p>
        </Collapsible>

        <Collapsible divider={true} item={item("notes")} open={!!open["notes"]} onToggle={() => toggle("notes")}>
          <textarea aria-label="Notes for the AI" rows={8} value={s.conventions.join("\n")} onChange={(e) => patch({ conventions: e.target.value.split("\n") })}
            style={{ ...field, height: "auto", minHeight: 160, padding: "10px 12px", resize: "vertical", lineHeight: "20px" }} />
        </Collapsible>

        <Collapsible divider={true} item={item("connect-ai")} open={!!open["connect-ai"]} onToggle={() => toggle("connect-ai")}>
          {open["connect-ai"] && <ConnectAi />}
        </Collapsible>
      </Group>

      <Group label="Data">
        <LinkRow item={item("receipts")} divider={false} />
        <LinkRow item={item("data")} divider={true} />
        <LinkRow item={item("archive")} divider={true} />
      </Group>

      <Group label="Advanced">
        <LinkRow item={item("ai-test")} divider={false} />
      </Group>

      {dirty || message ? <div style={{ position: "sticky", bottom: "var(--bx-nav-h, 0px)", display: "flex", gap: 10, alignItems: "center", padding: "12px 0", background: "var(--bg)", borderTop: "1px solid var(--hairline)" }}>
        <button type="button" style={primary} disabled={busy || !dirty} onClick={save}>{busy ? "Saving…" : "Save settings"}</button>
        {dirty ? <button type="button" style={linkBtn} disabled={busy} onClick={() => { setS(JSON.parse(saved)); setError(""); }}>Undo changes</button> : null}
        <span role="status" style={{ ...muted, flex: 1 }}>{message}</span>
      </div> : null}
    </div>
  );
}
