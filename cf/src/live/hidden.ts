// "Hide for now": charges the owner doesn't want to look at right now. Kept on this phone
// only (localStorage), never written to the books. Pages leave them out of their lists and
// totals until "Show all". Transactions passes the ids to the server (?hide=, see
// getTransactions in books_api.js); Snapshot, Stats and Income drop them from the shared
// activity (activity.ts), so every total still comes from the server's money rules.
import { useEffect, useState } from "react";

export type HiddenCharge = { id: string; merchant: string; amount: number; date: string };

const KEY = "bx-hide-for-now";
export const HIDE_MAX = 300; // the server's HIDE_FOR_NOW_MAX

let cache: HiddenCharge[] | null = null;
const listeners = new Set<(list: HiddenCharge[]) => void>();

function read(): HiddenCharge[] {
  if (cache) return cache;
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "[]");
    cache = Array.isArray(v) ? v.filter((x) => x && typeof x.id === "string" && x.id).slice(0, HIDE_MAX) : [];
  } catch (e) { cache = []; }
  return cache!;
}

function write(list: HiddenCharge[]) {
  cache = list.slice(0, HIDE_MAX);
  try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch (e) {}
  for (const fn of listeners) fn(cache);
}

export function hiddenCharges(): HiddenCharge[] { return read(); }
export function hiddenIds(): string[] { return read().map((x) => x.id); }
export function isHidden(id: string): boolean { return read().some((x) => x.id === id); }

// Returns how many were newly hidden (0 when the list is full).
export function hideCharges(items: HiddenCharge[]): number {
  const now = read();
  const have = new Set(now.map((x) => x.id));
  const add = items.filter((x) => x.id && !have.has(x.id)).slice(0, Math.max(0, HIDE_MAX - now.length));
  if (add.length) write([...add, ...now]);
  return add.length;
}
export function unhideCharges(ids: string[]) {
  const drop = new Set(ids);
  write(read().filter((x) => !drop.has(x.id)));
}
export function showAllHidden() { write([]); }

export function useHidden(): HiddenCharge[] {
  const [list, setList] = useState<HiddenCharge[]>(read);
  useEffect(() => {
    const fn = (l: HiddenCharge[]) => setList(l);
    listeners.add(fn);
    // Another tab on this phone changed the list.
    const onStorage = (e: StorageEvent) => { if (e.key === KEY) { cache = null; setList(read()); } };
    window.addEventListener("storage", onStorage);
    return () => { listeners.delete(fn); window.removeEventListener("storage", onStorage); };
  }, []);
  return list;
}
