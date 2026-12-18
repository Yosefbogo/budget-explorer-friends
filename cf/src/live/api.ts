// Browser-side calls to /api/books/*. Every page goes through api().

export function apiBase(): string {
  try {
    const p = window.location.pathname;
    if (p === "/budget" || p.startsWith("/budget/")) return "/budget";
  } catch (e) {}
  return "";
}

export class ApiError extends Error {
  data: any;
  constructor(code: string, data?: any) {
    super(code);
    this.data = data || { error: code };
  }
}

// GETs use cache "no-cache": the browser keeps the last response and asks the
// Worker whether it changed (ETag), so an unchanged page costs a 304, not a download.
// redirect "manual" turns a Cloudflare Access sign-in redirect into a clear
// "signed-out" error instead of an opaque network failure.
// Called after every successful write (any POST through api()). activity.ts registers
// here so Snapshot, Stats and Trends never show numbers from before a save, whichever
// page made the change.
const writeListeners: Array<() => void> = [];
export function onWrite(fn: () => void) {
  writeListeners.push(fn);
}

export async function api(path: string, body?: unknown): Promise<any> {
  let res: Response;
  try {
    res = await fetch(apiBase() + path, body === undefined
      ? { cache: "no-cache", redirect: "manual", headers: { Accept: "application/json" } }
      : { method: "POST", redirect: "manual", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });
  } catch (e) {
    throw new ApiError("network");
  }
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) throw new ApiError("signed-out");
  const type = res.headers.get("content-type") || "";
  const text = await res.text();
  if (!type.includes("json")) {
    // Access answers an expired session with its HTML sign-in page.
    // A server error page (for example Cloudflare's "timed out" page) is not a sign-in
    // problem; only a normal-status HTML page is Access asking you to sign in.
    if (/<html/i.test(text) && res.status < 500) throw new ApiError("signed-out");
    if (!res.ok) throw new ApiError(res.status === 403 ? "unauthorized" : "request-failed");
  }
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { throw new ApiError("bad-response"); }
  if (!res.ok) throw new ApiError((data && data.error) || "request-failed", data);
  if (body !== undefined) for (const fn of writeListeners) { try { fn(); } catch (e) {} }
  return data;
}

