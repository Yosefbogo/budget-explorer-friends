// Ask: chat with an AI about the books (server: cf/src/ai_chat.js).
// The empty chat opens on live starter cards. Each card's figure is made by code
// (GET /api/books/ask/starters, no model call) and tapping it asks the question behind it.
// The AI reads, and can prepare a change (file transactions, a note, a rule, a budget...)
// shown as a card. Nothing changes until the owner taps Confirm; every change can be undone.
// Every amount in an answer was produced by code and checked on the server; a number the
// AI made up is shown struck out with a note, never as a fact.
// Answers can list the charges they are about; tapping one opens the same transaction sheet
// as everywhere else. Follow-up questions (no numbers in them) sit under the last answer.
// Chats are saved on the server per person (History), so they follow you between the app
// and the browser. The open chat is also kept in this tab (sessionStorage) for reloads.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, explain } from "./api";
import { ACCENT, ON_ACCENT, btn, linkBtn, muted, pageStyle, primary } from "./ui";
import { prettyDate, tileStyle } from "./format";
import { BottomSheet, TransactionSheet } from "./TransactionRow";

type Part = { text?: string; figure?: string; removed?: string };
type Proposal = { id: string; kind: string; title: string; details: string[]; status: "pending" | "busy" | "done" | "cancelled" | "undone"; result?: string; error?: string };
type Row = { id: string; date: string; merchant: string; amount: string; money_in?: boolean; category: string; pending?: boolean };
type Msg = {
  role: "user" | "assistant"; text: string; parts?: Part[]; removed?: number; note?: string; cost?: number; model?: string; error?: boolean;
  proposals?: Proposal[]; followups?: string[]; rows?: Row[]; more_rows?: number; looked?: string[];
};
type Engine = "auto" | "claude" | "free";
type Status = { ready: boolean; missing?: string; engine?: string; choice?: Engine; available?: { claude: boolean; free: boolean }; model: string; spent_this_month: number; limit: number };
type Starter = { id: string; icon: string; label: string; value: string; sub?: string; prompt: string; tone?: "warn" | "danger" | "good" };

// The engine switcher (under the message box): a sheet with the choices. Also decides
// which AI files new charges (Settings shares the same value).
const ENGINES: { id: Engine; name: string; sub: string; badge?: string; hue: number; symbol: string }[] = [
  { id: "claude", name: "Claude Haiku", sub: "Most reliable on harder questions. About half a cent each.", hue: 22, symbol: "✳" },
  { id: "free", name: "Free model", sub: "Open models run by Cloudflare. No account, daily free allowance.", badge: "Free", hue: 150, symbol: "☁" },
  { id: "auto", name: "Automatic", sub: "Claude when a key is set up, otherwise the free model.", hue: 220, symbol: "⟳" },
];
function EngineIcon(props: { id: Engine; size?: number }) {
  const e = ENGINES.find((x) => x.id === props.id) || ENGINES[2];
  const s = props.size || 34;
  return <span aria-hidden="true" style={{ width: s, height: s, flex: "0 0 " + s + "px", borderRadius: Math.round(s / 3), ...tileStyle(e.hue), display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: Math.round(s * 0.52), lineHeight: 1 }}>{e.symbol}</span>;
}
function engineLabel(st: Status | null): string {
  if (!st) return "AI";
  const choice = st.choice || "auto";
  if (choice === "auto") return "Auto · " + (st.engine === "free" ? "Free" : "Claude");
  return choice === "free" ? "Free model" : "Claude Haiku";
}

const STORE = "bx-ask-chat";

// Things Ask can do that need a word from the owner: tapping one puts the start of the
// sentence in the box instead of sending it.
const ACTIONS: { icon: string; text: string; fill: string }[] = [
  { icon: "tag", text: "File a store's charges under a category", fill: "File all charges from " },
  { icon: "rule", text: "Make a rule so a store files itself", fill: "Make a rule: charges from " },
  { icon: "target", text: "Set a budget", fill: "Set the budget for " },
  { icon: "trend", text: "See a trend over the last months", fill: "Show the monthly trend for " },
];

// Shown when the starters can't load (no database yet, or offline).
const FALLBACK: Starter[] = [
  { id: "f1", icon: "calendar", label: "This month", value: "How are we doing?", prompt: "How much did we spend this month, and how does it compare to last month?" },
  { id: "f2", icon: "pie", label: "Categories", value: "Where did it go?", prompt: "What were our biggest categories last month?" },
  { id: "f3", icon: "alert", label: "Budget", value: "Anything over?", prompt: "Are we over budget anywhere this month?" },
  { id: "f4", icon: "file", label: "To file", value: "Uncategorized", prompt: "Go through our uncategorized charges and suggest a category for each one. Prepare the changes for me to confirm." },
];

// What the AI looked at, in the owner's words.
const LOOKED: Record<string, string> = {
  get_totals: "totals", spending_by_category: "categories", monthly_trend: "monthly trend", budget_status: "budget",
  search_transactions: "transactions", accounts_and_net_worth: "accounts", list_categories_and_accounts: "category list",
  list_rules: "rules", get_settings: "settings",
};

const THINKING = ["Reading your transactions…", "Checking the numbers…", "Adding it up in code…", "Almost there…"];

type ChatSummary = { id: string; title: string; updated: string; count: number };

function newChatId(): string {
  try { if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID(); } catch (e) {}
  return "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function loadChat(): { id: string; msgs: Msg[] } {
  try {
    const raw = sessionStorage.getItem(STORE);
    const v = raw ? JSON.parse(raw) : null;
    if (Array.isArray(v)) return { id: newChatId(), msgs: v }; // saved before chats had ids
    if (v && typeof v.id === "string" && Array.isArray(v.msgs)) return { id: v.id, msgs: v.msgs };
  } catch (e) {}
  return { id: newChatId(), msgs: [] };
}

