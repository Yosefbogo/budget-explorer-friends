// Pure helpers for the Gmail-style Receipts inbox (ReceiptsPage.tsx). No React, no network,
// so tests/receipts_inbox.test.mjs can check them directly.

export type InboxMatch = {
  id?: number;
  receipt_id?: number;
  transaction_id?: string;
  score?: number | null;
  status?: string;
  txn_posted?: string | null;
  txn_amount?: number | null;
  txn_name?: string | null;
  txn_merchant?: string | null;
  txn_category?: string | null;
};

export type InboxReceipt = {
  id: number;
  received_at?: string | null;
  from_addr?: string | null;
  subject?: string | null;
  amount?: number | null;
  txn_date?: string | null;
  merchant?: string | null;
  counterparty?: string | null;
  memo?: string | null;
  currency?: string | null;
  direction?: string | null;
  parse_status?: string | null;
  match_status?: string | null;
  dismissed?: number | null;
  matches?: InboxMatch[];
  no_match?: { code: string; nearest_date?: string; first_date?: string } | null;
};

// "Chase <no.reply@chase.com>" or "no.reply@chase.com" -> { name, address }.
export function parseFrom(from?: string | null): { name: string; address: string } {
  const raw = String(from || "").trim();
  if (!raw) return { name: "", address: "" };
  const angle = raw.match(/^(.*?)<\s*([^<>\s]+@[^<>\s]+)\s*>$/);
  if (angle) return { name: angle[1].trim().replace(/^["']|["']$/g, ""), address: angle[2] };
  if (/^[^\s@]+@[^\s@]+$/.test(raw)) return { name: "", address: raw };
  return { name: raw, address: "" };
}

// A readable name from an address when the email has no display name:
// "no.reply.alerts@chase.com" -> "Chase", "auto-confirm@amazon.com" -> "Amazon".
export function nameFromAddress(address: string): string {
  const domain = (address.split("@")[1] || "").toLowerCase();
  if (!domain) return "";
  const parts = domain.split(".").filter(Boolean);
  const generic = new Set(["com", "net", "org", "co", "us", "io", "app", "test", "mail", "email", "ealerts", "alerts"]);
  let pick = "";
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!generic.has(parts[i])) { pick = parts[i]; break; }
  }
  if (!pick) pick = parts[0] || "";
  return pick ? pick.charAt(0).toUpperCase() + pick.slice(1) : "";
}

function clean(s?: string | null): string {
  return String(s || "").replace(/\s+/g, " ").trim();
}

function isEmailish(s: string): boolean {
  return /@/.test(s) || /^(no-?reply|noreply|donotreply)/i.test(s);
}

// The sender line in the inbox. The merchant or counterparty the parser found reads best
// ("Zelle", "Amazon"); then the From display name; then a name guessed from the address.
export function senderName(row: InboxReceipt): string {
  const from = parseFrom(row.from_addr);
  const candidates = [clean(row.counterparty), clean(row.merchant), clean(from.name)];
  for (const c of candidates) if (c && !isEmailish(c)) return c;
  const guessed = nameFromAddress(from.address || clean(row.from_addr));
  if (guessed) return guessed;
  if (row.parse_status === "gmail_verify") return "Gmail";
  return "Receipt";
}

export function senderInitial(name: string): string {
  const m = String(name || "").match(/[\p{L}\p{N}]/u);
  return m ? m[0].toUpperCase() : "?";
}

// Stable hue per sender so each sender keeps the same avatar color.
export function senderHue(name: string): number {
  const s = String(name || "").toLowerCase();
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 360;
}

const ET = "America/New_York";
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function etParts(d: Date): { y: number; m: number; day: number; ymd: string } {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: ET, year: "numeric", month: "2-digit", day: "2-digit" });
  const ymd = f.format(d);
  return { y: Number(ymd.slice(0, 4)), m: Number(ymd.slice(5, 7)), day: Number(ymd.slice(8, 10)), ymd };
}

