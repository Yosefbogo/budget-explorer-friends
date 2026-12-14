// AI test (More → AI test): how well would an AI file your charges?
// A free model (on Cloudflare) and, when an Anthropic key is set up, two Claude
// models each file up to 200 charges you already filed, without seeing your answer.
// The page shows how often each matched you and what it cost.
// Read-only: nothing is saved. Server side: cf/src/ai_test.js.
import { useEffect, useRef, useState } from "react";
import { api, explain } from "./api";
import { amountLabel, prettyDate, usd } from "./format";
import { Banner, PageHeader, Section, card, muted, pageStyle, rowMeta, rowTitle, statLabel } from "./ui";

const equivalent = (pick: string | null, answer: string) =>
  pick === answer || (pick === "Transfer" && answer === "Card Payment") ||
  (pick === "Card Payment" && answer === "Transfer");

type Item = { id: string; date: string; merchant: string; amount: number | null; actual: string; source: "you" | "rule"; predicted: string | null };
type ModelKey = "last" | "free" | "haiku" | "opus";
type Run = { label: string; items: Item[]; cost: number; inTok: number; outTok: number; notes: string[]; error: string };

const ALL_MODELS: ModelKey[] = ["last", "free", "haiku", "opus"];
const LABELS: Record<ModelKey, string> = { last: "Same as last time (no AI)", free: "Free model (Cloudflare)", haiku: "Claude Haiku 5.5", opus: "Claude Opus 5.5" };
const SHORT: Record<ModelKey, string> = { last: "Same as last time", free: "Free AI", haiku: "Haiku", opus: "Opus" };
const MONTHLY_CHARGES = 300;

// Text for the model picker.
const MODEL_INFO: Record<ModelKey, { title: string; desc: string; cost: string }> = {
  last: { title: "Same as last time", desc: "No AI. Repeats how you filed that merchant before.", cost: "Free" },
  free: { title: "Free AI", desc: "Open model run by Cloudflare. Slower.", cost: "Free" },
  haiku: { title: "Claude Haiku 5.5", desc: "Fast, low-cost AI by Anthropic.", cost: "≈ 2–5¢" },
  opus: { title: "Claude Opus 5.5", desc: "Most capable, slower and pricier.", cost: "≈ 50–70¢" },
};

function costHint(models: ModelKey[]): string {
  const paid = models.filter((m) => m === "haiku" || m === "opus");
  if (!paid.length) return "free";
  if (paid.length === 2) return "about 55–75¢ total";
  return paid[0] === "haiku" ? "about 2–5¢ total" : "about 50–70¢ total";
}

const emptyRun = (m: ModelKey): Run => ({ label: LABELS[m], items: [], cost: 0, inTok: 0, outTok: 0, notes: [], error: "" });

function pct(n: number, d: number): string {
  return d ? Math.round((n / d) * 100) + "%" : "–";
}

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

// done/steps count finished steps across every model being tested. `current`
// describes the step in progress; `retry` is set while a dropped step is retried.
type Progress = { done: number; steps: number; current: string; retry: string; startedAt: number; lastStepAt: number };

