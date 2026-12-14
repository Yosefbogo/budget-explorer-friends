// Formatting, dates, and display names shared by the live pages.
import nicknames from "./account_nicknames.json";
import { ACCOUNT_NICKNAMES } from "./config";

export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function usd(n: number): string {
  return Math.abs(Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

// D1 keeps Plaid's sign: positive is money out, negative is money in.
export function amountLabel(n: number | null | undefined): { text: string; color: string } {
  const v = Number(n) || 0;
  if (v > 0) return { text: "−" + usd(v), color: "var(--text)" };
  if (v < 0) return { text: "+" + usd(v), color: "var(--success)" };
  return { text: usd(0), color: "var(--text)" };
}

export function prettyDate(d?: string | null): string {
  if (!d || d.length < 10) return d || "";
  const m = Number(d.slice(5, 7));
  return (MONTHS[m - 1] || "") + " " + Number(d.slice(8, 10)) + ", " + d.slice(0, 4);
}

// 1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st, 22nd, 23rd ...
export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13;
  return n + (teen ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] || "th");
}

export function monthLabel(ym: string): string {
  const m = Number(ym.slice(5, 7));
  return (MONTHS[m - 1] || ym) + " " + ym.slice(0, 4);
}

// The Worker works in Eastern time, so the pages do too (not the phone's time zone).
export function todayISO(): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch (e) {
    return new Date().toISOString().slice(0, 10);
  }
}

export function thisMonth(): string {
  return todayISO().slice(0, 7);
}

export function addDays(iso: string, n: number): string {
  const t = Date.parse(iso + "T00:00:00Z");
  return new Date(t + n * 86400000).toISOString().slice(0, 10);
}

export function shiftMonth(ym: string, delta: number): string {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(5, 7));
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0");
}

export function lastDayOfMonth(ym: string): string {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(5, 7));
  return ym + "-" + String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0");
}

export function maskLabel(mask?: string): string {
  return mask ? "••" + mask : "";
}

// Shown on an account the bank is no longer sending. It still counts in totals.
export const MISSING_ACCOUNT_BADGE = "not updating, Reconnect and select it";

// Account nicknames are owned by the live app (cf/src/live/account_nicknames.json),
// so retiring the old sheet pipeline's rules.json does not remove them. A D1
// accounts.nickname column, if budget-bot ever adds one, wins over this file.
// Display-only: does not change Plaid account names, account IDs, or D1 records.
// Settings (More -> Settings) can replace the built-in list.
const BUILT_IN_NICKNAMES: Record<string, string> = nicknames;
export function accountDisplayName(name?: string | null, mask?: string | null, nickname?: string | null): string {
  if (nickname) return nickname;
  const NICKNAMES = ACCOUNT_NICKNAMES || BUILT_IN_NICKNAMES;
  const key = (mask || "").trim().toUpperCase();
  const fromFile = key && NICKNAMES[key];
  if (fromFile) return fromFile;
  if (name && name.toLowerCase().includes("venmo") && NICKNAMES["Personal Profile"]) return NICKNAMES["Personal Profile"];
  return name || (mask ? "Account " + maskLabel(mask) : "Account");
}

const CATEGORY_ICONS: Record<string, [string, number]> = {
  "groceries": ["🛒", 163], "dining out": ["🍽️", 24], "rent": ["🏠", 210],
  "utilities (electric & gas)": ["⚡", 46], "subscriptions": ["🔁", 263],
  "annual card fees": ["💳", 224], "student loan (aidvantage)": ["🎓", 230],
  "tzedakah": ["🤝", 337], "gifts": ["🎁", 328], "furniture & home": ["🛋️", 199],
  "personal care": ["🧴", 291], "clothing": ["👕", 270], "health": ["🩺", 151],
  "books": ["📚", 34], "charging & gas": ["⛽", 37], "transportation": ["🚙", 198],
  "paris trip": ["🗼", 19], "colombia trip": ["🏔️", 145],
  "everything else": ["🧩", 215], "reimbursable": ["↩", 182],
  "card payment": ["💳", 222], "transfer": ["⇄", 202],
  "savings (x money)": ["🏦", 152], "to savings – outside budget": ["🏦", 152],
  "income – paycheck": ["💰", 146], "income": ["💰", 146],
  "entertainment": ["🎟️", 315], "uncategorized": ["❔", 220],
};

export function categoryVisual(category: string): { symbol: string; hue: number } {
  const c = (category || "").toLowerCase().trim().replace(/\s-\s/g, " – ");
  const hit = CATEGORY_ICONS[c];
  if (hit) return { symbol: hit[0], hue: hit[1] };
  if (/trip|travel|flight|hotel/.test(c)) return { symbol: "🧳", hue: 25 };
  if (/food|market|groc/.test(c)) return { symbol: "🛒", hue: 163 };
  if (/coffee|restaurant|dining/.test(c)) return { symbol: "🍽️", hue: 24 };
  if (/transfer|payment/.test(c)) return { symbol: "⇄", hue: 202 };
  if (/saving|invest/.test(c)) return { symbol: "🏦", hue: 152 };
  if (/income|paycheck|salary/.test(c)) return { symbol: "💰", hue: 146 };
  if (/gas|transport|parking|train/.test(c)) return { symbol: "🚙", hue: 198 };
  if (/home|rent|house/.test(c)) return { symbol: "🏠", hue: 210 };
  if (/gift|donat|charity/.test(c)) return { symbol: "🎁", hue: 328 };
  return { symbol: "🧾", hue: 220 };
}

// Tile colors follow the theme: --tile-bg-l and --tile-fg-l are set in index.html.
export function tileStyle(hue: number): { background: string; color: string } {
  return {
    background: "hsl(" + hue + " 65% var(--tile-bg-l, 94%))",
    color: "hsl(" + hue + " 55% var(--tile-fg-l, 30%))",
  };
}
