const APP_URL = "https://budget-explorer.example.workers.dev/transactions";
const STATE_ID = 1;
const HOUR = 60 * 60 * 1000;
const MAX_ROWS = 100;
const easternDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});
const digestDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC", weekday: "long", month: "long", day: "numeric", year: "numeric",
});
const transactionDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC", month: "short", day: "numeric", year: "numeric",
});

function clean(value) {
  return String(value ?? "").replace(/\s+/gu, " ").trim().slice(0, 120);
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function formatAmount(amount, currency) {
  if (amount === null || !Number.isFinite(amount)) {
    return { value: "Amount unavailable", direction: "" };
  }
  const validCurrency = typeof currency === "string" && /^[A-Z]{3}$/.test(currency);
  const value = validCurrency
    ? new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "code" }).format(Math.abs(amount))
    : new Intl.NumberFormat("en-US", { minimumFractionDigits: 2 }).format(Math.abs(amount));
  return { value, direction: amount === 0 ? "" : amount < 0 ? "in" : "out" };
}

function dateLabel(value, formatter) {
  const date = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(date) ? formatter.format(date) : value;
}

function sourceLabel(row) {
  if (!clean(row.category)) return "Not categorized";
  return ({ rule: "Rule", ai: "AI", user: "Manual" })[row.category_source] || "Source unknown";
}

function receiptLabel(status) {
  return ({ accepted: "Receipt match confirmed", suggested: "Email receipt match suggested", ambiguous: "Ambiguous receipt match" })[status] || "";
}

function transactionLink(id) {
  const url = new URL(APP_URL);
  url.searchParams.set("transaction_id", id);
  return url.href;
}

