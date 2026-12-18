// Receipt inbox: parse inbound mail and store extracted fields only.
// The raw message is hashed, then dropped. Addresses come from env, not this file.

import PostalMime from "postal-mime";
import { classifyReceiptEmail, receiptPickAmount, storedLooksLikeNotReceipt } from "../../shared/receipt_matching.js";

// Well-known Gmail confirmation sender. Friends should still put their own
// address in RECEIPT_SENDER_ALLOWLIST; this one is needed to finish setup.
const GMAIL_VERIFY_SENDERS = new Set(["forwarding-noreply@google.com"]);

const MAX_RAW_BYTES = 1_500_000;
const TEXT_SCAN = 20000;
const LIMITS = { from: 200, subject: 300, merchant: 200, memo: 500, currency: 8 };

export function clip(value, max) {
  const s = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  return s.length <= max ? s : s.slice(0, max);
}

export function extractEmail(value) {
  const s = String(value || "").trim().toLowerCase();
  if (!s) return "";
  const m = s.match(/<([^>]+)>/);
  const addr = (m ? m[1] : s).replace(/^mailto:/i, "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return "";
  return addr;
}

export function parseAllowlist(raw) {
  const set = new Set();
  for (const part of String(raw || "").split(/[,\s]+/)) {
    const email = extractEmail(part);
    if (email) set.add(email);
  }
  return set;
}

function headerValues(headers, name) {
  if (!headers) return [];
  const key = String(name || "").toLowerCase();
  if (typeof headers.get === "function") {
    // Headers.get joins duplicates with ", " which is fine for email addresses.
    const value = headers.get(name) || headers.get(key);
    return value ? [String(value)] : [];
  }
  if (Array.isArray(headers)) {
    return headers
      .filter((h) => h && String(h.key || h.originalKey || "").toLowerCase() === key)
      .map((h) => String(h.value || ""));
  }
  if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (String(k).toLowerCase() === key && v) return Array.isArray(v) ? v.map(String) : [String(v)];
    }
  }
  return [];
}

function mergeHeaders(primary, extra) {
  const list = [];
  if (Array.isArray(primary)) list.push(...primary);
  else if (primary) {
    for (const name of ["from", "resent-from", "resent-sender", "x-forwarded-for", "x-original-from", "reply-to"]) {
      for (const value of headerValues(primary, name)) list.push({ key: name, value });
    }
  }
  if (extra && extra !== primary) {
    for (const name of ["from", "resent-from", "resent-sender", "x-forwarded-for", "x-original-from", "reply-to"]) {
      for (const value of headerValues(extra, name)) list.push({ key: name, value });
    }
  }
  return list;
}

export function collectSenderEmails({ envelopeFrom, headerFrom, headers, parsedFrom } = {}) {
  const emails = [];
  const seen = new Set();
  const add = (value) => {
    for (const part of String(value || "").split(/[,;]+/)) {
      const email = extractEmail(part);
      if (email && !seen.has(email)) { seen.add(email); emails.push(email); }
    }
  };
  add(envelopeFrom);
  add(headerFrom);
  add(parsedFrom);
  for (const name of ["from", "resent-from", "resent-sender", "x-forwarded-for", "x-original-from", "reply-to"]) {
    for (const value of headerValues(headers, name)) add(value);
  }
  return emails;
}

// The envelope sender without a "+tag". Gmail auto-forwarding sends as
// owner+caf_=receipts=domain@gmail.com, which becomes owner@gmail.com here.
export function envelopeOwner(envelopeFrom) {
  const email = extractEmail(envelopeFrom);
  if (!email) return "";
  const at = email.lastIndexOf("@");
  return email.slice(0, at).split("+")[0] + email.slice(at);
}

// Who may put mail in the inbox. Only the envelope sender counts: it is what the sending
// server is checked against (SPF) before Email Routing hands the message over. Header
// lines such as From, Reply-To, X-Forwarded-For, X-Original-From and Resent-* are written
// by whoever sends the mail, so anyone could put an allowed address there; they are not
// trusted. Google's forwarding-confirmation sender is let through only so its
// confirmation can be stored (the caller drops anything else it sends).
export function senderAllowed(input, allowlist) {
  const allowed = allowlist instanceof Set ? allowlist : parseAllowlist(allowlist);
  const sender = envelopeOwner(input && input.envelopeFrom);
  const listed = !!sender && allowed.has(sender);
  const verifySender = !!sender && GMAIL_VERIFY_SENDERS.has(sender);
  return { ok: listed || verifySender, listed, verifySender, emails: sender ? [sender] : [] };
}

