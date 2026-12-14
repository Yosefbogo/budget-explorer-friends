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

function formatDigest(day, rows, syncOk) {
  const count = rows[0]?.total ?? 0;
  const summary = count === 0 ? "No new transactions" : `${count} new transaction${count === 1 ? "" : "s"}`;
  const dayLabel = dateLabel(day, digestDate);
  const warning = syncOk ? "" : "The bank refresh was incomplete. Check Accounts in Budget Explorer for details.";
  const overflow = count > rows.length ? `Showing the latest ${rows.length}. Open Budget Explorer to see all transactions.` : "";
  const transactions = rows.map((row) => ({
    title: clean(row.merchant_name) || clean(row.name) || "Unknown merchant",
    amount: formatAmount(row.amount, row.iso_currency),
    details: [
      dateLabel(clean(row.date), transactionDate),
      [clean(row.institution), clean(row.account_subtype)].filter(Boolean).join(" "),
    ].filter(Boolean).join(" · "),
    category: clean(row.category) || "Uncategorized",
    status: row.pending ? "Pending" : row.pending_transaction_id ? "Posted from pending" : "",
  }));
  const lines = transactions.map(({ title, amount, details, category, status }) => {
    const money = [amount.value, amount.direction].filter(Boolean).join(" ");
    return `${title} — ${money} (${[details, category, status].filter(Boolean).join(" · ")})`;
  });
  const transactionRows = transactions.map(({ title, amount, details, category, status }) => {
    const amountColor = amount.direction === "in" ? "#086650" : "#17253a";
    const statusColor = status === "Pending" ? "#874600" : "#466078";
    const statusLabel = status ? ` · <span style="color:${statusColor};font-weight:bold">${status}</span>` : "";
    const direction = amount.direction ? `<div class="detail">Money ${amount.direction}</div>` : "";
    return `<tr>
      <td class="transaction" valign="top">
        <div class="merchant">${escapeHtml(title)}</div>
        <div class="detail">${escapeHtml(details)}</div>
        <div class="category">${escapeHtml(category)}${statusLabel}</div>
      </td>
      <td class="transaction amount" align="right" valign="top">
        <strong style="color:${amountColor}">${escapeHtml(amount.value.replace(/^USD\s+/, "$"))}</strong>
        ${direction}
      </td>
    </tr>`;
  });
  return {
    subject: `Budget Explorer daily digest — ${day}`,
    text: [`Budget Explorer daily digest\n${dayLabel}`, summary, warning, lines.join("\n"), overflow, `Open Budget Explorer: ${APP_URL}`]
      .filter(Boolean).join("\n\n"),
    html: `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Budget Explorer daily digest</title>
<style>
  .transaction { padding: 14px 0; border-top: 1px solid #e1e7ef; }
  .merchant { font-size: 15px; font-weight: bold; line-height: 21px; overflow-wrap: anywhere; word-break: break-word; }
  .detail { padding-top: 3px; color: #53647a; font-size: 12px; line-height: 17px; overflow-wrap: anywhere; word-break: break-word; }
  .category { padding-top: 3px; color: #374963; font-size: 12px; line-height: 17px; overflow-wrap: anywhere; word-break: break-word; }
  .amount { width: 30%; padding-left: 10px; font-size: 15px; line-height: 21px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; word-break: break-word; }
</style>
</head><body style="margin:0;background:#f0f3f7">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f0f3f7">
<tr><td align="center" style="padding:16px 8px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;color:#17253a;text-align:left;font-family:Arial,Helvetica,sans-serif">
<tr><td style="padding:22px 20px;background:#142239;color:#ffffff">
  <div style="font-size:13px;line-height:18px;color:#d4e4f3">Budget Explorer</div>
  <h1 style="margin:4px 0 6px;font-size:29px;line-height:34px">Daily digest</h1>
  <div style="font-size:14px;line-height:20px;color:#d4e4f3">${escapeHtml(dayLabel)}</div>
</td></tr>
<tr><td style="padding:20px">
  <h2 style="margin:0 0 14px;font-size:18px;line-height:24px">${summary}</h2>
  ${warning ? `<p style="margin:0 0 16px;padding:10px 12px;background:#fff5dc;color:#704000;border-left:3px solid #a96300;font-size:13px;line-height:20px"><strong>Bank sync incomplete.</strong> Check Accounts in Budget Explorer for details.</p>` : ""}
  ${transactionRows.length ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="table-layout:fixed">${transactionRows.join("")}</table>` : ""}
  ${overflow ? `<p style="margin:0 0 12px;color:#53647a;font-size:13px;line-height:20px">${escapeHtml(overflow)}</p>` : ""}
  <a href="${APP_URL}" style="display:inline-block;margin-top:6px;padding:12px 16px;background:#142239;color:#ffffff;border-radius:5px;font-weight:bold;font-size:14px;line-height:20px;text-decoration:none">Open transactions</a>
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
    const { results: rows } = await env.DB.prepare(`SELECT
        t.date, t.amount, t.iso_currency, t.name, t.merchant_name, t.category,
        t.pending, t.pending_transaction_id, a.institution, a.subtype AS account_subtype,
        COUNT(*) OVER () AS total
      FROM transactions t
      LEFT JOIN accounts a ON a.account_id = t.account_id
      WHERE t.rowid > ? AND t.rowid <= ?
        AND (? IS NULL OR t.created_at >= ?)
        AND t.removed = 0 AND t.replaced_by IS NULL AND t.archived = 0
        AND COALESCE(a.status, 'active') NOT IN ('hidden', 'merged', 'deleted')
      ORDER BY t.rowid DESC
      LIMIT ?`)
      .bind(acquired.transaction_cursor ?? 0, upper, fromTime, fromTime, MAX_ROWS).all();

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
    return { status: accepted ? "accepted" : "empty", count: rows[0]?.total ?? 0, messageId };
  } catch (error) {
    if (!accepted) {
      await env.DB.prepare("UPDATE daily_digest SET lock_token = NULL, lock_until = NULL WHERE id = ? AND lock_token = ?")
        .bind(STATE_ID, lock).run();
    }
    throw error;
  }
}