function saveChat(id: string, list: Msg[]) {
  try { sessionStorage.setItem(STORE, JSON.stringify({ id, msgs: list.slice(-80) })); } catch (e) {}
}

// "Today 3:40 PM", "Yesterday", or a date.
function whenLabel(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const day = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const now = new Date();
  if (day(d) === day(now)) return "Today " + d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" });
  if (day(d) === day(new Date(now.getTime() - 86400000))) return "Yesterday";
  return prettyDate(day(d));
}

function greeting(): string {
  let h = 12;
  try { h = Number(new Date().toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: "America/New_York" })) % 24; } catch (e) {}
  return h < 5 ? "Good evening" : h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

// Small screens type with Enter making a new line (the box grows); a keyboard with a mouse
// or trackpad sends on Enter, Shift+Enter for a new line.
function enterSends(): boolean {
  try { return window.matchMedia("(pointer: fine)").matches; } catch (e) { return false; }
}

function cents(usd: number): string {
  if (!(usd > 0)) return "0¢";
  const c = usd * 100;
  return c < 0.1 ? "under 0.1¢" : c < 10 ? c.toFixed(1) + "¢" : c < 100 ? Math.round(c) + "¢" : "$" + usd.toFixed(2);
}

function shortDate(d: string): string {
  return prettyDate(d).replace(/, \d{4}$/, "");
}

// Speech to text where the browser has it (Chrome on Android does). Fills the box; the
// owner still taps Send.
function speechCtor(): any {
  try { const w = window as any; return w.SpeechRecognition || w.webkitSpeechRecognition || null; } catch (e) { return null; }
}

// ---------------------------------------------------------------------------
// Icons, in the same line style as the bottom bar.
function Glyph(props: { name: string; size?: number; stroke?: number }) {
  const s = props.size || 20;
  const d: Record<string, React.ReactNode> = {
    spark: <><path d="M12 2.5c.5 4.6 2.9 7 7.5 7.5-4.6.5-7 2.9-7.5 7.5-.5-4.6-2.9-7-7.5-7.5 4.6-.5 7-2.9 7.5-7.5Z" /><path d="M19 15.5c.2 1.8 1.2 2.8 3 3-1.8.2-2.8 1.2-3 3-.2-1.8-1.2-2.8-3-3 1.8-.2 2.8-1.2 3-3Z" /></>,
    calendar: <><rect x="3.5" y="5" width="17" height="15" rx="3" /><path d="M8 3v4M16 3v4M3.5 10h17" /></>,
    file: <><path d="M3 7.5 12 3l9 4.5-9 4.5Z" /><path d="m3 12 9 4.5 9-4.5M3 16.5 12 21l9-4.5" /></>,
    alert: <><path d="M12 3.5 2.8 19.5h18.4Z" /><path d="M12 10v4M12 17h.01" /></>,
    check: <><circle cx="12" cy="12" r="9" /><path d="m8 12.5 2.7 2.7L16.5 9.5" /></>,
    pie: <><path d="M12 3a9 9 0 1 0 9 9h-9Z" /><path d="M15 3.5A9 9 0 0 1 20.5 9H15Z" /></>,
    receipt: <><path d="M6 3h12v18l-2-1.2-2 1.2-2-1.2-2 1.2-2-1.2-2 1.2z" /><path d="M9 8h6M9 12h6" /></>,
    bank: <path d="M3 10 12 4l9 6M5 10v8M10 10v8M14 10v8M19 10v8M3 20h18" />,
    tag: <><path d="M3 4h8l10 10-8 8L3 12z" /><path d="M7.5 8h.01" /></>,
    rule: <><path d="M4 6h16M4 12h16M4 18h16" /><circle cx="9" cy="6" r="2" fill="var(--bg)" /><circle cx="15" cy="12" r="2" fill="var(--bg)" /><circle cx="9" cy="18" r="2" fill="var(--bg)" /></>,
    target: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="5" /><circle cx="12" cy="12" r="1" /></>,
    trend: <><path d="M3 17l6-6 4 4 8-8" /><path d="M15 7h6v6" /></>,
    history: <><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5M12 7v5l3 2" /></>,
    compose: <><path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6" /><path d="M17.5 2.5a2.1 2.1 0 0 1 3 3L12 14l-4 1 1-4Z" /></>,
    send: <path d="M12 19V5M5 12l7-7 7 7" />,
    mic: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></>,
    stop: <rect x="7" y="7" width="10" height="10" rx="2" />,
    arrow: <path d="m9 6 6 6-6 6" />,
    reply: <><path d="M5 5v6a4 4 0 0 0 4 4h10" /><path d="m15 11 4 4-4 4" /></>,
    retry: <><path d="M20 11a8 8 0 1 0-2.3 5.7" /><path d="M20 4v7h-7" /></>,
    trash: <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />,
    edit: <><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></>,
    undo: <><path d="M9 14 4 9l5-5" /><path d="M4 9h11a5 5 0 0 1 0 10h-3" /></>,
  };
  return <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={props.stroke || 1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d[props.name] || d.spark}</svg>;
}

// The Ask mark: a sparkle on an accent tile.
function Mark(props: { size: number; pulse?: boolean }) {
  const s = props.size;
  return (
    <span aria-hidden="true" className={props.pulse ? "bx-ask-pulse" : undefined}
      style={{ width: s, height: s, flex: "0 0 " + s + "px", borderRadius: Math.round(s * 0.32), background: "var(--accent)", color: "var(--on-accent)", display: "inline-flex", alignItems: "center", justifyContent: "center" }}>
      <Glyph name="spark" size={Math.round(s * 0.62)} stroke={2} />
    </span>
  );
}