// Live progress: a spinner, "step X of Y", a filling bar, and timers, so it is
// obvious the test is still working during slow steps.
function ProgressCard(props: { p: Progress; now: number; awake: boolean }) {
  const { p, now } = props;
  const stepMs = now - p.lastStepAt;
  // The bar fills by finished steps, plus a slow creep inside the current step
  // (never past 90% of one step), so it moves even while waiting.
  const creep = Math.min(0.9, stepMs / 60000);
  const frac = Math.min(1, (p.done + creep) / Math.max(1, p.steps));
  return (
    <div role="status" aria-live="polite" style={{ ...card, display: "flex", flexDirection: "column", gap: 10, borderColor: "var(--accent)" }}>
      <style>{"@keyframes bxspin{to{transform:rotate(360deg)}}@keyframes bxstripe{to{background-position:28px 0}}@media (prefers-reduced-motion:reduce){.bx-spin,.bx-stripe{animation:none!important}}"}</style>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <span className="bx-spin" aria-hidden="true" style={{ width: 26, height: 26, flex: "0 0 26px", borderRadius: "50%", border: "3px solid var(--hairline)", borderTopColor: "var(--accent)", animation: "bxspin .9s linear infinite" }} />
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 16, fontWeight: 700 }}>Step {Math.min(p.done + 1, p.steps)} of {p.steps}</div>
          <div style={rowMeta}>{p.current}</div>
        </div>
      </div>
      <div aria-hidden="true" style={{ height: 12, borderRadius: 6, background: "var(--surface)", overflow: "hidden" }}>
        <div className="bx-stripe" style={{
          width: Math.max(4, frac * 100) + "%", height: "100%", borderRadius: 6, transition: "width .8s ease",
          backgroundColor: "var(--accent)",
          backgroundImage: "linear-gradient(45deg, rgba(255,255,255,.28) 25%, transparent 25%, transparent 50%, rgba(255,255,255,.28) 50%, rgba(255,255,255,.28) 75%, transparent 75%)",
          backgroundSize: "28px 28px", animation: "bxstripe 1s linear infinite",
        }} />
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 13, color: "var(--text2)", fontVariantNumeric: "tabular-nums" }}>
        <span>{p.done} of {p.steps} steps done</span>
        <span>This step {clock(stepMs)} · total {clock(now - p.startedAt)}</span>
      </div>
      {p.retry ? <div style={{ fontSize: 13, color: "var(--danger)" }}>{p.retry}</div> : null}
      {stepMs > 90000 ? <div style={{ fontSize: 13, color: "var(--text2)" }}>Still working. A slow step gives up on its own after about a minute and a half and tries again.</div> : null}
      <div style={{ fontSize: 13, color: "var(--text2)" }}>Keep this page open{props.awake ? ". Your screen will stay on until it finishes." : " and your screen on until it finishes."}</div>
    </div>
  );
}