function formatDigest(day, rows, syncOk) {
  const count = rows[0]?.new_total ?? 0;
  const outstanding = rows[0]?.outstanding_total ?? 0;
  const needsAttention = rows[0]?.attention_total ?? 0;
  const summary = count === 0 ? "No new transactions" : `${count} new transaction${count === 1 ? "" : "s"}`;
  const dayLabel = dateLabel(day, digestDate);
  const warning = syncOk ? "" : "The bank refresh was incomplete. Check Accounts in Budget Explorer for details.";
  const overflow = count + outstanding > rows.length
    ? `Showing ${rows.length} of ${count + outstanding} transactions. Open Budget Explorer to see all transactions.` : "";
  const attentionSummary = `${needsAttention} need attention${outstanding ? ` · ${outstanding} outstanding from earlier days` : ""}`;
  const transactions = rows.map((row) => ({
    group: row.needs_attention ? "Needs attention" : row.pending ? "Pending — awaiting posting" :
      row.category_source === "rule" && clean(row.category) ? "Automatically categorized — rules" :
      row.category_source === "ai" && clean(row.category) ? "Automatically categorized — AI" :
      row.category_source === "user" && clean(row.category) ? "Manually categorized" : "Other transactions",
    isNew: !!row.is_new,
    source: sourceLabel(row),
    receipt: receiptLabel(row.receipt_status),
    url: transactionLink(row.transaction_id),
    title: clean(row.merchant_name) || clean(row.name) || "Unknown merchant",
    amount: formatAmount(row.amount, row.iso_currency),
    details: [
      dateLabel(clean(row.date), transactionDate),
      [clean(row.institution), clean(row.account_subtype)].filter(Boolean).join(" "),
    ].filter(Boolean).join(" · "),
    category: clean(row.category) || "Uncategorized",
    incomeSource: row.category === "Income" ? clean(row.income_source) : "",
    status: row.pending ? "Pending" : row.pending_transaction_id ? "Posted from pending" : "",
  }));
  const line = ({ title, amount, details, category, incomeSource, status, source, receipt, url, isNew }) => {
    const money = [amount.value, amount.direction].filter(Boolean).join(" ");
    return `${title} — ${money} (${[details, category, incomeSource, status, source, receipt, !isNew && "Outstanding"].filter(Boolean).join(" · ")})\nOpen transaction: ${url}`;
  };
  const transactionRow = ({ title, amount, details, category, incomeSource, status, source, receipt, url, isNew }) => {
    const direction = amount.direction ? `<div class="detail">Money ${amount.direction}</div>` : "";
    const provenance = [source, status, receipt, !isNew && "Outstanding"].filter(Boolean).join(" · ");
    return `<tr>
      <td class="transaction" valign="top" style="padding:16px 0;border-top:1px solid #e3e3e3">
        <div class="merchant" style="font-size:16px;font-weight:600;line-height:22px;color:#262626">${escapeHtml(title)}</div>
        <a class="category" href="${escapeHtml(url)}" style="display:block;padding-top:3px;color:#2457a6;font-size:19px;font-weight:700;line-height:25px;text-decoration:none">${escapeHtml(category)}</a>
        ${incomeSource ? `<div class="income-source" style="font-size:15px;font-weight:600;line-height:21px;color:#333">${escapeHtml(incomeSource)}</div>` : ""}
        <div class="detail">${escapeHtml(details)}</div>
        <div class="detail">${escapeHtml(provenance)}</div>
      </td>
      <td class="transaction amount" align="right" valign="top" style="padding:16px 0 16px 10px;border-top:1px solid #e3e3e3;width:30%;font-size:16px;line-height:25px;color:#181818">
        <strong>${escapeHtml(amount.value.replace(/^USD\s+/, "$"))}</strong>
        ${direction}
      </td>
    </tr>`;
  };
  const groups = ["Needs attention", "Automatically categorized — rules", "Automatically categorized — AI", "Manually categorized", "Pending — awaiting posting", "Other transactions"]
    .map(title => ({ title, rows: transactions.filter(tx => tx.group === title) }))
    .filter(group => group.rows.length);
  const lines = groups.map(group => `${group.title} (${group.rows.length})\n${group.rows.map(line).join("\n\n")}`);
  const sections = groups.map(group => `<h3 style="margin:24px 0 0;padding:9px 10px;background:#f1f1f1;font-size:13px;line-height:18px;color:#303030;border-radius:4px">${escapeHtml(group.title)} (${group.rows.length})</h3>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="table-layout:fixed">${group.rows.map(transactionRow).join("")}</table>`);
  return {
    subject: `Budget Explorer daily digest — ${day}`,
    text: [`Budget Explorer daily digest\n${dayLabel}`, summary, attentionSummary, warning, lines.join("\n\n"), overflow, `Open Budget Explorer: ${APP_URL}`]
      .filter(Boolean).join("\n\n"),
    html: `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Budget Explorer daily digest</title>
<style>
  .merchant, .category, .income-source { overflow-wrap: anywhere; word-break: break-word; }
  .detail { padding-top: 3px; color: #666666; font-size: 12px; line-height: 17px; overflow-wrap: anywhere; word-break: break-word; }
  .amount { font-variant-numeric: tabular-nums; overflow-wrap: anywhere; word-break: break-word; }
</style>
</head><body style="margin:0;background:#f4f4f4">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f4f4">
<tr><td align="center" style="padding:16px 8px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;color:#202020;text-align:left;font-family:Arial,Helvetica,sans-serif">
<tr><td style="padding:22px 20px;background:#202020;color:#ffffff">
  <div style="font-size:13px;line-height:18px;color:#dedede">Budget Explorer</div>
  <h1 style="margin:4px 0 6px;font-size:29px;line-height:34px">Daily digest</h1>
  <div style="font-size:14px;line-height:20px;color:#dedede">${escapeHtml(dayLabel)}</div>
</td></tr>
<tr><td style="padding:20px">
  <h2 style="margin:0 0 14px;font-size:18px;line-height:24px">${summary}</h2>
  <p style="margin:0 0 14px;font-size:14px;font-weight:bold;color:#303030">${escapeHtml(attentionSummary)}</p>
  ${warning ? `<p style="margin:0 0 16px;padding:10px 12px;background:#fff5dc;color:#704000;border-left:3px solid #a96300;font-size:13px;line-height:20px"><strong>Bank sync incomplete.</strong> Check Accounts in Budget Explorer for details.</p>` : ""}
  ${rows.length ? `<p style="margin:0 0 10px;font-size:12px;line-height:17px;color:#666">Tap a category to review or change it.</p>` : ""}
  ${sections.join("")}
  ${overflow ? `<p style="margin:0 0 12px;color:#53647a;font-size:13px;line-height:20px">${escapeHtml(overflow)}</p>` : ""}
  <a href="${APP_URL}" style="display:inline-block;margin-top:6px;padding:12px 16px;background:#202020;color:#ffffff;border-radius:5px;font-weight:bold;font-size:14px;line-height:20px;text-decoration:none">Open transactions</a>
</td></tr>
</table>
</td></tr>
</table>
</body></html>`,
  };
}