export function isGmailVerifyMail({ from, subject } = {}) {
  if (GMAIL_VERIFY_SENDERS.has(extractEmail(from))) return true;
  const sub = String(subject || "").toLowerCase();
  return sub.includes("gmail forwarding confirmation") || (sub.includes("forwarding confirmation") && sub.includes("gmail"));
}

export function extractGmailVerifyLink(text) {
  const raw = String(text || "");
  const urls = [];
  const re = /https:\/\/(?:mail|accounts)\.google\.com\/[^\s"'<>\\]+/gi;
  let m;
  while ((m = re.exec(raw))) {
    urls.push(m[0].replace(/[),.;]+$/g, ""));
  }
  return urls.find((u) => /\/mail\/vf-|confirm|forward/i.test(u)) || urls[0] || "";
}

export function dateToYmd(value, timeZone = "America/New_York") {
  if (value == null || value === "") return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

export function parseYmdInText(text) {
  const s = String(text || "");
  const iso = s.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) return iso[1] + "-" + iso[2] + "-" + iso[3];
  const us = s.match(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/);
  if (us) {
    const mm = us[1].padStart(2, "0");
    const dd = us[2].padStart(2, "0");
    if (Number(us[1]) <= 12 && Number(us[2]) <= 31) return us[3] + "-" + mm + "-" + dd;
  }
  const named = s.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.? +(\d{1,2}),? +(20\d{2})\b/i);
  if (named) {
    const month = MONTHS[named[1].toLowerCase().replace(/\.$/, "")];
    if (month) return named[3] + "-" + String(month).padStart(2, "0") + "-" + String(named[2]).padStart(2, "0");
  }
  return "";
}

export function parseMoneyAmounts(text) {
  const s = String(text || "");
  const found = [];
  const re = /(?:USD\s*)?\$\s*(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{2}))?|\b(\d{1,3}(?:,\d{3})*|\d+)\.(\d{2})\s*USD\b/gi;
  let m;
  while ((m = re.exec(s))) {
    const dollars = (m[1] || m[3] || "").replace(/,/g, "");
    const cents = m[2] || m[4] || "00";
    const amount = Number(dollars + "." + cents);
    if (!Number.isFinite(amount)) continue;
    const lineStart = s.lastIndexOf("\n", m.index) + 1;
    const lineEnd = s.indexOf("\n", m.index);
    const ctx = s.slice(lineStart, lineEnd < 0 ? s.length : lineEnd).toLowerCase();
    found.push({ amount: Math.round(amount * 100) / 100, currency: "USD", context: ctx });
  }
  return found;
}

// Offer and prize amounts ("win up to $500", "save $20") are never picked; see
// shared/receipt_matching.js receiptPickAmount.
function pickAmount(amounts, prefer) {
  return receiptPickAmount(amounts, prefer);
}