const TONES: Record<string, number> = { warn: 35, danger: 4, good: 145 };
const ICON_HUES: Record<string, number> = { calendar: 220, file: 35, alert: 4, check: 145, pie: 275, receipt: 190, bank: 160 };

// Text with "- " lines as a list. Built from React elements only (no HTML), because the
// answer can quote bank text.
function Answer(props: { msg: Msg }) {
  const parts: Part[] = props.msg.parts && props.msg.parts.length ? props.msg.parts : [{ text: props.msg.text }];
  const lines: Part[][] = [[]];
  for (const p of parts) {
    if (p.text == null) { lines[lines.length - 1].push(p); continue; }
    const chunks = p.text.split("\n");
    chunks.forEach((c, i) => {
      if (i > 0) lines.push([]);
      if (c) lines[lines.length - 1].push({ text: c });
    });
  }
  const render = (line: Part[], key: number) => line.map((p, i) => p.figure != null
    ? <strong key={key + "-" + i} style={{ fontVariantNumeric: "tabular-nums", fontWeight: 700 }}>{p.figure}</strong>
    : p.removed != null
      ? <span key={key + "-" + i} title="Removed: this number did not come from your data" style={{ textDecoration: "line-through", color: "var(--text2)" }}>{p.removed}</span>
      : <span key={key + "-" + i}>{p.text}</span>);
  const blocks: React.ReactNode[] = [];
  let bullets: React.ReactNode[] = [];
  const flush = () => {
    if (bullets.length) blocks.push(<ul key={"u" + blocks.length} style={{ margin: "0 0 8px", paddingLeft: 20 }}>{bullets}</ul>);
    bullets = [];
  };
  lines.forEach((line, i) => {
    const first = line[0];
    const isBullet = first && first.text != null && /^\s*[-•*]\s+/.test(first.text);
    if (isBullet) {
      const rest = [{ text: first.text!.replace(/^\s*[-•*]\s+/, "") }, ...line.slice(1)];
      bullets.push(<li key={i} style={{ margin: "4px 0" }}>{render(rest, i)}</li>);
    } else {
      flush();
      if (line.length) blocks.push(<p key={"p" + i} style={{ margin: "0 0 8px" }}>{render(line, i)}</p>);
    }
  });
  flush();
  return <>{blocks}</>;
}

const CSS = `
@keyframes bx-ask-dot{0%,80%,100%{opacity:.25;transform:translateY(0)}40%{opacity:1;transform:translateY(-3px)}}
@keyframes bx-ask-glow{0%,100%{transform:scale(1)}50%{transform:scale(1.1)}}
@keyframes bx-ask-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes bx-ask-shimmer{0%{opacity:.55}50%{opacity:1}100%{opacity:.55}}
.bx-ask-pulse{animation:bx-ask-glow 1.6s ease-in-out infinite}
.bx-ask-dot{display:inline-block;width:6px;height:6px;border-radius:3px;background:var(--text2);animation:bx-ask-dot 1.2s infinite ease-in-out}
.bx-ask-in{animation:bx-ask-in .22s ease-out both}
.bx-ask-skel{background:var(--surface);border-radius:16px;animation:bx-ask-shimmer 1.4s infinite ease-in-out}
.bx-ask-card{transition:transform .12s ease}
.bx-ask-card:active{transform:scale(.97)}
.bx-ask-row:active{background:var(--accent-subtle)}
@media (prefers-reduced-motion: reduce){.bx-ask-pulse,.bx-ask-dot,.bx-ask-in,.bx-ask-skel{animation:none}}
`;

