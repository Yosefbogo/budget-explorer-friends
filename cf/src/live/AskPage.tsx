// Ask: chat with Claude Haiku about the books (server: cf/src/ai_chat.js).
// Claude reads, and can prepare a change (file transactions, a note, a rule) shown as a card.
// Nothing changes until the owner taps Confirm; every confirmed change can be undone.
// Every amount in an answer was produced by code and checked on the server; a number
// Claude made up is shown struck out with a note, never as a fact.
// Chats are saved on the server per person (History), so they follow you between the app
// and the browser. The open chat is also kept in this tab (sessionStorage) for reloads.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, explain } from "./api";
import { ACCENT, ON_ACCENT, PageHeader, btn, linkBtn, muted, pageStyle, primary } from "./ui";
import { prettyDate, tileStyle } from "./format";
import { BottomSheet } from "./TransactionRow";

type Part = { text?: string; figure?: string; removed?: string };
type Proposal = { id: string; kind: string; title: string; details: string[]; status: "pending" | "busy" | "done" | "cancelled" | "undone"; result?: string; error?: string };
type Msg = { role: "user" | "assistant"; text: string; parts?: Part[]; removed?: number; note?: string; cost?: number; model?: string; error?: boolean; proposals?: Proposal[] };
type Engine = "auto" | "claude" | "free";
type Status = { ready: boolean; missing?: string; engine?: string; choice?: Engine; available?: { claude: boolean; free: boolean }; model: string; spent_this_month: number; limit: number };