function htmlToText(html) {
  return String(html || "")
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, " ")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<head\b[\s\S]*?<\/head>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|tr|li|h[1-6]|table|section|article|header|footer|blockquote)>/gi, "\n")
    .replace(/<\/t[dh]>/gi, "  ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&#36;|&dollar;/gi, "$")
    .replace(/&#(\d{2,5});/g, (m, n) => { const c = Number(n); return c >= 32 && c < 65536 ? String.fromCharCode(c) : " "; })
    .replace(/&amp;/gi, "&")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

export function bodyText(email) {
  const text = String((email && email.text) || "").trim();
  if (text) return text;
  return htmlToText(email && email.html);
}

function displayName(from) {
  if (!from) return "";
  if (typeof from === "string") {
    const m = from.match(/^(.*?)\s*<[^>]+>/);
    return (m ? m[1] : "").replace(/["']/g, "").trim();
  }
  if (Array.isArray(from)) return displayName(from[0]);
  if (typeof from === "object") return String(from.name || "").trim();
  return "";
}

function fromAddress(from) {
  if (!from) return "";
  if (typeof from === "string") return extractEmail(from) || from;
  if (Array.isArray(from)) return fromAddress(from[0]);
  if (typeof from === "object") return extractEmail(from.address) || String(from.address || "");
  return "";
}

function lineAfter(text, labels) {
  const s = String(text || "");
  for (const label of labels) {
    const re = new RegExp("(?:^|\\n)\\s*" + label + "\\s*[:\\-]\\s*(.+)$", "im");
    const m = s.match(re);
    if (m && m[1].trim()) return m[1].trim().split(/\n/)[0].trim();
  }
  return "";
}

export function looksLikeEmailOrBank(value) {
  const s = String(value || "").trim();
  if (!s) return false;
  if (/@/.test(s)) return true;
  return /no\.?\s*reply|do-?not-?reply|noreply|alerts?@|chase\b|bank of america|\bbofa\b|paypal|venmo|cash app|square|toast|clover|amazon\.com/i.test(s);
}

const FWD_MARK = /(?:^|\n)[ \t]*-{2,}\s*Forwarded message\s*-{2,}[ \t]*(?:\n|$)/i;
const BEGIN_FWD = /(?:^|\n)[ \t]*Begin forwarded message:[ \t]*(?:\n|$)/i;
const ORIG_MARK = /(?:^|\n)[ \t]*-{3,}\s*Original Message\s*-{3,}[ \t]*(?:\n|$)/i;

function headerLine(block, label) {
  const re = new RegExp("(?:^|\\n)\\s*" + label + "\\s*:\\s*(.+)$", "im");
  const m = String(block || "").match(re);
  return m ? m[1].trim() : "";
}

export function parseForwardedBlock(text) {
  const raw = String(text || "");
  let match = raw.match(FWD_MARK) || raw.match(BEGIN_FWD) || raw.match(ORIG_MARK);
  if (!match) return null;
  const rest = raw.slice(match.index + match[0].length).replace(/^\s+/, "");
  const split = rest.search(/\n[ \t]*\n/);
  const header = split >= 0 ? rest.slice(0, split) : rest.slice(0, 1200);
  const body = split >= 0 ? rest.slice(split).trim() : "";
  const from = headerLine(header, "From");
  const date = headerLine(header, "Date") || headerLine(header, "Sent");
  const subject = headerLine(header, "Subject");
  if (!from && !subject && !body) return null;
  return { from, date, subject, text: body, forwarded: true };
}

export function unwrapForwarded(email, extras = {}) {
  const outerSubject = (email && email.subject) || extras.subject || "";
  const outerFrom = (email && email.from) || extras.from || extras.headerFrom || "";
  const outerDate = (email && email.date) || extras.date || extras.headerDate || "";
  const outerText = bodyText(email).slice(0, TEXT_SCAN);
  const fwd = parseForwardedBlock(outerText);
  if (!fwd) {
    return {
      subject: outerSubject,
      from: outerFrom,
      headerDate: outerDate,
      text: outerText,
      forwarded: false,
    };
  }
  return {
    subject: fwd.subject || String(outerSubject).replace(/^\s*(?:fwd|fw)\s*:\s*/i, "").trim() || outerSubject,
    from: fwd.from || outerFrom,
    headerDate: fwd.date || outerDate,
    text: fwd.text || outerText,
    forwarded: true,
    originalFrom: fwd.from,
  };
}

function detectDirection(kind, subject, text) {
  const blob = (String(subject || "") + "\n" + String(text || "").slice(0, 4000)).toLowerCase();
  const inbound = /\byou received\b|\bsent you\b|\bpaid you\b|\bpayment from\b|\breceived money\b|\bmoney from\b|\breceived a (?:zelle|payment|transfer)/i.test(blob);
  const outbound = /\byou sent\b|\byou paid\b|\byou purchased\b|\byou bought\b|\bpayment to\b|\bsent money\b|\border total\b|\bamount paid\b|\bthanks for dining\b|\bthanks for visiting\b|\bthanks for your purchase\b|\byour (?:amazon\.com )?order\b|\breceipt from\b/i.test(blob);
  if (kind === "amazon" || kind === "toast" || kind === "clover" || kind === "square") return "out";
  if (inbound && !outbound) return "in";
  if (outbound && !inbound) return "out";
  if (kind === "zelle" || kind === "zelle_bofa" || kind === "venmo" || kind === "cashapp" || kind === "paypal") {
    if (inbound) return "in";
    if (outbound) return "out";
  }
  return "";
}

function cleanPersonName(value) {
  let s = String(value || "").replace(/^["']|["']$/g, "").trim();
  s = s.replace(/\s+with\s+zelle.*$/i, "");
  s = s.replace(/\$[\d,]+(?:\.\d{2})?/g, "");
  s = s.replace(/\s+via\s+(?:zelle|venmo|paypal|cash app).*$/i, "");
  s = s.replace(/\s*[—–-]\s*$/, "").trim();
  s = s.replace(/[.,;:]+$/g, "").trim();
  if (looksLikeEmailOrBank(s)) return "";
  if (s.length < 2 || s.length > 120) return "";
  return s;
}

function firstPerson(patterns, sources) {
  for (const src of sources) {
    const text = String(src || "");
    for (const re of patterns) {
      const m = text.match(re);
      if (!m || !m[1]) continue;
      const name = cleanPersonName(m[1]);
      if (name) return name;
    }
  }
  return "";
}

function detectKind(subject, from, text) {
  const blob = (String(subject || "") + "\n" + String(from || "") + "\n" + String(text || "").slice(0, 2000)).toLowerCase();
  if (isGmailVerifyMail({ from, subject })) return "gmail_verify";
  if (/\bamazon\b/.test(blob) || /@amazon\./.test(blob)) return "amazon";
  if (/\bvenmo\b/.test(blob) || /@venmo\./.test(blob)) return "venmo";
  if (/\bcash\s*app\b/.test(blob) || /@cash\.app\b/.test(blob) || /cash@square/.test(blob)) return "cashapp";
  if (/\bpaypal\b/.test(blob) || /@paypal\./.test(blob)) return "paypal";
  if (/\btoast\b/.test(blob) || /@toasttab\./.test(blob)) return "toast";
  if (/\bclover\b/.test(blob) || /@clover\./.test(blob)) return "clover";
  if ((/\bsquare\b/.test(blob) || /@squareup\./.test(blob)) && !/\bcash\s*app\b/.test(blob)) return "square";
  if (/\bzelle\b/.test(blob)) {
    if (/bank of america|\bbofa\b|@bofa\.|@bankofamerica/.test(blob)) return "zelle_bofa";
    return "zelle";
  }
  return "generic";
}

// What was bought, from a receipt's item lines ("Kids sneakers  $40.00" -> "Kids sneakers"),
// for the AI that files the matching charge (owner, 2026-12-18). Item names only: totals,
// tax, card, payment and offer lines are skipped, long digit runs (card or account numbers)
// are removed, and the result is at most 300 characters.
const ITEM_SKIP = /\b(?:total|subtotal|sub-total|tax|tip|gratuity|shipping|delivery|handling|discount|savings|saved|promo|coupon|credit|balance|payment|paid|charged|charge|card|visa|mastercard|amex|american express|discover|account|refund|fee|fees|change due|cash|order #|order number|invoice|receipt|points|rewards|save|win|up to|starting|per month|a month|per year|amount|deposit|withdraw|transfer|you sent|you received|sent you|paid you)\b|% off/i;
export function receiptItems(text) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || "").split(/\n/).slice(0, 400)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (line.length < 4 || line.length > 120 || !/\$\s*\d/.test(line) || ITEM_SKIP.test(line)) continue;
    const name = line
      .replace(/(?:USD\s*)?\$\s*[\d,]+(?:\.\d{2})?/g, " ")
      .replace(/\d{4,}/g, " ")
      .replace(/\b(?:qty|quantity)\s*:?\s*\d+/gi, " ")
      .replace(/^\s*\d+\s*[x\u00d7]\s*/i, "")
      .replace(/\s+/g, " ")
      .replace(/^[\s:\u2013\u2014|\u2022\u00b7*-]+|[\s:\u2013\u2014|\u2022\u00b7*@-]+$/g, "")
      .trim();
    if (name.length < 2 || !/[a-z]/i.test(name) || /@|https?:|www\./i.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name.slice(0, 60));
    if (out.length >= 8) break;
  }
  return clip(out.join(", "), 300);
}

function extractByKind(kind, { subject, from, text, headerDate }) {
  const amounts = parseMoneyAmounts(subject + "\n" + text);
  const headerYmd = dateToYmd(headerDate) || parseYmdInText(String(headerDate || ""));
  const bodyYmd = parseYmdInText(text);
  const txn_date = bodyYmd || headerYmd;
  const fromName = displayName(from) || fromAddress(from);
  let merchant = "";
  let counterparty = "";
  let memo = "";
  let amountPick = null;
  const forMemo = lineAfter(text, ["memo", "note", "for", "what's it for", "what it's for", "description", "message"]);
  const personPatterns = [
    /you received(?:\s+money)?(?:\s+with\s+zelle®?)?\s+\$[\d,]+(?:\.\d{2})?\s+from\s+(.+?)(?:\.|$)/im,
    /you received\s+\$[\d,]+(?:\.\d{2})?\s+(?:usd\s+)?from\s+(.+?)(?:\.|$)/im,
    /(?:^|\n)\s*(.+?)\s+sent you\s+\$[\d,]+(?:\.\d{2})?/im,
    /(?:^|\n)\s*(.+?)\s+paid you\s+\$[\d,]+(?:\.\d{2})?/im,
    /you sent(?:\s+money)?\s+\$[\d,]+(?:\.\d{2})?\s+to\s+(.+?)(?:\.|$)/im,
    /you paid\s+\$[\d,]+(?:\.\d{2})?\s+to\s+(.+?)(?:\.|$)/im,
    /\b(?:from|to)\s*:\s*(.+)$/im,
  ];

  if (kind === "amazon") {
    amountPick = pickAmount(amounts, ["order total", "grand total", "total charged", "total:"]);
    const orderOf = String(subject || "").match(/order of\s+(.+)$/i);
    merchant = "Amazon";
    memo = forMemo || receiptItems(text) || (orderOf ? orderOf[1].trim() : "") || lineAfter(text, ["order #", "order number"]) || String(subject || "");
  } else if (kind === "zelle" || kind === "zelle_bofa") {
    amountPick = pickAmount(amounts, ["you received", "you sent", "amount", "sent you"]);
    counterparty = firstPerson([
      /you received\s+\$[\d,]+(?:\.\d{2})?\s+from\s+(.+?)(?:\.|$)/im,
      /you received(?:\s+money)?(?:\s+with\s+zelle®?)?[^\n]*\sfrom\s+(.+?)(?:\.|$)/im,
      /(?:^|\n)\s*(.+?)\s+sent you\s+\$[\d,]+(?:\.\d{2})?/im,
      /you sent\s+\$[\d,]+(?:\.\d{2})?\s+to\s+(.+?)(?:\.|$)/im,
      /(?:from|to)\s+(.+?)(?:\s+with\s+zelle)/i,
      /\b(?:from|to)\s*:\s*(.+)$/im,
    ], [subject, text]);
    merchant = counterparty || "Zelle";
    memo = forMemo || "";
  } else if (kind === "venmo") {
    amountPick = pickAmount(amounts, ["paid you", "you paid", "charged you", "amount"]);
    counterparty = firstPerson([
      /^(.+?)\s+(?:paid you|charged you|requested)/i,
      /you paid\s+(.+?)(?:\s+\$|$)/i,
      /(?:^|\n)\s*(.+?)\s+paid you\s+\$/im,
    ], [subject, text]);
    merchant = counterparty || "Venmo";
    memo = forMemo || "";
  } else if (kind === "cashapp") {
    amountPick = pickAmount(amounts, ["sent you", "you sent", "amount"]);
    counterparty = firstPerson([
      /^(.+?)\s+sent you/i,
      /you sent\s+(.+?)(?:\s+\$|$)/i,
      /(?:^|\n)\s*(.+?)\s+sent you\s+\$/im,
    ], [subject, text]);
    merchant = counterparty || "Cash App";
    memo = forMemo || "";
  } else if (kind === "paypal") {
    amountPick = pickAmount(amounts, ["you received", "you sent", "receipt for", "total", "amount"]);
    counterparty = firstPerson([
      /(?:from|to)\s+(.+)$/i,
      /\b(?:from|to|merchant)\s*:\s*(.+)$/im,
    ], [subject, text]);
    merchant = counterparty || "PayPal";
    memo = forMemo || receiptItems(text) || String(subject || "");
  } else if (kind === "toast" || kind === "clover" || kind === "square") {
    amountPick = pickAmount(amounts, ["amount paid", "grand total", "order total", "total:", "total"]);
    const fromPlace = String(subject || "").match(/receipt from\s+(.+)$/i)
      || String(subject || "").match(/your receipt from\s+(.+)$/i)
      || String(text || "").match(/thanks for (?:dining at|visiting)\s+(.+?)(?:\.|$)/im);
    merchant = cleanPersonName(fromPlace ? fromPlace[1] : "") || cleanPersonName(fromName) || (kind === "toast" ? "Toast" : kind === "clover" ? "Clover" : "Square");
    memo = forMemo || receiptItems(text) || String(subject || "");
  } else {
    amountPick = pickAmount(amounts, ["amount paid", "grand total", "total", "amount", "charged", "received", "sent"]);
    merchant = cleanPersonName(fromName) || fromName || String(subject || "").slice(0, 80);
    if (looksLikeEmailOrBank(merchant)) merchant = String(subject || "").replace(/^\s*(?:fwd|fw)\s*:\s*/i, "").slice(0, 80);
    memo = forMemo || receiptItems(text) || String(subject || "");
  }

  const amount = amountPick ? amountPick.amount : null;
  const currency = amountPick ? amountPick.currency : (amount != null ? "USD" : "");
  const direction = detectDirection(kind, subject, text);
  return { amount, currency, txn_date, merchant, memo, counterparty, direction };
}

export function extractReceiptFields(email, extras = {}) {
  const unwrapped = unwrapForwarded(email, extras);
  const subject = unwrapped.subject || "";
  const from = unwrapped.from || "";
  const text = unwrapped.text || "";
  const headerDate = unwrapped.headerDate || "";
  const fromAddr = fromAddress(from) || extractEmail(extras.headerFrom) || extractEmail(extras.envelopeFrom);

  if (isGmailVerifyMail({ from: fromAddr, subject }) || isGmailVerifyMail({ from: fromAddress(email && email.from), subject: (email && email.subject) || extras.subject })) {
    const link = extractGmailVerifyLink(text) || extractGmailVerifyLink(bodyText(email)) || extractGmailVerifyLink(subject) || extractGmailVerifyLink((email && email.subject) || "");
    return {
      kind: "gmail_verify",
      from_addr: fromAddr || fromAddress(email && email.from),
      subject: (email && email.subject) || subject,
      amount: null,
      currency: "",
      txn_date: dateToYmd(headerDate) || parseYmdInText(text) || "",
      merchant: "Gmail forwarding",
      memo: link || "Gmail forwarding confirmation. Open the message to finish setup.",
      counterparty: "",
      direction: "",
      parse_status: "gmail_verify",
    };
  }

  const kind = detectKind(subject, fromAddr + " " + displayName(from), text);
  const fields = extractByKind(kind, { subject, from, text, headerDate });
  // Only real receipts go to the inbox. A newsletter, ad or account notice is kept as a
  // hidden "not_receipt" row, left out of the list and of matching, so a wrong call can be
  // brought back from "Deleted and hidden" (it then becomes "owner_kept").
  const verdict = classifyReceiptEmail({ subject, text, kind, amounts: parseMoneyAmounts(subject + "\n" + text) });
  if (!verdict.receipt) {
    return {
      kind,
      from_addr: fromAddr,
      subject,
      amount: fields.amount,
      currency: fields.currency || "",
      txn_date: fields.txn_date || "",
      merchant: fields.merchant || "",
      memo: "Not a receipt: " + verdict.reason,
      counterparty: "",
      direction: "",
      parse_status: "not_receipt",
    };
  }
  let parse_status = "ok";
  if (fields.amount == null) parse_status = "no_amount";
  else if (!fields.txn_date || !fields.merchant) parse_status = "partial";
  return {
    kind,
    from_addr: fromAddr,
    subject,
    amount: fields.amount,
    currency: fields.currency || "",
    txn_date: fields.txn_date || "",
    merchant: fields.merchant || "",
    memo: fields.memo || "",
    counterparty: fields.counterparty || "",
    direction: fields.direction || "",
    parse_status,
  };
}

export function reparseStoredReceipt(row) {
  const subject = String(row.subject || "");
  const merchant = String(row.merchant || "");
  const memo = String(row.memo || "");
  const from = String(row.from_addr || "");
  if (row.parse_status === "gmail_verify" || isGmailVerifyMail({ from, subject })) {
    return { ...row, changed: false, reparse_note: "gmail_verify" };
  }
  if (row.parse_status === "not_receipt" || row.parse_status === "owner_kept") return { ...row, changed: false, reparse_note: "" };
  if (storedLooksLikeNotReceipt(row)) return { ...row, parse_status: "not_receipt", changed: true, reparse_note: "not-receipt" };
  const synthetic = {
    subject,
    from,
    text: [merchant, memo].filter(Boolean).join("\n"),
    date: row.txn_date || row.received_at || "",
  };
  const fields = extractReceiptFields(synthetic);
  const next = {
    ...row,
    direction: row.direction || fields.direction || "",
    counterparty: row.counterparty || fields.counterparty || "",
    merchant: row.merchant || "",
    parse_status: row.parse_status,
    reparse_note: "",
  };
  // Keep amount and txn_date already stored — there is no body to improve them from.
  if (!next.direction && fields.direction) next.direction = fields.direction;
  if (!next.counterparty && fields.counterparty && !looksLikeEmailOrBank(fields.counterparty)) {
    next.counterparty = fields.counterparty;
  }
  if (looksLikeEmailOrBank(next.merchant)) {
    if (next.counterparty) next.merchant = next.counterparty;
    else if (/zelle/i.test(subject + " " + merchant)) next.merchant = "Zelle";
    else if (/venmo/i.test(subject + " " + merchant)) next.merchant = "Venmo";
    else if (fields.merchant && !looksLikeEmailOrBank(fields.merchant)) next.merchant = fields.merchant;
    else next.merchant = fields.merchant || "Receipt";
    next.reparse_note = next.reparse_note || "cleared-from-header";
  }
  if (next.amount == null && row.amount == null) next.parse_status = "no_amount";
  else if (!next.txn_date && !row.txn_date) next.parse_status = "partial";
  else if (next.parse_status === "unparsed" || next.parse_status === "partial" || next.parse_status === "ok") {
    next.parse_status = (!next.merchant || !next.txn_date) ? "partial" : "ok";
  }
  if (!next.counterparty && /zelle/i.test(subject) && (!row.memo || String(row.memo).length < 2)) {
    next.reparse_note = (next.reparse_note ? next.reparse_note + "," : "") + "no-body";
  }
  next.changed = next.direction !== (row.direction || "")
    || next.counterparty !== (row.counterparty || "")
    || next.merchant !== (row.merchant || "")
    || next.parse_status !== row.parse_status;
  return next;
}

export async function sha256Hex(buf) {
  const data = typeof buf === "string" ? new TextEncoder().encode(buf) : buf;
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function parseRawEmail(raw) {
  return PostalMime.parse(raw);
}

async function receiptMessageColumns(db) {
  try {
    const res = await db.prepare("PRAGMA table_info(receipt_messages)").all();
    const rows = (res && res.results) || res || [];
    return new Set((Array.isArray(rows) ? rows : []).map((r) => r && r.name).filter(Boolean));
  } catch {
    return new Set();
  }
}

export async function ingestReceipt(env, { raw, envelopeFrom, envelopeTo, headerFrom, headers }) {
  if (raw && (raw.byteLength || raw.length) > MAX_RAW_BYTES) {
    console.log(JSON.stringify({ message: "receipt_too_large" }));
    return { stored: false, reason: "too-large" };
  }
  const msg_hash = await sha256Hex(raw);
  const email = await parseRawEmail(raw);
  const allHeaders = mergeHeaders(email && email.headers, headers);
  const parsedFrom = email && email.from;
  const allow = parseAllowlist(env && env.RECEIPT_SENDER_ALLOWLIST);
  const gate = senderAllowed({ envelopeFrom, headerFrom, headers: allHeaders, parsedFrom }, allow);
  if (!gate.ok) {
    console.log(JSON.stringify({ message: "receipt_ignored_sender" }));
    return { stored: false, reason: "sender" };
  }
  const fields = extractReceiptFields(email, { envelopeFrom, headerFrom, headers: allHeaders });
  if (!gate.listed && fields.parse_status !== "gmail_verify") {
    // Google's confirmation address may only deliver the forwarding confirmation itself.
    console.log(JSON.stringify({ message: "receipt_ignored_sender", reason: "verify-sender-not-confirmation" }));
    return { stored: false, reason: "sender" };
  }
  if (!env || !env.DB || typeof env.DB.prepare !== "function") {
    return { stored: false, reason: "no-db", fields, msg_hash };
  }
  const now = new Date().toISOString();
  const received_at = dateToYmd(email.date) ? new Date(email.date).toISOString() : now;
  try {
    const cols = await receiptMessageColumns(env.DB);
    const row = {
      received_at,
      from_addr: clip(fields.from_addr, LIMITS.from),
      subject: clip(fields.subject, LIMITS.subject),
      amount: fields.amount,
      txn_date: clip(fields.txn_date, 10) || null,
      merchant: clip(fields.merchant, LIMITS.merchant),
      memo: clip(fields.memo, LIMITS.memo),
      currency: clip(fields.currency, LIMITS.currency) || null,
      msg_hash,
      parse_status: fields.parse_status,
      created_at: now,
    };
    if (cols.has("direction")) row.direction = clip(fields.direction, 8) || null;
    if (cols.has("counterparty")) row.counterparty = clip(fields.counterparty, LIMITS.merchant) || null;
    const names = Object.keys(row);
    const result = await env.DB.prepare(
      "INSERT INTO receipt_messages (" + names.join(", ") + ") VALUES (" + names.map(() => "?").join(", ") + ")"
    ).bind(...names.map((k) => row[k])).run();
    const changes = result && (result.meta && result.meta.changes != null ? result.meta.changes : result.changes);
    const id = result && result.meta && (result.meta.last_row_id != null ? result.meta.last_row_id : result.meta.last_rowid);
    return { stored: changes !== 0, reason: changes === 0 ? "duplicate" : "ok", fields, msg_hash, id };
  } catch (e) {
    const msg = String(e && e.message || e);
    if (/no such table/i.test(msg)) {
      console.log(JSON.stringify({ message: "receipt_table_missing" }));
      return { stored: false, reason: "no-table", fields, msg_hash };
    }
    if (/unique|constraint/i.test(msg)) return { stored: false, reason: "duplicate", fields, msg_hash };
    throw e;
  }
}

export async function handleIncomingEmail(message, env) {
  try {
    if (message && message.rawSize && message.rawSize > MAX_RAW_BYTES) {
      console.log(JSON.stringify({ message: "receipt_too_large", size: message.rawSize }));
      return { stored: false, reason: "too-large" };
    }
    const raw = await new Response(message.raw).arrayBuffer();
    return await ingestReceipt(env, {
      raw,
      envelopeFrom: message.from,
      envelopeTo: message.to,
      headerFrom: message.headers && message.headers.get("from"),
      headers: message.headers,
    });
  } catch (e) {
    console.error(JSON.stringify({ message: "receipt_ingest_failed", error: String(e && e.message || e).slice(0, 200) }));
    return { stored: false, reason: "error", error: String(e && e.message || e).slice(0, 200) };
  }
}

// Why a receipt could not be kept, in words the forwarder sees in the bounce. Only for
// problems on our side; mail from senders who are not on the list is dropped quietly
// (bouncing it would answer spam).
export function receiptBounceReason(result) {
  if (!result || result.stored !== false) return "";
  if (result.reason === "no-table") return "Budget receipts inbox is not set up yet: the receipt_messages table is missing (website migration 0011).";
  if (result.reason === "no-db") return "Budget receipts inbox has no database connected.";
  if (result.reason === "too-large") return "This message is larger than the receipts inbox accepts (1.5 MB).";
  if (result.reason === "error") return "The receipts inbox could not read this message: " + (result.error || "unknown error");
  return "";
}