function parseWhen(iso?: string | null): Date | null {
  const s = String(iso || "").trim();
  if (!s) return null;
  // A bare date (YYYY-MM-DD) is a day, not midnight UTC: read it as noon ET so it never slips a day.
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(s + "T12:00:00-05:00") : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Gmail's right-hand time: "3:41 PM" today, "Dec 3" this year, "Dec 3, 2025" before that.
export function inboxTime(iso: string | null | undefined, now: Date = new Date()): string {
  const d = parseWhen(iso);
  if (!d) return "";
  const a = etParts(d), b = etParts(now);
  if (a.ymd === b.ymd) {
    return new Intl.DateTimeFormat("en-US", { timeZone: ET, hour: "numeric", minute: "2-digit" }).format(d);
  }
  const md = MONTHS_SHORT[a.m - 1] + " " + a.day;
  return a.y === b.y ? md : md + ", " + a.y;
}

// The opened email's date line: "Mon, Dec 7, 2026, 3:41 PM".
export function fullTime(iso: string | null | undefined): string {
  const d = parseWhen(iso);
  if (!d) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(iso).trim())) {
    const a = etParts(d);
    return MONTHS_SHORT[a.m - 1] + " " + a.day + ", " + a.y;
  }
  return new Intl.DateTimeFormat("en-US", { timeZone: ET, weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
}

export type ChipKind = "matched" | "suggested" | "ambiguous" | "unmatched" | "not_receipt" | "deleted";

export function activeMatches(row: InboxReceipt): InboxMatch[] {
  return (row.matches || []).filter((m) => m.status !== "rejected");
}

export function chipKind(row: InboxReceipt): ChipKind {
  if (row.dismissed) return "deleted";
  if (row.parse_status === "gmail_verify" || row.parse_status === "not_receipt") return "not_receipt";
  const list = row.matches || [];
  if (row.match_status === "matched" || list.some((m) => m.status === "accepted")) return "matched";
  if (row.match_status === "suggested" || list.some((m) => m.status === "suggested")) return "suggested";
  if (row.match_status === "ambiguous" || list.some((m) => m.status === "ambiguous")) return "ambiguous";
  return "unmatched";
}

export function bestMatch(row: InboxReceipt): InboxMatch | null {
  const list = activeMatches(row);
  return list.find((m) => m.status === "accepted") || list.find((m) => m.status === "suggested") || list[0] || null;
}

// Gmail-style bold: anything not yet matched to a transaction (and not a setup email).
export function isBold(row: InboxReceipt): boolean {
  const k = chipKind(row);
  return k === "unmatched" || k === "suggested" || k === "ambiguous";
}

export function matchesQuery(row: InboxReceipt, query: string): boolean {
  const q = clean(query).toLowerCase();
  if (!q) return true;
  const hay = [row.subject, row.from_addr, row.merchant, row.counterparty, row.memo, row.amount == null ? "" : String(row.amount),
    row.amount == null ? "" : Number(row.amount).toFixed(2),
    ...activeMatches(row).map((m) => (m.txn_merchant || "") + " " + (m.txn_name || ""))].map((s) => clean(s).toLowerCase()).join(" \n ");
  return q.split(" ").every((word) => hay.includes(word));
}

// ?email=<id> opens one email, so the phone's Back button returns to the inbox.
export function emailIdFromSearch(search: string): number | null {
  try {
    const v = new URLSearchParams(search || "").get("email");
    if (!v || !/^\d+$/.test(v)) return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  } catch (e) {
    return null;
  }
}

export function searchWithEmail(search: string, id: number | null): string {
  const p = new URLSearchParams(search || "");
  if (id == null) p.delete("email");
  else p.set("email", String(id));
  const s = p.toString();
  return s ? "?" + s : "";
}

// Receipts page tabs (2026-12-18 revamp). "review": a suggested or several possible charges,
// waiting for the owner; "none": no charge found yet; "matched": linked to a charge.
export type InboxTab = "review" | "none" | "matched" | "all";

export function tabOf(row: InboxReceipt): Exclude<InboxTab, "all"> | null {
  const k = chipKind(row);
  if (k === "suggested" || k === "ambiguous") return "review";
  if (k === "matched") return "matched";
  if (k === "unmatched") return "none";
  return null; // setup mail or deleted: only under "Deleted and hidden"
}

export function inTab(row: InboxReceipt, tab: InboxTab): boolean {
  return tab === "all" || tabOf(row) === tab;
}

export function tabCounts(rows: InboxReceipt[]): Record<InboxTab, number> {
  const out: Record<InboxTab, number> = { review: 0, none: 0, matched: 0, all: 0 };
  for (const r of rows) { const t = tabOf(r); if (t) { out[t] += 1; out.all += 1; } }
  return out;
}

// The ET day a receipt arrived (YYYY-MM-DD), for the day headers. "" when unknown.
export function receivedDay(iso?: string | null): string {
  const d = parseWhen(iso);
  return d ? etParts(d).ymd : "";
}

// "Dec 12" this year, "Dec 12, 2025" otherwise, for a YYYY-MM-DD day.
export function shortDay(ymd: string | null | undefined, now: Date = new Date()): string {
  const s = String(ymd || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return "";
  const md = MONTHS_SHORT[Number(s.slice(5, 7)) - 1] + " " + Number(s.slice(8, 10));
  return Number(s.slice(0, 4)) === etParts(now).y ? md : md + ", " + s.slice(0, 4);
}

// The word for the date read from the email (owner, 2026-12-18: not every receipt is a
// purchase). Money out: "Charged"; money in: "Deposited"; unknown: "Dated".
export function dateWord(row: InboxReceipt): string {
  return row.direction === "out" ? "Charged" : row.direction === "in" ? "Deposited" : "Dated";
}

// The date line on each inbox row: "Charged Dec 12 · Emailed Dec 15, 3:41 PM".
export function rowDates(row: InboxReceipt, now: Date = new Date()): string {
  const bought = shortDay(row.txn_date, now);
  const d = parseWhen(row.received_at);
  let emailed = "";
  if (d) {
    const time = new Intl.DateTimeFormat("en-US", { timeZone: ET, hour: "numeric", minute: "2-digit" }).format(d);
    emailed = shortDay(etParts(d).ymd, now) + ", " + time;
  }
  const parts: string[] = [];
  if (bought && (!d || bought !== shortDay(etParts(d).ymd, now))) parts.push(dateWord(row) + " " + bought);
  if (emailed) parts.push("Emailed " + emailed);
  return parts.join(" · ");
}

// Why a receipt has no suggested charge, in plain words. The server works out the code with
// the same rules matching uses (shared/receipt_matching.js explainReceiptNoMatch).
export function noMatchText(row: InboxReceipt, now: Date = new Date()): string {
  const nm = row.no_match;
  const code = nm && nm.code;
  if (row.parse_status === "no_amount" || code === "no_amount") return "No amount found in this email, so it can't be matched";
  switch (code) {
    case "no_date": return "No purchase date found in this email, so it can't be matched";
    case "before_history": return "Older than your bank history" + (nm && nm.first_date ? " (starts " + shortDay(nm.first_date, now) + ")" : "");
    case "pending": return "The charge is still pending · matches once it posts";
    case "direction": return "A charge with this amount went the other way (in vs. out)";
    case "rejected": return "You said \u201cNot it\u201d to the only charge with this amount";
    case "taken": return "The only charge with this amount is matched to another receipt";
    case "date_off": return "A charge with this amount is on " + shortDay(nm && nm.nearest_date, now) + ", too far from the purchase date";
    case "none": return "No charge with this amount in your connected banks near this date";
    case "waiting": return "A charge fits · it is suggested on the next bank sync";
    default: return "No matching charge yet";
  }
}

// Hidden from the inbox: deleted, Gmail's setup mail, or judged not a receipt.
export function isHiddenReceipt(row: InboxReceipt): boolean {
  return !!row.dismissed || row.parse_status === "gmail_verify" || row.parse_status === "not_receipt";
}