export async function sendDailyDigest(env, now, { syncOk = true, sendWhenEmpty = false } = {}) {
  const from = env.BUDGET_DIGEST_FROM;
  const to = [...new Set((env.BUDGET_DIGEST_TO ?? "").split(",").map((address) => address.trim()).filter(Boolean))];
  if (!from && !to.length) return { status: "disabled" };
  if (!from || !to.length || !env.DIGEST_EMAIL || !env.DB) {
    throw new Error("The daily digest needs its sender, recipients, email binding and database.");
  }

  const day = easternDay.format(now);
  const lock = crypto.randomUUID();
  let acquired;
  try {
    acquired = await env.DB.prepare(`UPDATE daily_digest
      SET lock_token = ?, lock_until = ?, initial_since = COALESCE(initial_since, ?)
      WHERE id = ? AND (last_sent_day IS NULL OR last_sent_day < ?)
        AND (lock_until IS NULL OR lock_until <= ?)
      RETURNING initial_since, transaction_cursor`)
      .bind(lock, now + HOUR, new Date(now - 24 * HOUR).toISOString(), STATE_ID, day, now).first();
  } catch (error) {
    if (!/no such table: daily_digest/i.test(error.message)) throw error;
    throw Object.assign(new Error("Apply migration 0014_daily_digest.sql before enabling daily email."), {
      code: "DIGEST_MIGRATION_REQUIRED",
    });
  }
  if (!acquired) return { status: "already_running_or_sent" };

  let accepted = false;
  try {
    // A row ID is assigned by SQLite when the insert happens. Bank dates can be
    // much older, and a concurrent sync can prepare a timestamp before it commits.
    // The ledger retains its rows, including archived and superseded transactions.
    const { upper } = await env.DB.prepare("SELECT COALESCE(MAX(rowid), 0) AS upper FROM transactions").first();
    const fromTime = acquired.transaction_cursor === null ? acquired.initial_since : null;
    // Pending charges are visible when new, but are not outstanding review items.
    // Ignore stale flags on manual filings, just like the website review queue.
    // Keep a separate limit for new and outstanding rows so reminders never crowd
    // new charges out of the digest. Receipt matching is evidence, not categorization.
    const { results: rows } = await env.DB.prepare(`WITH eligible AS (
      SELECT t.rowid AS row_id, t.transaction_id, t.date, t.amount, t.iso_currency,
        t.name, t.merchant_name, t.category, t.income_source, t.category_source, t.flagged,
        t.pending, t.pending_transaction_id, a.institution, a.subtype AS account_subtype,
        CASE WHEN t.rowid > ? AND (? IS NULL OR t.created_at >= ?) THEN 1 ELSE 0 END AS is_new,
        CASE WHEN COALESCE(t.pending, 0) = 0 AND (
          TRIM(COALESCE(t.category, '')) = '' OR
          (COALESCE(t.flagged, 0) = 1 AND COALESCE(t.category_source, '') <> 'user')
        ) THEN 1 ELSE 0 END AS needs_attention,
        (SELECT m.status FROM receipt_matches m
          JOIN receipt_messages r ON r.id = m.receipt_id
          WHERE m.transaction_id = t.transaction_id AND COALESCE(r.dismissed, 0) = 0
            AND m.status IN ('accepted', 'suggested', 'ambiguous')
          ORDER BY CASE m.status WHEN 'accepted' THEN 1 WHEN 'suggested' THEN 2 ELSE 3 END
          LIMIT 1) AS receipt_status
      FROM transactions t
      LEFT JOIN accounts a ON a.account_id = t.account_id
      WHERE t.rowid <= ?
        AND t.removed = 0 AND t.replaced_by IS NULL AND t.archived = 0
        AND COALESCE(a.status, 'active') NOT IN ('hidden', 'merged', 'deleted')
    ), selected AS (
      SELECT *, SUM(is_new) OVER () AS new_total,
        SUM(1 - is_new) OVER () AS outstanding_total,
        SUM(needs_attention) OVER () AS attention_total,
        ROW_NUMBER() OVER (PARTITION BY is_new ORDER BY needs_attention DESC, row_id DESC) AS position
      FROM eligible WHERE is_new = 1 OR needs_attention = 1
    )
    SELECT * FROM selected WHERE position <= ?
    ORDER BY needs_attention DESC, is_new DESC, row_id DESC`)
      .bind(acquired.transaction_cursor ?? 0, fromTime, fromTime, upper, MAX_ROWS).all();

    let messageId = null;
    if (rows.length || !syncOk || sendWhenEmpty) {
      const response = await env.DIGEST_EMAIL.send({
        from: { email: from, name: "Budget Explorer" },
        to,
        ...formatDigest(day, rows, syncOk),
      });
      accepted = true;
      messageId = response.messageId;
    }

    const { meta } = await env.DB.prepare(`UPDATE daily_digest SET transaction_cursor = ?,
        last_sent_day = COALESCE(?, last_sent_day),
        last_message_id = COALESCE(?, last_message_id), lock_token = NULL, lock_until = NULL
      WHERE id = ? AND lock_token = ?`)
      .bind(upper, accepted ? day : null, messageId, STATE_ID, lock).run();
    if (meta.changes !== 1) throw new Error("The daily digest could not save its progress.");
    return { status: accepted ? "accepted" : "empty", count: rows[0]?.new_total ?? 0, messageId };
  } catch (error) {
    if (!accepted) {
      await env.DB.prepare("UPDATE daily_digest SET lock_token = NULL, lock_until = NULL WHERE id = ? AND lock_token = ?")
        .bind(STATE_ID, lock).run();
    }
    throw error;
  }
}
