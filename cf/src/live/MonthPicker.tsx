import React, { useEffect, useRef, useState } from "react";
import { thisMonth } from "./format";
import { BottomSheet, haptic } from "./TransactionRow";
import { ACCENT, btn } from "./ui";

// A month dial: a flat wheel with the months written around its rim, like a clock face. Only
// the top of the wheel shows; the rest sits below, out of view. Drag the month right and the
// wheel turns, so the month before it swings up from the left side of the rim (drag left and
// the next one comes from the right). It follows the finger 1:1, flings with momentum,
// glides to rest on a month, and gives a short tick for each month it passes, like a detent.
// Positions are absolute month numbers (year * 12 + month - 1), so a new month from the page
// (a list swipe, "This month") just glides the strip there with no jump.
// The ‹ › arrows beside the dial step one month at a time.

const WIDTH = 150;         // the window onto the top of the wheel when the month shows its year
const SNUG = 116;          // ...and when it doesn't, so the ‹ › arrows sit close to the name
const MIN_WIDTH = 100;     // the dial narrows to this on small screens so the arrows still fit
const ARROW_W = 44;        // the ‹ › buttons on either side (44px tap targets)
const RADIUS = 110;        // px from the wheel's centre (below the window) to the month names
const TURN = 50;           // degrees between months on the rim; the next one sits just out of view
const GAP = RADIUS * TURN * Math.PI / 180; // px of finger travel per month: the rim moves with the finger
const SLOP = 6;            // px before a touch counts as a drag
const TICK_MS = 10;        // a crisp detent, not a buzz
const BUMP_MS = 18;        // the end of the list
const TICK_SPACING = 42;   // ms; a fast fling ticks at a steady rate instead of buzzing
const PROJECT = 170;       // ms of momentum a fling carries (how far it travels)

const toIndex = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
const toMonth = (i: number) => Math.floor(i / 12) + "-" + String((i % 12) + 1).padStart(2, "0");
const longName = (m: string) => new Date(m + "-15T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", month: "long" });
const fullName = (m: string) => longName(m) + (m.slice(0, 4) !== thisMonth().slice(0, 4) ? " " + m.slice(0, 4) : "");
const reducedMotion = () => { try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { return false; } };
// Pulling past either end gets heavier the further you go, like iOS.
const rubber = (over: number) => (1 - 1 / (over * 0.55 + 1)) * 0.9;

type Drag = { id: number; x0: number; y0: number; from: number; axis?: "x" | "y"; samples: { t: number; x: number }[]; bumped: boolean };