export default function AiTestPage() {
  const [avail, setAvail] = useState<{ anthropic: boolean; free: boolean } | null>(null);
  const [testFrom, setTestFrom] = useState<string | null>(null);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [testSize, setTestSize] = useState<{ total: number; batch: Record<string, number> } | null>(null);
  useEffect(() => {
    api("/api/books/ai-test").then((d) => {
      setAvail(d.available);
      setTestFrom(d.from || null);
      if (typeof d.total === "number" && d.total > 0) setTestSize({ total: d.total, batch: Object.fromEntries(Object.entries(d.models || {}).map(([k, m]: [string, any]) => [k, m.batch || 25])) });
      setLabels(Object.fromEntries(Object.entries(d.models || {}).map(([k, m]: [string, any]) => [k, m.label])));
    }).catch(() => setAvail({ anthropic: false, free: false }));
  }, []);
  // Models that are set up, and the ones the owner picked to run. Haiku alone is the
  // default when a key is set (cheap and the likely choice); otherwise the free model.
  const AVAILABLE: ModelKey[] = ALL_MODELS.filter((m) => avail && (m === "last" ? true : m === "free" ? avail.free : avail.anthropic));
  const [picked, setPicked] = useState<ModelKey[] | null>(null);
  useEffect(() => {
    if (!avail || picked) return;
    // "Same as last time" always runs alongside: it is free and is the bar an AI must beat.
    setPicked(avail.anthropic ? ["last", "haiku"] : avail.free ? ["last", "free"] : ["last"]);
  }, [avail]);
  const MODELS: ModelKey[] = AVAILABLE.filter((m) => (picked || []).includes(m));
  const togglePick = (m: ModelKey) => setPicked((xs) => ((xs || []).includes(m) ? (xs || []).filter((x) => x !== m) : [...(xs || []), m]));
  const [runs, setRuns] = useState<Partial<Record<ModelKey, Run>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [counts, setCounts] = useState<{ you: number; rule: number } | null>(null);
  const [prog, setProg] = useState<Progress | null>(null);
  const [now, setNow] = useState(Date.now());
  const [awake, setAwake] = useState(false);
  const wakeLock = useRef<any>(null);

  // Tick once a second while running, for the timers and the bar.
  useEffect(() => {
    if (!busy) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [busy]);

  // Keep the phone screen on during the test (Screen Wake Lock, supported by Chrome
  // on Android). The browser drops the lock when the tab is hidden, so ask again when
  // it comes back. Also warn before leaving the page mid-test.
  useEffect(() => {
    if (!busy) return;
    const nav = navigator as any;
    const lock = () => {
      if (!nav.wakeLock || document.visibilityState !== "visible") return;
      nav.wakeLock.request("screen").then((l: any) => { wakeLock.current = l; setAwake(true); l.addEventListener?.("release", () => setAwake(false)); }).catch(() => setAwake(false));
    };
    const onVisible = () => { if (document.visibilityState === "visible") lock(); };
    const onLeave = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    lock();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("beforeunload", onLeave);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("beforeunload", onLeave);
      try { wakeLock.current?.release?.(); } catch (e) {}
      wakeLock.current = null;
      setAwake(false);
    };
  }, [busy]);

  const start = async () => {
    setBusy(true); setErr(""); setCounts(null);
    const acc: Partial<Record<ModelKey, Run>> = {};
    for (const m of MODELS) acc[m] = { ...emptyRun(m), label: labels[m] || LABELS[m] };
    setRuns({ ...acc });
    const startedAt = Date.now();
    setNow(startedAt);
    // Each model runs its own steps; the page already knows the test size (from GET),
    // so the step count is right from the start, and each answer confirms it.
    const total = testSize ? testSize.total : 200;
    const sizeOf = (m: ModelKey) => (testSize && testSize.batch[m]) || (m === "last" ? total : m === "free" ? 10 : 25);
    const stepsOf: Record<string, number> = Object.fromEntries(MODELS.map((m) => [m, Math.max(1, Math.ceil(total / sizeOf(m)))]));
    let done = 0;
    const show = (current: string, retry = "", newStep = false) => setProg((p) => ({
      done,
      steps: MODELS.reduce((n, m) => n + stepsOf[m], 0),
      current: current.charAt(0).toUpperCase() + current.slice(1),
      retry,
      startedAt,
      lastStepAt: newStep || !p ? Date.now() : p.lastStepAt,
    }));
    const runModel = async (m: ModelKey) => {
      const run = acc[m]!;
      const name = MODELS.length > 1 ? SHORT[m] + ": " : "";
      for (let b = 0; b < stepsOf[m]; b++) {
        const first = b * sizeOf(m) + 1, last = Math.min((b + 1) * sizeOf(m), total);
        show(name + "filing charges " + first + "–" + last + " of " + total);
        let r: any = null;
        // A dropped connection retries the same step twice before giving up on it.
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            r = await api("/api/books/ai-test", { model: m, batch: b });
            break;
          } catch (e: any) {
            const code = e && e.data && e.data.error;
            const retryable = code === "network" || code === "request-failed" || code === "server-error";
            if (!retryable || attempt === 3) { r = { failed: explain(e), code }; break; }
            show(name + "filing charges " + first + "–" + last + " of " + total, "The connection dropped. Trying this step again (" + (attempt + 1) + " of 3)…");
            await new Promise((res) => setTimeout(res, 3000));
          }
        }
        done += 1;
        if (r.failed) {
          // Setup problems (no key, allowance used up) stop this model; a failed step is skipped.
          if (["ai-key-missing", "ai-key-invalid", "ai-free-unbound", "ai-free-limit", "ai-test-empty", "signed-out", "unauthorized"].includes(r.code)) {
            run.error = r.failed;
            done += stepsOf[m] - b - 1;
            setRuns((x) => ({ ...x, [m]: { ...run } }));
            show(name + "stopped");
            return;
          }
          run.notes.push("Charges " + first + "–" + last + " skipped: " + r.failed);
        } else {
          if (r.model_label) run.label = r.model_label;
          if (r.batches && r.batches !== stepsOf[m]) stepsOf[m] = r.batches;
          setCounts(r.counts);
          run.items.push(...r.items);
          run.cost += r.cost || 0;
          run.inTok += r.usage?.input_tokens || 0;
          run.outTok += r.usage?.output_tokens || 0;
          if (r.note) run.notes.push("Charges " + first + "–" + last + ": " + r.note);
        }
        setRuns((x) => ({ ...x, [m]: { ...run } }));
        show(name + "filing charges " + Math.min(last + 1, total) + "–" + Math.min(last + sizeOf(m), total) + " of " + total, "", true);
      }
    };
    try {
      show("Starting…", "", true);
      await Promise.all(MODELS.map(runModel));
      if (MODELS.every((m) => acc[m]!.error)) setErr([...new Set(MODELS.map((m) => acc[m]!.error))].join(" / "));
    } catch (e) {
      setErr(explain(e));
    } finally {
      setProg(null);
      setBusy(false);
    }
  };

  const score = (r: Run, source?: "you" | "rule") => {
    const xs = r.items.filter((i) => !source || i.source === source);
    return { right: xs.filter((i) => equivalent(i.predicted, i.actual)).length, total: xs.length };
  };

  const done = runs && !busy;
  const shown = runs ? ALL_MODELS.filter((m) => runs[m]) : [];
  const ran = shown.filter((m) => runs![m]!.items.length);
  const byId = new Map<string, { item: Item; picks: Partial<Record<ModelKey, string | null>> }>();
  if (runs) for (const m of ran) for (const i of runs[m]!.items) {
    const row = byId.get(i.id) || { item: i, picks: {} };
    row.picks[m] = i.predicted;
    byId.set(i.id, row);
  }
  const misses = [...byId.values()].filter((r) => ran.some((m) => !equivalent(r.picks[m] ?? null, r.item.actual)));

  return (
    <div data-screen="ai-test" style={pageStyle}>
      <PageHeader title="AI test" sub="How well would an AI file your charges?" />
      <p style={{ ...muted, fontSize: 14, lineHeight: "20px" }}>
        Each option files up to 200 charges you already filed{testFrom ? " since " + prettyDate(testFrom) : ""}, without seeing your answer, then shows how often it matched you. It knows only what it would in real use: the charge, how you filed that merchant before, your conventions and trip dates. Nothing in your books changes.
      </p>
      {avail && !avail.anthropic ? <p style={muted}>Claude models appear here once an Anthropic key is added in Cloudflare.</p> : null}
      {avail && !avail.free ? <p style={muted}>The free AI is connected on the next deploy.</p> : null}
      {AVAILABLE.length > 1 ? (
        <div role="group" aria-label="Models to test" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={statLabel}>Models to test</div>
          <div style={{ display: "flex", flexDirection: "column", border: "1px solid var(--hairline)", borderRadius: 14, overflow: "hidden" }}>
            {AVAILABLE.map((m, i) => {
              const on = MODELS.includes(m);
              const info = MODEL_INFO[m];
              return (
                <button key={m} type="button" role="checkbox" aria-checked={on} disabled={busy} onClick={() => togglePick(m)} className="bx-option"
                  style={{ display: "flex", alignItems: "center", gap: 12, width: "100%", minHeight: 60, padding: "10px 14px", border: 0, borderTop: i ? "1px solid var(--hairline)" : 0, background: on ? "var(--accent-subtle)" : "var(--bg)", color: "var(--text)", textAlign: "left", font: "inherit", cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1 }}>
                  <span aria-hidden="true" style={{ width: 22, height: 22, flex: "0 0 22px", borderRadius: 6, border: "2px solid " + (on ? "var(--accent)" : "var(--border)"), background: on ? "var(--accent)" : "transparent", color: "var(--on-accent)", display: "grid", placeItems: "center", transition: "background-color .15s, border-color .15s" }}>
                    {on ? <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg> : null}
                  </span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: "block", fontSize: 15, fontWeight: 650 }}>{info.title}</span>
                    <span style={{ display: "block", fontSize: 13, color: "var(--text2)", marginTop: 1 }}>{info.desc}</span>
                  </span>
                  <span style={{ flex: "0 0 auto", fontSize: 12, fontWeight: 650, padding: "4px 9px", borderRadius: 999, background: info.cost === "Free" ? "var(--surface)" : "transparent", border: info.cost === "Free" ? "1px solid transparent" : "1px solid var(--hairline)", color: info.cost === "Free" ? "var(--success)" : "var(--text2)", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>{info.cost}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <button type="button" disabled={busy || !MODELS.length} onClick={start} className="bx-press"
          style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10, width: "100%", minHeight: 54, padding: "0 20px", borderRadius: 14, border: 0, font: "650 16px var(--font)", letterSpacing: "-0.01em", cursor: busy || !MODELS.length ? "default" : "pointer",
            background: !MODELS.length ? "var(--surface)" : "var(--accent)", color: !MODELS.length ? "var(--text2)" : "var(--on-accent)",
            boxShadow: !MODELS.length || busy ? "none" : "0 1px 2px rgba(0,0,0,.12), 0 4px 14px color-mix(in srgb, var(--accent) 30%, transparent)", opacity: busy ? 0.85 : 1 }}>
          {busy ? (
            <span aria-hidden="true" style={{ width: 18, height: 18, borderRadius: "50%", border: "2.5px solid color-mix(in srgb, var(--on-accent) 35%, transparent)", borderTopColor: "var(--on-accent)", animation: "bxspin .9s linear infinite" }} />
          ) : MODELS.length ? (
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z" /></svg>
          ) : null}
          <span>{busy ? "Testing…" : !MODELS.length ? "Pick at least one model" : runs ? "Run the test again" : "Run the test"}</span>
        </button>
        {MODELS.length && !busy ? (
          <div style={{ fontSize: 13, color: "var(--text2)", textAlign: "center" }}>
            {MODELS.map((m) => MODEL_INFO[m].title).join(" + ")} · {costHint(MODELS)}
          </div>
        ) : null}
      </div>
      <style>{"@keyframes bxspin{to{transform:rotate(360deg)}}"}</style>
      {busy && prog ? <ProgressCard p={prog} now={now} awake={awake} /> : null}
      <Banner text={err} />
      {counts && counts.you < 200 ? (
        <p style={muted}>You filed {counts.you} charges yourself; the rest of the test uses charges your rules filed, which are usually easier.</p>
      ) : null}

      {runs ? (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
          {shown.map((m) => {
            const r = runs[m]!;
            const all = score(r), you = score(r, "you"), rule = score(r, "rule");
            const perCharge = r.items.length ? r.cost / r.items.length : 0;
            return (
              <div key={m} style={{ ...card, display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={statLabel}>{r.label}</div>
                <div style={{ fontSize: 30, fontWeight: 750, fontVariantNumeric: "tabular-nums" }}>{pct(all.right, all.total)}</div>
                <div style={rowMeta}>matched you on {all.right} of {all.total}</div>
                {you.total && rule.total ? <div style={rowMeta}>yours {pct(you.right, you.total)} · rule-filed {pct(rule.right, rule.total)}</div> : null}
                {m === "last" ? (
                  <div style={{ ...rowMeta, marginTop: 6 }}>No AI: repeats how you filed that merchant before. Free; charges from new merchants count as misses.</div>
                ) : m === "free" ? (
                  <div style={{ ...rowMeta, marginTop: 6 }}>Free within Cloudflare's daily allowance · {(r.inTok + r.outTok).toLocaleString()} tokens used</div>
                ) : (
                  <>
                    <div style={{ ...rowMeta, marginTop: 6 }}>This test: {usd(r.cost)}{r.cost > 0 && r.cost < 0.01 ? " (under 1¢)" : ""}</div>
                    {perCharge ? <div style={rowMeta}>About {usd(perCharge * MONTHLY_CHARGES)} a month for {MONTHLY_CHARGES} charges</div> : null}
                  </>
                )}
                {r.error ? <Banner text={r.error} /> : null}
                {r.notes.map((n, i) => <div key={i} style={{ ...rowMeta, color: "var(--danger)" }}>{n}</div>)}
              </div>
            );
          })}
        </div>
      ) : null}

      {done && misses.length ? (
        <Section title={"Where " + (ran.length === 1 ? "it" : "they") + " differed from you (" + misses.length + ")"} hint="Your category, then each model's pick. Some of these may be cases where the AI is arguably right.">
          <div>
            {misses.map(({ item, picks }) => {
              const amt = amountLabel(item.amount);
              return (
                <div key={item.id} style={{ padding: "10px 2px", borderBottom: "1px solid var(--hairline)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>
                    <span style={rowTitle}>{item.merchant || "Unknown"}</span>
                    <span style={{ fontVariantNumeric: "tabular-nums", color: amt.color, whiteSpace: "nowrap" }}>{amt.text}</span>
                  </div>
                  <div style={rowMeta}>{prettyDate(item.date)} · you: <strong>{item.actual}</strong>{item.source === "rule" ? " (by a rule)" : ""}</div>
                  <div style={rowMeta}>
                    {ran.map((m, i) => (
                      <span key={m}>{i ? " · " : ""}{SHORT[m]}: <span style={{ color: equivalent(picks[m] ?? null, item.actual) ? "var(--success)" : "var(--danger)" }}>{picks[m] || "no answer"}</span></span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </Section>
      ) : null}
      {done && ran.length && !misses.length ? <p style={muted}>{ran.length === 1 ? "It" : "Every model"} matched you on every charge.</p> : null}
    </div>
  );
}
