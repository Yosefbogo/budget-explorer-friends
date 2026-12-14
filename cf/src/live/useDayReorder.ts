import { useEffect, useRef, useState } from "react";

export type DayMove = { id: string; anchor: string; date: string; side: "before" | "after" };
type Drag = { id: string; anchor: string; side: DayMove["side"] };

// Wait for a stationary hold before claiming touch movement. Ordinary taps,
// horizontal swipes and vertical scrolling still belong to the row and browser.
export function useDayReorder(enabled: boolean, save: (move: DayMove) => void) {
  const list = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;

  useEffect(() => {
    const element = list.current;
    if (!element || !enabled) return;
    let hold: number | undefined;
    let frame = 0;
    let suppressClick = false;
    let gesture: { row: HTMLElement; id: string; date: string; x: number; y: number; scroll: number; input: "mouse" | "touch"; active: boolean; move?: DayMove } | undefined;

    const reset = () => {
      window.clearTimeout(hold);
      cancelAnimationFrame(frame);
      if (gesture?.active) {
        gesture.row.style.removeProperty("--drag-y");
        setDrag(null);
      }
      gesture = undefined;
    };
    const start = (target: EventTarget | null, x: number, y: number, input: "mouse" | "touch") => {
      reset();
      suppressClick = false;
      if (!(target instanceof Element)) return;
      const row = target.closest("[data-reorder-handle]")?.closest<HTMLElement>("[data-reorder-id]");
      if (!row?.dataset.reorderDate || !row.dataset.reorderId) return;
      const current = { row, id: row.dataset.reorderId, date: row.dataset.reorderDate, x, y, scroll: window.scrollY, input, active: false };
      gesture = current;
      hold = window.setTimeout(() => {
        current.active = true;
        setDrag({ id: current.id, anchor: "", side: "before" });
      }, 350);
    };
    const move = (event: TouchEvent | MouseEvent, x: number, y: number) => {
      if (!gesture || gesture.input !== (event instanceof TouchEvent ? "touch" : "mouse")) return;
      if (!gesture.active) {
        if (Math.hypot(x - gesture.x, y - gesture.y) > 9) reset();
        return;
      }
      if (!event.cancelable) { reset(); return; }
      event.preventDefault();
      event.stopPropagation();
      cancelAnimationFrame(frame);
      preview(x, y);
    };
    const preview = (x: number, y: number) => {
      const current = gesture;
      if (!current) return;
      const source = current.row.getBoundingClientRect();
      const rows = Array.from(element.querySelectorAll<HTMLElement>("[data-reorder-id]"))
        .filter((row) => row.dataset.reorderDate === current.date);
      const first = rows[0]?.getBoundingClientRect();
      const last = rows[rows.length - 1]?.getBoundingClientRect();
      current.move = undefined;
      if (!first || !last) { reset(); return; }
      const inside = y >= first.top && y <= last.bottom && x >= source.left && x <= source.right;
      if (inside) {
        const target = rows.find((row, index) => y < (row.getBoundingClientRect().bottom + (rows[index + 1]?.getBoundingClientRect().top ?? last.bottom)) / 2);
        if (target && target !== current.row && target.dataset.reorderId) {
          const rect = target.getBoundingClientRect();
          current.move = { id: current.id, anchor: target.dataset.reorderId, date: current.date, side: y < (rect.top + rect.bottom) / 2 ? "before" : "after" };
        }
      }
      const offset = Math.max(first.top - source.top, Math.min(last.bottom - source.bottom, y - current.y + window.scrollY - current.scroll));
      current.row.style.setProperty("--drag-y", offset + "px");
      const anchor = current.move?.anchor || "";
      const side = current.move?.side || "before";
      setDrag((old) => old?.id === current.id && old.anchor === anchor && old.side === side ? old : { id: current.id, anchor, side });
      // Keep long days reachable without dropping the row to scroll.
      const upper = 140;
      const lower = window.innerHeight - 100;
      const step = !inside ? 0 : y < upper && first.top < upper ? -8 : y > lower && last.bottom > lower ? 8 : 0;
      if (step) {
        frame = requestAnimationFrame(() => {
          const before = window.scrollY;
          window.scrollBy({ top: step, behavior: "instant" });
          if (window.scrollY !== before) preview(x, y);
        });
      }
    };
    const end = (event: TouchEvent | MouseEvent, commit: boolean) => {
      if (!gesture || gesture.input !== (event instanceof TouchEvent ? "touch" : "mouse")) return;
      const drop = gesture?.move;
      if (gesture?.active) {
        if (event.cancelable) event.preventDefault();
        suppressClick = true;
      }
      reset();
      if (commit && drop) saveRef.current(drop);
    };
    const click = (event: MouseEvent) => {
      if (suppressClick && event.detail !== 0) {
        event.preventDefault();
        event.stopPropagation();
        suppressClick = false;
      }
    };
    const context = (event: MouseEvent) => { if (gesture) event.preventDefault(); };
    const touchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) { reset(); return; }
      const { clientX, clientY } = event.touches[0];
      start(event.target, clientX, clientY, "touch");
    };
    const touchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1) { reset(); return; }
      const { clientX, clientY } = event.touches[0];
      move(event, clientX, clientY);
    };
    const touchEnd = (event: TouchEvent) => end(event, event.type === "touchend");
    const mouseStart = (event: MouseEvent) => {
      if (event.button === 0) start(event.target, event.clientX, event.clientY, "mouse");
    };
    const mouseMove = (event: MouseEvent) => {
      if (gesture?.input !== "mouse") return;
      if (!(event.buttons & 1)) { reset(); return; }
      move(event, event.clientX, event.clientY);
    };
    const mouseEnd = (event: MouseEvent) => { if (event.button === 0) end(event, true); };
    element.addEventListener("touchstart", touchStart, { passive: true });
    element.addEventListener("touchmove", touchMove, { capture: true, passive: false });
    element.addEventListener("touchend", touchEnd, { passive: false });
    element.addEventListener("touchcancel", touchEnd);
    element.addEventListener("mousedown", mouseStart);
    window.addEventListener("mousemove", mouseMove);
    window.addEventListener("mouseup", mouseEnd);
    window.addEventListener("blur", reset);
    element.addEventListener("click", click, true);
    element.addEventListener("contextmenu", context, true);
    return () => {
      reset();
      element.removeEventListener("touchstart", touchStart);
      element.removeEventListener("touchmove", touchMove, true);
      element.removeEventListener("touchend", touchEnd);
      element.removeEventListener("touchcancel", touchEnd);
      element.removeEventListener("mousedown", mouseStart);
      window.removeEventListener("mousemove", mouseMove);
      window.removeEventListener("mouseup", mouseEnd);
      window.removeEventListener("blur", reset);
      element.removeEventListener("click", click, true);
      element.removeEventListener("contextmenu", context, true);
    };
  }, [enabled]);

  return { list, drag };
}