export default function MonthPicker({ month, oldest, onSelect, onOpen }: {
  month: string; oldest: string; onSelect: (month: string) => void; onOpen?: () => void;
}) {
  const current = toIndex(month);
  const max = toIndex(thisMonth());
  const min = Math.min(toIndex(oldest || month), current);
  const [pos, setPos] = useState(current);
  const [active, setActive] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const posRef = useRef(current);
  const drag = useRef<Drag | null>(null);
  const anim = useRef<{ frame: number; target: number } | null>(null);
  const moved = useRef(false);
  const lastTick = useRef({ index: current, at: 0 });
  const live = useRef({ min, max, current, onSelect });
  live.current = { min, max, current, onSelect };

  const clamp = (i: number) => Math.max(live.current.min, Math.min(live.current.max, i));

  function show(p: number) {
    posRef.current = p;
    setPos(p);
    const centre = clamp(Math.round(p));
    if (centre !== lastTick.current.index) {
      const now = performance.now();
      if (now - lastTick.current.at >= TICK_SPACING) { haptic(TICK_MS); lastTick.current.at = now; }
      lastTick.current.index = centre;
    }
  }

  function stop() {
    if (anim.current) cancelAnimationFrame(anim.current.frame);
    anim.current = null;
  }

  // Glide to a month, starting at velocity v (months per ms), along a critically damped curve:
  // no jolt when the finger lets go, no bounce, and it lands exactly on the month.
  function glide(target: number, v: number, notify: boolean) {
    stop();
    const start = posRef.current;
    const dist = target - start;
    const done = () => {
      anim.current = null;
      show(target);
      setActive(false);
      if (notify && target !== live.current.current) live.current.onSelect(toMonth(target));
    };
    if (Math.abs(dist) < 0.002 && Math.abs(v) < 0.0002) return done();
    if (reducedMotion()) return done();
    const w = Math.sign(v) === Math.sign(dist) && Math.abs(v) > 0.0004 ? Math.min(1 / 75, Math.max(1 / 240, Math.abs(v / dist))) : 1 / 105;
    const A = start - target, B = v + w * A;
    const t0 = performance.now();
    setActive(true);
    const frame = (now: number) => {
      const t = now - t0;
      const e = Math.exp(-w * t);
      const x = target + (A + B * t) * e;
      const vel = (B - w * (A + B * t)) * e;
      if (Math.abs(x - target) < 0.003 && Math.abs(vel) < 0.0003) return done();
      show(x);
      anim.current = { frame: requestAnimationFrame(frame), target };
    };
    anim.current = { frame: requestAnimationFrame(frame), target };
  }

  function step(dir: number) {
    const from = anim.current ? anim.current.target : Math.round(posRef.current);
    const target = clamp(from + dir);
    if (target === from) { haptic(BUMP_MS); return; }
    glide(target, 0, true);
  }

  // The page picked a month some other way: glide there, quietly.
  useEffect(() => {
    if (drag.current) return;
    const target = anim.current ? anim.current.target : Math.round(posRef.current);
    if (target !== current) { lastTick.current.index = current; glide(current, 0, false); }
  }, [current]);
  useEffect(() => () => stop(), []);

  function onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) return;
    moved.current = false;
    if (min === max) return;
    const d: Drag = { id: event.pointerId, x0: event.clientX, y0: event.clientY, from: posRef.current, samples: [{ t: performance.now(), x: event.clientX }], bumped: false };
    if (anim.current) { stop(); moved.current = true; d.axis = "x"; setActive(true); } // catch a moving strip
    drag.current = d;
    const move = (e: PointerEvent) => {
      if (e.pointerId !== d.id) return;
      const dx = e.clientX - d.x0, dy = e.clientY - d.y0;
      if (!d.axis) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return;
        d.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
        if (d.axis === "y") return end(e, true); // up and down scrolls the page
        moved.current = true;
        d.x0 = e.clientX; // start from here so the wheel doesn't jump by the slop
        d.samples = [{ t: performance.now(), x: e.clientX }];
        setActive(true);
      }
      const now = performance.now();
      const at = e.clientX;
      d.samples.push({ t: now, x: at });
      while (d.samples.length > 2 && now - d.samples[0].t > 90) d.samples.shift();
      let p = d.from - (at - d.x0) / GAP;
      const lo = live.current.min, hi = live.current.max;
      if (p < lo) p = lo - rubber(lo - p);
      else if (p > hi) p = hi + rubber(p - hi);
      const over = p < lo - 0.04 || p > hi + 0.04;
      if (over && !d.bumped) { haptic(BUMP_MS); d.bumped = true; }
      if (!over) d.bumped = false;
      show(p);
    };
    const end = (e: PointerEvent, cancelled: boolean) => {
      if (e.pointerId !== d.id) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      drag.current = null;
      if (d.axis !== "x") { if (cancelled && moved.current) glide(Math.round(clamp(posRef.current)), 0, true); return; }
      let v = 0;
      const s = d.samples, last = s[s.length - 1];
      if (!cancelled && s.length > 1 && performance.now() - last.t < 60) {
        const dt = last.t - s[0].t;
        if (dt > 0) v = -((last.x - s[0].x) / dt) / GAP;
      }
      const p = posRef.current;
      const lo = live.current.min, hi = live.current.max;
      let target = p < lo ? lo : p > hi ? hi : clamp(Math.round(p + v * PROJECT));
      target = Math.max(Math.round(p) - 24, Math.min(Math.round(p) + 24, target));
      if (p < lo || p > hi) v = 0;
      glide(target, v, true);
    };
    const up = (e: PointerEvent) => end(e, false);
    const cancel = (e: PointerEvent) => end(e, true);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  }

  const first = Math.max(min, Math.floor(pos) - 1), last = Math.min(max, Math.ceil(pos) + 1);
  const items: number[] = [];
  for (let i = first; i <= last; i++) items.push(i);
  const settled = Math.round(pos);
  const sideFade = "linear-gradient(90deg, transparent 0%, #000 10%, #000 90%, transparent 100%)";
  const winW = toMonth(settled).slice(0, 4) !== thisMonth().slice(0, 4) ? WIDTH : SNUG;

  // Plain round buttons, easy to see and to hit: a filled 44px circle with a bold arrow.
  const arrow = (dir: -1 | 1): React.CSSProperties => {
    const off = dir < 0 ? settled <= min : settled >= max;
    return { width: ARROW_W, height: ARROW_W, flex: "0 0 " + ARROW_W + "px", border: 0, padding: 0, borderRadius: "50%", background: "var(--surface)",
      color: "var(--text)", opacity: off ? 0.35 : 1, cursor: off ? "default" : "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", WebkitTapHighlightColor: "transparent" };
  };
  const chevron = (d: string) => <svg aria-hidden="true" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>;

  return (
    <div data-month-picker style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: "0 1 auto", minWidth: 0 }}>
    <button type="button" data-month-prev aria-label="Previous month" disabled={settled <= min} onClick={() => step(-1)} style={arrow(-1)}>{chevron("M14.5 6l-6 6 6 6")}</button>
    <div onPointerDown={onPointerDown}
      style={{ position: "relative", flex: "0 1 " + winW + "px", width: winW, minWidth: MIN_WIDTH, transition: "width .2s ease, flex-basis .2s ease", height: 44, touchAction: "pan-y pinch-zoom", userSelect: "none", WebkitUserSelect: "none" }}>
      <div aria-hidden="true" style={{ position: "absolute", inset: 0, overflow: "hidden", pointerEvents: "none", WebkitMaskImage: sideFade, maskImage: sideFade }}>
        {items.map(i => {
          const angle = (i - pos) * TURN; // 0 = top of the wheel; older months to the left
          if (Math.abs(angle) >= 90) return null;
          const m = toMonth(i);
          const showYear = m.slice(0, 4) !== thisMonth().slice(0, 4);
          const near = Math.cos(angle * Math.PI / 180);
          return (
            // Sit at the wheel's centre (below the window), turn, then step out to the rim:
            // the name rides the circle and leans with it.
            <span key={i} data-month-highlight={i === settled ? "" : undefined}
              style={{ position: "absolute", left: "50%", top: 22 + RADIUS, whiteSpace: "nowrap", font: "700 17px/44px var(--font)", letterSpacing: "-0.01em",
                color: "var(--text)", willChange: "transform, opacity", opacity: Math.max(0, (near - 0.66) / 0.34),
                transform: `translate(-50%, -50%) rotate(${angle.toFixed(2)}deg) translateY(${-RADIUS}px)` }}>
              {longName(m)}{showYear && <span style={{ marginLeft: 5, fontWeight: 500, fontSize: 14, color: "var(--text2)" }}>{m.slice(0, 4)}</span>}
            </span>
          );
        })}
      </div>
      <span aria-hidden="true" style={{ position: "absolute", left: "50%", bottom: 1, pointerEvents: "none", width: 18, height: 3, marginLeft: -9, borderRadius: 2, background: ACCENT,
          opacity: active ? 0.25 : 0.9, transform: active ? "scaleX(0.6)" : "scaleX(1)", transition: "opacity .2s ease, transform .25s cubic-bezier(.2,.8,.3,1)" }} />
      <button type="button" aria-label={"Dates: " + fullName(toMonth(settled)) + ". Change dates"}
        onClick={e => { if (!moved.current || e.detail === 0) (onOpen ?? (() => setMenuOpen(true)))(); }}
        onKeyDown={e => { if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); step(-1); } else if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); step(1); } }}
        style={{ position: "absolute", inset: 0, border: 0, padding: 0, background: "transparent", cursor: "pointer", borderRadius: 10, WebkitTapHighlightColor: "transparent" }} />
      {menuOpen && <BottomSheet title="Choose month" onClose={() => setMenuOpen(false)}>
        {Array.from({ length: max - min + 1 }, (_, i) => toMonth(max - i)).map(option => (
          <button key={option} type="button" aria-pressed={option === month} style={{ ...btn, display: "block", width: "100%", marginBottom: 6 }}
            onClick={() => { setMenuOpen(false); onSelect(option); }}>{fullName(option)}</button>
        ))}
      </BottomSheet>}
    </div>
    <button type="button" data-month-next aria-label="Next month" disabled={settled >= max} onClick={() => step(1)} style={arrow(1)}>{chevron("M9.5 6l6 6-6 6")}</button>
    </div>
  );
}