export default function AskPage() {
  const [start] = useState(loadChat);
  const [chatId, setChatId] = useState(start.id);
  const [msgs, setMsgs] = useState<Msg[]>(start.msgs);
  const [history, setHistory] = useState<ChatSummary[] | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyErr, setHistoryErr] = useState("");
  const [deleting, setDeleting] = useState("");
  const [saveErr, setSaveErr] = useState("");
  const sending = useRef(false);
  const saved = useRef("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [thinking, setThinking] = useState(0);
  const [status, setStatus] = useState<Status | null>(null);
  const [starters, setStarters] = useState<Starter[] | null>(null);
  const [chargeId, setChargeId] = useState("");
  const [listening, setListening] = useState(false);
  const recog = useRef<any>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [canSpeak] = useState(() => !!speechCtor());

  useEffect(() => {
    api("/api/books/ask").then(setStatus).catch(() => setStatus({ ready: false, model: "", spent_this_month: 0, limit: 0 }));
  }, []);
  useEffect(() => {
    if (msgs.length || starters != null) return;
    api("/api/books/ask/starters").then((r) => setStarters(Array.isArray(r.cards) && r.cards.length ? r.cards : FALLBACK)).catch(() => setStarters(FALLBACK));
  }, [msgs.length, starters]);
  useEffect(() => { saveChat(chatId, msgs); if (msgs.length || busy) endRef.current?.scrollIntoView({ block: "end", behavior: "smooth" }); }, [msgs, busy, chatId]);
  // Rotate the "thinking" line while an answer is on its way.
  useEffect(() => {
    if (!busy) { setThinking(0); return; }
    const t = setInterval(() => setThinking((n) => Math.min(n + 1, THINKING.length - 1)), 2600);
    return () => clearInterval(t);
  }, [busy]);
  // Save the chat to History once an answer is in (and when a card changes).
  useEffect(() => {
    if (busy || !msgs.length || msgs.some((m) => m.proposals && m.proposals.some((p) => p.status === "busy"))) return;
    const body = JSON.stringify({ id: chatId, messages: msgs.slice(-80) });
    if (body === saved.current) return;
    const t = setTimeout(() => {
      api("/api/books/ask/chats/save", JSON.parse(body))
        .then(() => { saved.current = body; setSaveErr(""); setHistory(null); })
        .catch((e) => setSaveErr("This chat could not be saved to History: " + explain(e)));
    }, 600);
    return () => clearTimeout(t);
  }, [msgs, busy, chatId]);
  // The box grows with each line, up to about six lines, then scrolls.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 150) + "px";
    el.style.overflowY = el.scrollHeight > 150 ? "auto" : "hidden";
  }, [draft]);
  useEffect(() => () => { try { if (recog.current) recog.current.abort(); } catch (e) {} }, []);

  const notReady = status != null && !status.ready;

  const stopListening = () => { try { if (recog.current) recog.current.stop(); } catch (e) {} setListening(false); };
  const startListening = () => {
    const Ctor = speechCtor();
    if (!Ctor || listening) return;
    try {
      const r = new Ctor();
      r.lang = "en-US";
      r.interimResults = true;
      r.continuous = false;
      const before = draft ? draft.replace(/\s+$/, "") + " " : "";
      r.onresult = (ev: any) => {
        let said = "";
        for (let i = 0; i < ev.results.length; i++) said += ev.results[i][0].transcript;
        setDraft((before + said).slice(0, 2000));
      };
      r.onend = () => { setListening(false); recog.current = null; };
      r.onerror = () => { setListening(false); recog.current = null; };
      recog.current = r;
      setListening(true);
      r.start();
    } catch (e) { setListening(false); }
  };

  const send = async (text: string, base?: Msg[]) => {
    const q = text.trim();
    // One question at a time, even if Send is tapped twice before the page redraws.
    if (!q || busy || sending.current) return;
    if (listening) stopListening();
    sending.current = true;
    const next: Msg[] = [...(base || msgs), { role: "user", text: q }];
    setMsgs(next);
    setDraft("");
    setBusy(true);
    try {
      // Tell the AI what happened to its earlier cards.
      const history = next.filter((m) => !m.error).map((m) => ({ role: m.role, text: m.text + (m.proposals || []).map((p) =>
        "\n[Card “" + p.title + "”: " + (p.status === "done" ? "the owner confirmed it" : p.status === "undone" ? "confirmed, then undone" : p.status === "cancelled" ? "the owner cancelled it" : "not confirmed yet") + "]").join("") }));
      const res = await api("/api/books/ask", { messages: history });
      setMsgs([...next, {
        role: "assistant", text: res.text || "", parts: res.parts, removed: res.removed, note: res.note, cost: res.cost, model: res.model,
        proposals: res.proposals && res.proposals.length ? res.proposals : undefined,
        followups: Array.isArray(res.followups) && res.followups.length ? res.followups : undefined,
        rows: Array.isArray(res.rows) && res.rows.length ? res.rows : undefined,
        more_rows: res.more_rows || undefined,
        looked: Array.isArray(res.looked_up) && res.looked_up.length ? res.looked_up : undefined,
      }]);
      setStatus((s) => s ? { ...s, spent_this_month: res.spent_this_month, limit: res.limit } : s);
    } catch (e) {
      setMsgs([...next, { role: "assistant", text: explain(e), error: true }]);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  // Ask the last question again after an error.
  const retry = (i: number) => {
    const q = msgs[i - 1];
    if (!q || q.role !== "user") return;
    send(q.text, msgs.slice(0, i - 1));
  };
  // Put the start of a sentence in the box for the owner to finish.
  const fill = (text: string) => {
    setDraft(text);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) { el.focus(); el.setSelectionRange(text.length, text.length); }
    });
  };

  const setProposal = (id: string, p: Partial<Proposal>) => setMsgs((list) => list.map((m) => m.proposals && m.proposals.some((x) => x.id === id)
    ? { ...m, proposals: m.proposals.map((x) => (x.id === id ? { ...x, ...p } : x)) } : m));
  const act = async (pr: Proposal, what: "confirm" | "undo") => {
    setProposal(pr.id, { status: "busy", error: "" });
    try {
      const r = await api("/api/books/ask/" + what, { id: pr.id });
      setProposal(pr.id, { status: what === "confirm" ? "done" : "undone", result: r.message });
    } catch (e) {
      const code = (e as Error)?.message;
      const text = code === "proposal-expired" ? "This card has expired. Ask again for a fresh one." : code === "proposal-used" ? "This card was already used." : code === "undo-expired" ? "This can no longer be undone here. Change it on Transactions." : code === "txn-changed" ? "That transaction changed since the card was made, so nothing was saved." : explain(e);
      setProposal(pr.id, { status: what === "confirm" ? (code === "proposal-used" ? "done" : "pending") : "done", error: text });
    }
  };
  const card = (pr: Proposal) => {
    const done = pr.status === "done" && !pr.error;
    const off = pr.status === "cancelled" || pr.status === "undone";
    return (
      <div key={pr.id} role="group" aria-label={"Proposed change: " + pr.title} className="bx-ask-in"
        style={{ border: "1px solid " + (done ? "var(--success)" : "var(--hairline)"), borderRadius: 16, padding: 14, background: "var(--bg)", display: "grid", gap: 10, boxShadow: "0 1px 4px rgba(0,0,0,.06)" }}>
        <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
          <span aria-hidden="true" style={{ width: 32, height: 32, flex: "0 0 32px", borderRadius: 10, display: "inline-flex", alignItems: "center", justifyContent: "center", ...(done ? tileStyle(145) : off ? { background: "var(--surface)", color: "var(--text2)" } : tileStyle(220)) }}>
            <Glyph name={done ? "check" : pr.status === "undone" ? "undo" : pr.kind === "rule" ? "rule" : pr.kind === "note" ? "edit" : "tag"} size={18} />
          </span>
          <span style={{ display: "grid", gap: 2, minWidth: 0 }}>
            <span style={{ fontSize: 12, fontWeight: 700, letterSpacing: ".03em", textTransform: "uppercase", color: "var(--text2)" }}>
              {done ? "Done" : pr.status === "cancelled" ? "Cancelled" : pr.status === "undone" ? "Undone" : "Ready to confirm"}
            </span>
            <strong style={{ fontSize: 15, lineHeight: "20px", overflowWrap: "anywhere", textDecoration: pr.status === "cancelled" ? "line-through" : "none" }}>{pr.title}</strong>
          </span>
        </div>
        {pr.details.length ? (
          <div style={{ display: "grid", gap: 3, padding: "8px 10px", borderRadius: 10, background: "var(--surface)" }}>
            {pr.details.map((d, i) => <span key={i} style={{ fontSize: 13, lineHeight: "18px", color: "var(--text2)", overflowWrap: "anywhere" }}>{d}</span>)}
          </div>
        ) : null}
        {pr.result ? <span role="status" style={{ fontSize: 14, color: done ? "var(--success)" : "var(--text)" }}>{pr.result}</span> : null}
        {pr.error ? <span role="alert" style={{ fontSize: 14, color: "var(--danger)" }}>{pr.error}</span> : null}
        {pr.status === "pending" || pr.status === "busy" ? (
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" style={{ ...primary, flex: 1 }} disabled={pr.status === "busy"} onClick={() => act(pr, "confirm")}>{pr.status === "busy" ? "Saving…" : "Confirm"}</button>
            <button type="button" style={btn} disabled={pr.status === "busy"} onClick={() => setProposal(pr.id, { status: "cancelled", error: "" })}>Cancel</button>
          </div>
        ) : done ? (
          <div><button type="button" style={{ ...linkBtn, display: "inline-flex", alignItems: "center", gap: 6, paddingLeft: 0 }} onClick={() => act(pr, "undo")}><Glyph name="undo" size={16} />Undo</button></div>
        ) : pr.status === "cancelled" ? <span style={{ ...muted, fontSize: 13 }}>Nothing changed.</span> : null}
      </div>
    );
  };

  // The charges an answer is about. A tap opens the same sheet as on Transactions.
  const rowList = (m: Msg) => m.rows && m.rows.length ? (
    <div className="bx-ask-in" style={{ border: "1px solid var(--hairline)", borderRadius: 16, overflow: "hidden", background: "var(--bg)" }}>
      {m.rows.map((r, i) => (
        <button key={r.id} type="button" className="bx-ask-row" data-open-charge={r.id} onClick={() => setChargeId(r.id)}
          aria-label={"Open " + (r.merchant || "charge") + ", " + r.amount + ", " + prettyDate(r.date)}
          style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", minHeight: 56, padding: "8px 12px", border: 0, borderTop: i ? "1px solid var(--hairline)" : 0, background: "transparent", color: "var(--text)", font: "inherit", textAlign: "left", cursor: "pointer" }}>
          <span style={{ flex: 1, minWidth: 0, display: "grid", gap: 1 }}>
            <span style={{ fontSize: 15, fontWeight: 550, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.merchant || "(no name)"}</span>
            <span style={{ fontSize: 12.5, color: "var(--text2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {shortDate(r.date)} · {r.category === "(uncategorized)" ? <span style={{ color: "var(--danger)" }}>No category</span> : r.category}{r.pending ? " · Pending" : ""}
            </span>
          </span>
          <span style={{ fontSize: 15, fontWeight: 650, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", color: r.money_in ? "var(--success)" : "var(--text)" }}>{(r.money_in ? "+" : "−") + r.amount}</span>
          <span style={{ color: "var(--text2)", display: "inline-flex" }}><Glyph name="arrow" size={16} /></span>
        </button>
      ))}
      {m.more_rows ? <div style={{ padding: "8px 12px", borderTop: "1px solid var(--hairline)", fontSize: 13, color: "var(--text2)" }}>and {m.more_rows.toLocaleString("en-US")} more on Transactions</div> : null}
    </div>
  ) : null;

  const [picking, setPicking] = useState(false);
  const [switchErr, setSwitchErr] = useState("");
  const choose = async (id: Engine) => {
    setSwitchErr("");
    const before = status;
    setStatus((st) => (st ? { ...st, choice: id } : st));
    try {
      await api("/api/books/ask/engine", { engine: id });
      setStatus(await api("/api/books/ask"));
      setPicking(false);
    } catch (e) { setStatus(before); setSwitchErr(explain(e)); }
  };
  const picker = picking ? (
    <BottomSheet title="AI engine" onClose={() => setPicking(false)}>
      <div role="radiogroup" aria-label="AI engine" style={{ display: "grid", gap: 8, paddingBottom: 6 }}>
        {ENGINES.map((e) => {
          const on = (status?.choice || "auto") === e.id;
          const off = e.id === "claude" ? status?.available?.claude === false : e.id === "free" ? status?.available?.free === false : false;
          return (
            <button key={e.id} type="button" role="radio" aria-checked={on} disabled={off} onClick={() => choose(e.id)}
              style={{ display: "flex", alignItems: "center", gap: 12, width: "100%", minHeight: 68, padding: "10px 12px", borderRadius: 14, textAlign: "left", font: "inherit", color: "var(--text)", cursor: off ? "default" : "pointer", opacity: off ? 0.5 : 1,
                border: on ? "2px solid var(--accent)" : "1px solid var(--hairline)", background: on ? "var(--accent-subtle)" : "var(--surface)" }}>
              <EngineIcon id={e.id} />
              <span style={{ flex: 1, minWidth: 0, display: "grid", gap: 2 }}>
                <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 15, fontWeight: 650 }}>{e.name}
                  {e.badge ? <span style={{ fontSize: 11, fontWeight: 700, padding: "1px 7px", borderRadius: 999, ...tileStyle(e.hue) }}>{e.badge}</span> : null}</span>
                <span style={{ fontSize: 13, color: "var(--text2)", lineHeight: "17px" }}>{off ? (e.id === "claude" ? "Needs an Anthropic key (ANTHROPIC_API_KEY in Cloudflare)." : "The free AI isn't connected to the website yet.") : e.sub}</span>
              </span>
              <span aria-hidden="true" style={{ width: 22, height: 22, flex: "0 0 22px", borderRadius: 11, display: "inline-flex", alignItems: "center", justifyContent: "center", background: on ? "var(--accent)" : "transparent", border: on ? 0 : "1.5px solid var(--border)", color: "var(--on-accent)", fontSize: 13, fontWeight: 800 }}>{on ? "✓" : ""}</span>
            </button>
          );
        })}
        {switchErr ? <span role="alert" style={{ fontSize: 13, color: "var(--danger)" }}>{switchErr}</span> : null}
        {status && status.limit > 0 ? (
          <span style={{ ...muted, fontSize: 12, textAlign: "center" }}>Claude this month: {cents(status.spent_this_month)} of the {status.limit < 1 ? Math.round(status.limit * 100) + "¢" : "$" + status.limit.toFixed(2)} limit.</span>
        ) : null}
        <span style={{ ...muted, fontSize: 12, textAlign: "center" }}>Also used to file new charges. Every amount is checked against your data on any engine.</span>
      </div>
    </BottomSheet>
  ) : null;

  const clear = () => { if (listening) stopListening(); setMsgs([]); setChatId(newChatId()); saved.current = ""; setSaveErr(""); setDraft(""); setStarters(null); };
  const openHistory = () => {
    setHistoryOpen(true);
    setHistoryErr("");
    setDeleting("");
    api("/api/books/ask/chats").then((r) => setHistory(r.chats || [])).catch((e) => { setHistory([]); setHistoryErr(explain(e)); });
  };
  const openChat = async (id: string) => {
    if (busy) return;
    setHistoryErr("");
    try {
      const chat = await api("/api/books/ask/chats?id=" + encodeURIComponent(id));
      const list: Msg[] = Array.isArray(chat.messages) ? chat.messages : [];
      saved.current = JSON.stringify({ id, messages: list.slice(-80) });
      setChatId(id);
      setMsgs(list);
      setSaveErr("");
      setHistoryOpen(false);
    } catch (e) { setHistoryErr(explain(e)); }
  };
  const removeChat = async (id: string) => {
    setHistoryErr("");
    try {
      await api("/api/books/ask/chats/delete", { id });
      setHistory((h) => (h || []).filter((c) => c.id !== id));
      setDeleting("");
      if (id === chatId) clear();
    } catch (e) { setHistoryErr(explain(e)); }
  };
  const historySheet = historyOpen ? (
    <BottomSheet title="Chat history" onClose={() => setHistoryOpen(false)}>
      <div style={{ display: "grid", gap: 6, paddingBottom: 8 }}>
        <button type="button" onClick={() => { clear(); setHistoryOpen(false); }} style={{ ...btn, justifyContent: "flex-start", display: "inline-flex", alignItems: "center", gap: 8 }}><Glyph name="compose" size={18} />New chat</button>
        {history == null ? <p style={muted}>Loading…</p> : null}
        {history && !history.length && !historyErr ? <p style={muted}>No saved chats yet. Each chat is saved here after its first answer.</p> : null}
        {(history || []).map((c) => (
          <div key={c.id} style={{ display: "flex", alignItems: "center", gap: 6, borderRadius: 12, border: c.id === chatId ? "2px solid var(--accent)" : "1px solid var(--hairline)", background: "var(--surface)" }}>
            <button type="button" onClick={() => openChat(c.id)} style={{ flex: 1, minWidth: 0, minHeight: 56, display: "grid", gap: 2, padding: "8px 12px", textAlign: "left", font: "inherit", color: "var(--text)", background: "transparent", border: 0, cursor: "pointer" }}>
              <span style={{ fontSize: 15, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.title}</span>
              <span style={{ fontSize: 12, color: "var(--text2)" }}>{whenLabel(c.updated)} · {c.count === 1 ? "1 message" : c.count + " messages"}</span>
            </button>
            {deleting === c.id
              ? <button type="button" onClick={() => removeChat(c.id)} style={{ ...btn, color: "var(--danger)", marginRight: 6 }}>Delete</button>
              : <button type="button" aria-label={"Delete chat: " + c.title} onClick={() => setDeleting(c.id)} style={{ ...linkBtn, minWidth: 44, color: "var(--text2)" }}><Glyph name="trash" size={18} stroke={2} /></button>}
          </div>
        ))}
        {historyErr ? <span role="alert" style={{ fontSize: 13, color: "var(--danger)" }}>{historyErr}</span> : null}
      </div>
    </BottomSheet>
  ) : null;

  const iconBtn: React.CSSProperties = { width: 44, height: 44, borderRadius: 22, border: 0, background: "transparent", color: "var(--text)", display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "0 0 auto" };

  const empty = (
    <div style={{ display: "grid", gap: 18 }}>
      <div style={{ display: "grid", justifyItems: "start", gap: 12 }}>
        <Mark size={44} />
        <div style={{ display: "grid", gap: 4 }}>
          <h1 style={{ margin: 0, fontSize: 26, lineHeight: "31px", fontWeight: 750, letterSpacing: "-.01em" }}>{greeting()}.</h1>
          <p style={{ margin: 0, fontSize: 16, lineHeight: "22px", color: "var(--text2)" }}>Ask about your money, or tell me what to change.</p>
        </div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 }} aria-label="Starters">
        {starters == null
          ? [0, 1, 2, 3].map((i) => <div key={i} className="bx-ask-skel" style={{ height: 112 }} />)
          : starters.map((s) => {
            const hue = s.tone ? TONES[s.tone] : ICON_HUES[s.icon] ?? 220;
            return (
              <button key={s.id} type="button" className="bx-ask-card" data-starter={s.id} disabled={busy || notReady} onClick={() => send(s.prompt)}
                aria-label={s.label + ": " + s.value + (s.sub ? ", " + s.sub : "") + ". Ask: " + s.prompt}
                style={{ display: "grid", alignContent: "start", gap: 6, minHeight: 112, padding: 12, borderRadius: 16, border: "1px solid var(--hairline)", background: "var(--surface)", color: "var(--text)", font: "inherit", textAlign: "left", cursor: "pointer", minWidth: 0, opacity: notReady ? 0.6 : 1 }}>
                <span style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                  <span aria-hidden="true" style={{ width: 26, height: 26, flex: "0 0 26px", borderRadius: 8, display: "inline-flex", alignItems: "center", justifyContent: "center", ...tileStyle(hue) }}><Glyph name={s.icon} size={15} stroke={2.1} /></span>
                  <span style={{ fontSize: 12.5, fontWeight: 650, color: "var(--text2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.label}</span>
                </span>
                <span style={{ fontSize: 19, lineHeight: "24px", fontWeight: 750, fontVariantNumeric: "tabular-nums", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.value}</span>
                {s.sub ? <span style={{ fontSize: 12.5, lineHeight: "16px", color: s.tone === "danger" ? "var(--danger)" : "var(--text2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.sub}</span> : null}
              </button>
            );
          })}
      </div>
      <div style={{ display: "grid", gap: 6 }}>
        <span style={{ fontSize: 12, fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase", color: "var(--text2)", paddingLeft: 2 }}>It can also</span>
        <div style={{ border: "1px solid var(--hairline)", borderRadius: 16, overflow: "hidden" }}>
          {ACTIONS.map((a, i) => (
            <button key={a.text} type="button" className="bx-ask-row" data-action={a.icon} disabled={notReady} onClick={() => fill(a.fill)}
              style={{ display: "flex", alignItems: "center", gap: 12, width: "100%", minHeight: 52, padding: "0 12px", border: 0, borderTop: i ? "1px solid var(--hairline)" : 0, background: "transparent", color: "var(--text)", font: "inherit", fontSize: 15, textAlign: "left", cursor: "pointer" }}>
              <span style={{ color: "var(--accent)", display: "inline-flex" }}><Glyph name={a.icon} size={19} /></span>
              <span style={{ flex: 1, minWidth: 0 }}>{a.text}</span>
              <span style={{ color: "var(--text2)", display: "inline-flex" }}><Glyph name="arrow" size={16} /></span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );

  const lastAnswer = msgs.length && msgs[msgs.length - 1].role === "assistant" ? msgs.length - 1 : -1;
  const canSend = !!draft.trim() && !busy && !notReady;
  const showMic = canSpeak && (!draft.trim() || listening);

  return (
    <div style={{ ...pageStyle, paddingBottom: 0, gap: 12 }}>
      <style>{CSS}</style>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 44 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          {msgs.length ? <Mark size={28} /> : null}
          <span style={{ fontSize: msgs.length ? 20 : 15, fontWeight: msgs.length ? 750 : 650, color: msgs.length ? "var(--text)" : "var(--text2)" }}>Ask</span>
        </span>
        <span style={{ display: "inline-flex", alignItems: "center" }}>
          <button type="button" onClick={openHistory} aria-haspopup="dialog" aria-label="Chat history" title="Chat history" style={iconBtn}><Glyph name="history" size={21} /></button>
          {msgs.length ? <button type="button" onClick={clear} aria-label="New chat" title="New chat" style={iconBtn}><Glyph name="compose" size={21} /></button> : null}
        </span>
      </div>
      {picker}
      {historySheet}
      {chargeId ? <TransactionSheet transactionId={chargeId} onClose={() => setChargeId("")} /> : null}
      {notReady ? <p role="alert" style={{ ...muted, color: "var(--danger)", padding: "10px 12px", borderRadius: 12, border: "1px solid var(--danger)" }}>{explain({ message: status!.missing || "ai-key-missing" })}</p> : null}

      <div style={{ display: "flex", flexDirection: "column", gap: 16, minHeight: "48vh" }}>
        {!msgs.length ? empty : null}
        {msgs.map((m, i) => m.role === "user" ? (
          <div key={i} className="bx-ask-in" style={{ alignSelf: "flex-end", maxWidth: "85%", background: ACCENT, color: ON_ACCENT, borderRadius: "20px 20px 6px 20px", padding: "10px 14px", fontSize: 15.5, lineHeight: "21px", overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{m.text}</div>
        ) : (
          <div key={i} className="bx-ask-in" style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
            <span style={{ paddingTop: 1 }}><Mark size={26} /></span>
            <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 10 }}>
              {m.error ? (
                <div role="alert" style={{ display: "grid", gap: 8, padding: "10px 12px", borderRadius: 14, border: "1px solid var(--danger)", color: "var(--danger)", fontSize: 15, lineHeight: "21px", overflowWrap: "anywhere" }}>
                  <span>{m.text}</span>
                  {i === msgs.length - 1 && msgs[i - 1] && msgs[i - 1].role === "user" ? (
                    <span><button type="button" onClick={() => retry(i)} disabled={busy} style={{ ...btn, display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text)" }}><Glyph name="retry" size={16} />Try again</button></span>
                  ) : null}
                </div>
              ) : (
                <div style={{ fontSize: 15.5, lineHeight: "23px", overflowWrap: "anywhere", color: "var(--text)", marginBottom: -8 }}><Answer msg={m} /></div>
              )}
              {rowList(m)}
              {m.proposals ? m.proposals.map(card) : null}
              {!m.error ? (
                <span style={{ fontSize: 12, lineHeight: "16px", color: "var(--text2)" }}>
                  {m.removed ? <span style={{ color: "var(--danger)", fontWeight: 600 }}>{m.removed === 1 ? "1 number" : m.removed + " numbers"} struck out: not from your data. </span> : null}
                  {m.note ? m.note + " " : null}
                  {m.looked && m.looked.length ? "Checked " + [...new Set(m.looked.map((x) => LOOKED[x]).filter(Boolean))].join(", ") + ". " : null}
                  {m.model ? m.model : null}{m.cost != null ? (m.cost > 0 ? " · " + cents(m.cost) : " · free") : null}
                </span>
              ) : null}
              {i === lastAnswer && !busy && m.followups && m.followups.length ? (
                <div style={{ display: "grid", gap: 6, justifyItems: "start" }} aria-label="Follow-up questions">
                  {m.followups.map((f) => (
                    <button key={f} type="button" data-followup={f} disabled={notReady} onClick={() => send(f)}
                      style={{ display: "inline-flex", alignItems: "center", gap: 8, minHeight: 44, maxWidth: "100%", padding: "8px 14px 8px 11px", borderRadius: 14, border: 0, background: "var(--accent-subtle)", color: "var(--accent)", font: "inherit", fontSize: 14.5, fontWeight: 600, textAlign: "left", cursor: "pointer" }}>
                      <span style={{ display: "inline-flex", flex: "0 0 auto" }}><Glyph name="reply" size={16} stroke={2.2} /></span>
                      <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{f}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        ))}
        {busy ? (
          <div className="bx-ask-in" style={{ display: "flex", gap: 10, alignItems: "center" }} role="status" aria-live="polite">
            <Mark size={26} pulse />
            <span style={{ display: "inline-flex", gap: 4, alignItems: "center" }} aria-hidden="true">
              <span className="bx-ask-dot" /><span className="bx-ask-dot" style={{ animationDelay: ".15s" }} /><span className="bx-ask-dot" style={{ animationDelay: ".3s" }} />
            </span>
            <span style={{ fontSize: 14, color: "var(--text2)" }}>{THINKING[thinking]}</span>
          </div>
        ) : null}
        {saveErr ? <span role="alert" style={{ fontSize: 12, color: "var(--danger)", paddingLeft: 4 }}>{saveErr}</span> : null}
        <div ref={endRef} />
      </div>

      <div style={{ position: "sticky", bottom: "var(--bx-nav-h, 0px)", padding: "8px 0 4px", background: "var(--bg)", zIndex: 2 }}>
        <form onSubmit={(e) => { e.preventDefault(); send(draft); }}
          style={{ display: "flex", alignItems: "flex-end", gap: 2, padding: 4, paddingLeft: 16, borderRadius: 26, border: "1px solid " + (listening ? "var(--accent)" : "var(--border)"), background: "var(--surface)" }}>
          <textarea ref={inputRef} aria-label="Ask about your money" placeholder={listening ? "Listening…" : "Ask anything…"} rows={1} value={draft} maxLength={2000}
            enterKeyHint={enterSends() ? "send" : "enter"}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !(e.nativeEvent as any).isComposing && enterSends()) { e.preventDefault(); send(draft); } }}
            style={{ flex: 1, minWidth: 0, resize: "none", height: 44, minHeight: 44, maxHeight: 150, overflowY: "hidden", boxSizing: "border-box", border: 0, padding: "12px 0", font: "inherit", fontSize: 16, lineHeight: "20px", background: "transparent", color: "var(--text)", outline: "none" }} />
          {showMic ? (
            <button type="button" aria-label={listening ? "Stop listening" : "Speak your question"} aria-pressed={listening} disabled={busy || notReady}
              onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()}
              onClick={() => (listening ? stopListening() : startListening())}
              style={{ ...iconBtn, background: listening ? "var(--accent-subtle)" : "transparent", color: listening ? "var(--accent)" : "var(--text2)" }}>
              <Glyph name={listening ? "stop" : "mic"} size={21} stroke={2} />
            </button>
          ) : null}
          {/* Send: pressing it must not take focus from the box. Otherwise the keyboard starts
              closing on touch, the page jumps, and the tap can land beside the button. */}
          {!showMic || draft.trim() ? (
            <button type="submit" aria-label="Send" disabled={!canSend}
              onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()}
              style={{ width: 44, height: 44, flex: "0 0 auto", borderRadius: 22, border: 0, background: ACCENT, color: ON_ACCENT, opacity: canSend ? 1 : 0.4, cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", touchAction: "manipulation", WebkitTapHighlightColor: "transparent" }}>
              <Glyph name="send" size={20} stroke={2.3} />
            </button>
          ) : null}
        </form>
        <div style={{ display: "flex", justifyContent: "center" }}>
          <button type="button" onClick={() => { setSwitchErr(""); setPicking(true); }} aria-haspopup="dialog" aria-label={"AI engine: " + engineLabel(status) + ". Change"}
            style={{ display: "inline-flex", alignItems: "center", gap: 6, minHeight: 36, padding: "0 10px", borderRadius: 999, border: 0, background: "transparent", color: "var(--text2)", font: "inherit", fontSize: 12.5, cursor: "pointer" }}>
            <EngineIcon id={status?.choice === "auto" || !status?.choice ? (status?.engine === "free" ? "free" : "claude") : status.choice} size={18} />
            {engineLabel(status)}
            {status && status.limit > 0 && status.engine !== "free" ? " · " + cents(status.spent_this_month) + " this month" : ""}
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
          </button>
        </div>
      </div>
    </div>
  );
}