const MESSAGES: Record<string, string> = {
  "signed-out": "Your sign-in expired. Reload the page to sign in again.",
  unauthorized: "Your sign-in expired. Reload the page to sign in again.",
  "no-email": "Your sign-in has no email address. Sign out and sign in again.",
  "chat-not-found": "That chat is no longer saved. It may have been deleted on another device.",
  network: "Can't reach the server. Check your connection and try again.",
  "bad-response": "The server sent an unexpected reply. Try again.",
  "bad-origin": "That request was blocked because it came from another site.",
  "db-unbound": "The budget database is not connected yet.",
  "bot-unbound": "Bank linking is not connected yet.",
  "bot-bad-response": "The bank service sent an unexpected reply. Try again in a minute.",
  "income-source-limit": "You have 30 income sources. Remove an unused one in Settings to add another.",
  "invalid-source-name": "Enter an income source of up to 40 characters.",
  "source-storage-unavailable": "Income sources cannot be saved because settings storage is unavailable.",
  "prefs-unbound": "Skipping could not be saved.",
  "not-found": "That item is no longer in the database. Reload to refresh the list.",
  "bad-date": "Enter a full date (YYYY-MM-DD).",
  "bad-range": "The start date is after the end date.",
  "range-too-large": "That range has too many transactions for one file. Pick a shorter range.",
  "bad-amount": "Amounts must be numbers, like 25 or 25.50, and the minimum can't be above the maximum.",
  "bad-pattern": "Enter the text the rule should match.",
  "bad-category": "Pick a category.",
  "bad-mask": "Account last 4 should be 2 to 8 letters or digits.",
  "category-exists": "That category already exists.",
  "category-target": "Choose a different existing category.",
  "category-protected": "This built-in category must keep its name.",
  "category-changed": "The category changed. Refresh before trying again.",
  "category-confirm": "Confirm the merge first.",
  "bad-match": "Pick contains, exact, or starts with.",
  "bad-field": "Pick merchant or bank text.",
  "bad-note": "Notes can be up to 500 characters.",
  "receipt-dismiss-migration": "Dismissing receipts needs database migration 0013, which isn't applied yet.",
  "receipts-unready": "The receipts inbox isn't set up in the database yet.",
  "income-source-not-income": "An income source can only be set on a transaction filed as Income.",
  "deposit-not-money-in": "Only money coming in can be filed automatically as income this way.",
  "deposit-needs-source": "Pick an income source for this deposit first, then try again.",
  "no-merchant": "This deposit has no payer name to match on, so it cannot be filed automatically. Add a rule on the Rules page instead.",
  "bad-month": "That month is not valid.",
  "bad-pagination": "Couldn't load more. Reload the page.",
  "day-order-unavailable": "Reordering is unavailable until the budget database is updated.",
  "day-order-changed": "These transactions changed. Refresh the list and try again.",
  "txn-changed": "This transaction changed after the suggestion was made. Refresh before filing it.",
  "ai-no-categories": "Add a category before requesting suggestions.",
  "archive-migration": "Archive needs the 0008 database update before you can use it.",
  "receipt-migration": "Receipt matching needs the 0012 database update first.",

  "archive-ids": "Select between 1 and 200 transactions.",
  "archive-reason": "An archive reason can be up to 160 characters.",
  "bad-input": "Something in that request was missing. Reload and try again.",
  "needs-confirm": "That account was not deleted. Confirm it on the account first.",
  "rules.priority": "Reordering needs the rules.priority column. Adding and deleting rules still works.",
  rules: "The category was saved. The merchant rule needs the rules table.",
  "rules.pattern": "The category was saved. The merchant rule needs the rules table.",
  budgets: "Saving an amount needs the budgets table. You can still see spending.",
  "sheet-data-missing": "The old sheet snapshot (current.json) is not in storage, so there is nothing to compare.",
  "sheet-data-unbound": "The old sheet snapshot storage is not connected to this Worker.",
  "sheet-data-error": "The old sheet snapshot could not be read.",
  "missing-stats-columns": "Stats needs the date, amount, and category columns in transactions.",
  "plaid-load": "Plaid's bank window could not load. Check your connection or any content blocker, then try again.",
  "plaid-missing": "Plaid's bank window could not load. Reload the page and try again.",
  "ai-key-missing": "The AI key isn't set up yet. In Cloudflare, add a secret named ANTHROPIC_API_KEY to the budget-explorer Worker (Settings, Variables and Secrets).",
  "ai-key-invalid": "Anthropic didn't accept the AI key. Check the ANTHROPIC_API_KEY secret in Cloudflare, and that your Anthropic account has billing set up.",
  "ai-rate-limited": "Anthropic is limiting requests right now. Wait a minute and run the test again.",
  "ai-free-unbound": "The free AI isn't connected to the website yet. It's connected on the next deploy.",
  "ai-free-limit": "Cloudflare's free AI allowance for today is used up. It starts again tomorrow. To keep going today, choose Claude under Settings, AI engine (needs an Anthropic key).",
  "ai-chat-limit": "This month's AI limit for Ask is used up. It starts again on the 1st. To raise it, add a variable AI_CHAT_MONTHLY_LIMIT_USD (for example 3) to the budget-explorer Worker in Cloudflare (Settings, Variables and Secrets).",
  "ai-test-empty": "There are no filed charges to test with yet.",
  "server-error": "The server hit an error. Try again; if it keeps happening, check the Worker logs.",
};

export function explain(err: any): string {
  const data = err && err.data;
  const code = (data && data.error) || (err && err.message) || "";
  // budget-bot's own words name the real cause (for example "The bank login is saved (...)").
  if (code === "ai-error" && data && typeof data.message === "string" && data.message) return data.message;
  // We guess "free allowance used up" from Cloudflare's wording, so show its words too.
  if (code === "ai-free-limit" && data && typeof data.message === "string" && data.message) return MESSAGES[code] + " (" + data.message + ")";
  if (code === "bot-error" && data && typeof data.message === "string" && data.message) {
    return "Bank service: " + data.message;
  }
  if (code === "server-error" && data && typeof data.detail === "string" && data.detail) {
    return MESSAGES[code] + " (" + data.detail + ")";
  }
    if (code === "missing-column" && data && data.column) {
    return MESSAGES[data.column] || "The database is missing the " + data.column + " column.";
  }
  return MESSAGES[code] || "Something went wrong (" + (code || "unknown") + "). Try again.";
}