// The engine switcher (top of Ask): one pill, and a sheet with the choices. Also decides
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
const SUGGESTIONS = [
  "How much did we spend this month?",
  "What were our biggest categories last month?",
  "How does this month compare to last month?",
  "Are we over budget anywhere?",
  "What did we spend on groceries since August?",
  "Show our largest charges this month",
  "What's our net worth?",
  "File all Starbucks charges under Coffee",
];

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
    ? <strong key={key + "-" + i} style={{ fontVariantNumeric: "tabular-nums" }}>{p.figure}</strong>
    : p.removed != null
      ? <span key={key + "-" + i} title="Removed: this number did not come from your data" style={{ textDecoration: "line-through", color: "var(--text2)" }}>{p.removed}</span>
      : <span key={key + "-" + i}>{p.text}</span>);
  const blocks: React.ReactNode[] = [];
  let bullets: React.ReactNode[] = [];
  const flush = () => {
    if (bullets.length) blocks.push(<ul key={"u" + blocks.length} style={{ margin: "2px 0", paddingLeft: 20 }}>{bullets}</ul>);
    bullets = [];
  };
  lines.forEach((line, i) => {
    const first = line[0];
    const isBullet = first && first.text != null && /^\s*[-•*]\s+/.test(first.text);
    if (isBullet) {
      const rest = [{ text: first.text!.replace(/^\s*[-•*]\s+/, "") }, ...line.slice(1)];
      bullets.push(<li key={i} style={{ margin: "3px 0" }}>{render(rest, i)}</li>);
    } else {
      flush();
      if (line.length) blocks.push(<p key={"p" + i} style={{ margin: "0 0 6px" }}>{render(line, i)}</p>);
    }
  });
  flush();
  return <>{blocks}</>;
}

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
  const [status, setStatus] = useState<Status | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    api("/api/books/ask").then(setStatus).catch(() => setStatus({ ready: false, model: "", spent_this_month: 0, limit: 0 }));
  }, []);
  useEffect(() => { saveChat(chatId, msgs); endRef.current?.scrollIntoView({ block: "end", behavior: "smooth" }); }, [msgs, busy, chatId]);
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
    el.style.height = Math.min(el.scrollHeight + 2, 160) + "px";
    el.style.overflowY = el.scrollHeight > 158 ? "auto" : "hidden";
  }, [draft]);

  const send = async (text: string) => {
    const q = text.trim();
    // One question at a time, even if Send is tapped twice before the page redraws.
    if (!q || busy || sending.current) return;
    sending.current = true;
    const next: Msg[] = [...msgs, { role: "user", text: q }];
    setMsgs(next);
    setDraft("");
    setBusy(true);
    try {
      // Tell Claude what happened to its earlier cards.
      const history = next.filter((m) => !m.error).map((m) => ({ role: m.role, text: m.text + (m.proposals || []).map((p) =>
        "\n[Card “" + p.title + "”: " + (p.status === "done" ? "the owner confirmed it" : p.status === "undone" ? "confirmed, then undone" : p.status === "cancelled" ? "the owner cancelled it" : "not confirmed yet") + "]").join("") }));
      const res = await api("/api/books/ask", { messages: history });
      setMsgs([...next, { role: "assistant", text: res.text || "", parts: res.parts, removed: res.removed, note: res.note, cost: res.cost, model: res.model, proposals: res.proposals && res.proposals.length ? res.proposals : undefined }]);
      setStatus((s) => s ? { ...s, spent_this_month: res.spent_this_month, limit: res.limit } : s);
    } catch (e) {
      setMsgs([...next, { role: "assistant", text: explain(e), error: true }]);
    } finally {
      sending.current = false;
      setBusy(false);
    }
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
  const card = (pr: Proposal) => (
    <div key={pr.id} role="group" aria-label={"Proposed change: " + pr.title} style={{ border: "1px solid " + (pr.status === "done" ? "var(--success)" : "var(--border)"), borderRadius: 14, padding: "12px 13px", background: "var(--bg)", display: "grid", gap: 8 }}>
      <strong style={{ fontSize: 15 }}>{pr.title}</strong>
      <div style={{ display: "grid", gap: 2 }}>
        {pr.details.map((d, i) => <span key={i} style={{ fontSize: 13, color: "var(--text2)", overflowWrap: "anywhere" }}>{d}</span>)}
      </div>
      {pr.result ? <span role="status" style={{ fontSize: 14, color: pr.status === "done" ? "var(--success)" : "var(--text)" }}>{pr.result}</span> : null}
      {pr.error ? <span role="alert" style={{ fontSize: 14, color: "var(--danger)" }}>{pr.error}</span> : null}
      {pr.status === "pending" || pr.status === "busy" ? (
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" style={{ ...primary, flex: 1 }} disabled={pr.status === "busy"} onClick={() => act(pr, "confirm")}>{pr.status === "busy" ? "Saving…" : "Confirm"}</button>
          <button type="button" style={btn} disabled={pr.status === "busy"} onClick={() => setProposal(pr.id, { status: "cancelled", error: "" })}>Cancel</button>
        </div>
      ) : pr.status === "done" && !pr.error ? (
        <div><button type="button" style={linkBtn} onClick={() => act(pr, "undo")}>Undo</button></div>
      ) : pr.status === "cancelled" ? <span style={{ ...muted, fontSize: 13 }}>Cancelled. Nothing changed.</span> : null}
    </div>
  );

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
        <span style={{ ...muted, fontSize: 12, textAlign: "center" }}>Also used to file new charges. Every amount is checked against your data on any engine.</span>
      </div>
    </BottomSheet>
  ) : null;

  const clear = () => { setMsgs([]); setChatId(newChatId()); saved.current = ""; setSaveErr(""); inputRef.current?.focus(); };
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
        <button type="button" onClick={() => { clear(); setHistoryOpen(false); }} style={{ ...btn, justifyContent: "flex-start", gap: 8 }}>+ New chat</button>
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
              : <button type="button" aria-label={"Delete chat: " + c.title} onClick={() => setDeleting(c.id)} style={{ ...linkBtn, minWidth: 44, color: "var(--text2)" }}>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></svg>
                </button>}
          </div>
        ))}
        {historyErr ? <span role="alert" style={{ fontSize: 13, color: "var(--danger)" }}>{historyErr}</span> : null}
      </div>
    </BottomSheet>
  ) : null;
  const bubble = (mine: boolean): React.CSSProperties => ({
    alignSelf: mine ? "flex-end" : "stretch",
    maxWidth: mine ? "85%" : "100%",
    background: mine ? ACCENT : "var(--surface)",
    color: mine ? ON_ACCENT : "var(--text)",
    border: mine ? 0 : "1px solid var(--hairline)",
    borderRadius: 16,
    padding: "10px 13px",
    fontSize: 15,
    lineHeight: "21px",
    overflowWrap: "anywhere",
    whiteSpace: mine ? "pre-wrap" : "normal",
  });

  return (
    <div style={{ ...pageStyle, paddingBottom: 0 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <button type="button" onClick={() => { setSwitchErr(""); setPicking(true); }} aria-haspopup="dialog" aria-label={"AI engine: " + engineLabel(status) + ". Change"}
          style={{ display: "inline-flex", alignItems: "center", gap: 8, minHeight: 40, padding: "0 12px 0 5px", borderRadius: 999, border: "1px solid var(--hairline)", background: "var(--surface)", color: "var(--text)", font: "inherit", fontSize: 14, fontWeight: 650, cursor: "pointer", boxShadow: "0 1px 3px rgba(0,0,0,.06)" }}>
          <EngineIcon id={status?.choice === "auto" || !status?.choice ? (status?.engine === "free" ? "free" : "claude") : status.choice} size={30} />
          {engineLabel(status)}
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text2)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        </button>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
          <button type="button" onClick={openHistory} aria-haspopup="dialog" style={{ ...linkBtn, display: "inline-flex", alignItems: "center", gap: 6 }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5M12 7v5l3 2" /></svg>
            History
          </button>
          {msgs.length ? <button type="button" onClick={clear} style={linkBtn}>New chat</button> : null}
        </span>
      </div>
      <PageHeader title="Ask" sub={<>Ask anything about your money. It can prepare changes too; nothing changes until you tap Confirm, and every amount is checked against your data.</>} />
      {picker}
      {historySheet}
      {status && !status.ready ? <p style={{ ...muted, color: "var(--danger)" }}>{explain({ message: status.missing || "ai-key-missing" })}</p> : null}

      <div style={{ display: "flex", flexDirection: "column", gap: 10, minHeight: "40vh" }}>
        {!msgs.length ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <p style={muted}>Try one of these:</p>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {SUGGESTIONS.map((s) => (
                <button key={s} type="button" onClick={() => send(s)} disabled={busy || (status != null && !status.ready)}
                  style={{ border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text)", borderRadius: 18, padding: "8px 13px", fontSize: 14, minHeight: 38, cursor: "pointer", textAlign: "left" }}>{s}</button>
              ))}
            </div>
          </div>
        ) : null}
        {msgs.map((m, i) => (
          <div key={i} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ ...bubble(m.role === "user"), ...(m.error ? { borderColor: "var(--danger)", color: "var(--danger)" } : {}) }}>
              {m.role === "user" || m.error ? m.text : <Answer msg={m} />}
            </div>
            {m.proposals ? m.proposals.map(card) : null}
            {m.role === "assistant" && !m.error ? (
              <span style={{ ...muted, fontSize: 12, paddingLeft: 4 }}>
                {m.removed ? <span style={{ color: "var(--danger)" }}>{m.removed === 1 ? "1 number" : m.removed + " numbers"} removed: not from your data. </span> : null}
                {m.note ? m.note + " " : null}
                {m.model ? m.model + ". " : null}
                {m.cost != null ? (m.cost > 0 ? "Cost " + cents(m.cost) : "Free") : null}
              </span>
            ) : null}
          </div>
        ))}
        {busy ? <div style={{ ...bubble(false), color: "var(--text2)" }} aria-live="polite">Looking it up…</div> : null}
        {saveErr ? <span role="alert" style={{ fontSize: 12, color: "var(--danger)", paddingLeft: 4 }}>{saveErr}</span> : null}
        <div ref={endRef} />
      </div>

      <form onSubmit={(e) => { e.preventDefault(); send(draft); }}
        style={{ position: "sticky", bottom: "var(--bx-nav-h, 0px)", display: "flex", gap: 8, alignItems: "flex-end", padding: "10px 0 12px", background: "var(--bg)", borderTop: "1px solid var(--hairline)" }}>
        <textarea ref={inputRef} aria-label="Ask about your money" placeholder="Ask about your money…" rows={1} value={draft} maxLength={2000}
          enterKeyHint={enterSends() ? "send" : "enter"}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !(e.nativeEvent as any).isComposing && enterSends()) { e.preventDefault(); send(draft); } }}
          style={{ flex: 1, minWidth: 0, resize: "none", height: 44, minHeight: 44, maxHeight: 160, overflowY: "hidden", boxSizing: "border-box", border: "1px solid var(--border)", borderRadius: 22, padding: "11px 15px", font: "inherit", fontSize: 16, lineHeight: "20px", background: "var(--surface)", color: "var(--text)", outline: "none" }} />
        {/* Send: pressing it must not take focus from the box. Otherwise the keyboard starts
            closing on touch, the page jumps, and the tap can land beside the button. */}
        <button type="submit" aria-label="Send" disabled={busy || !draft.trim() || (status != null && !status.ready)}
          onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()}
          style={{ width: 44, height: 44, flex: "0 0 auto", marginBottom: 0, borderRadius: 22, border: 0, background: ACCENT, color: ON_ACCENT, opacity: busy || !draft.trim() ? 0.45 : 1, cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", touchAction: "manipulation", WebkitTapHighlightColor: "transparent" }}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
        </button>
      </form>
      {status && status.limit > 0 && status.engine !== "free" ? (
        <p style={{ ...muted, fontSize: 12, marginTop: -8, paddingBottom: 8 }}>
          This month: {cents(status.spent_this_month)} of the {status.limit < 1 ? Math.round(status.limit * 100) + "¢" : "$" + status.limit.toFixed(2)} AI limit.
        </p>
      ) : null}
    </div>
  );
}
