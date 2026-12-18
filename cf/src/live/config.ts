import { setTrips } from "./monthly";
// Settings for the /live pages. They come from More -> Settings (GET /api/books/settings) and
// default to the values that used to be written here, so nothing changes until the household
// edits them. Exported with `let` so every page reads the current value (ES live bindings).
// The last settings seen are kept in localStorage so the first paint already uses them.

export type SiteSettings = {
  start_date: string;
  start_name: string;
  income_sources: string[];
  account_nicknames: Record<string, string>;
  trips: { category: string; from: string; to: string; currency?: string }[];
  conventions: string[];
  ai_monthly_limit_usd: number | null;
  ai_auto_file: boolean;
  trip_mode?: boolean;
  ai_engine?: "auto" | "claude" | "free";
};


// Pages show transactions from this date by default; older history stays stored and
// can still be shown with "All dates" / "All history".
export let START_DATE = "2000-01-01";
export let START_NAME = "the start";
export let START_LABEL = "Since the start";
export let BEFORE_LABEL = "Before the start";
export let INCOME_SOURCES: string[] = ["Paycheck", "Interest", "Gifts", "Other"];
export let ACCOUNT_NICKNAMES: Record<string, string> | null = null; // null: the built-in list

const CACHE = "bx-site-settings";

export function applySiteSettings(s: Partial<SiteSettings> | null | undefined) {
  if (!s) return;
  if (Array.isArray(s.trips)) setTrips(s.trips);
  if (typeof s.start_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.start_date)) START_DATE = s.start_date;
  if (typeof s.start_name === "string" && s.start_name.trim()) {
    START_NAME = s.start_name.trim();
    START_LABEL = "Since " + START_NAME;
    BEFORE_LABEL = "Before " + START_NAME;
  }
  if (Array.isArray(s.income_sources)) INCOME_SOURCES = s.income_sources.filter((x) => typeof x === "string" && x.trim());
  if (s.account_nicknames && typeof s.account_nicknames === "object") ACCOUNT_NICKNAMES = s.account_nicknames;
}

export function rememberSiteSettings(s: SiteSettings) {
  try { localStorage.setItem(CACHE, JSON.stringify(s)); } catch (e) {}
}

try {
  const raw = typeof localStorage !== "undefined" ? localStorage.getItem(CACHE) : null;
  if (raw) applySiteSettings(JSON.parse(raw));
} catch (e) {}
