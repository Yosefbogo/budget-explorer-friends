import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { sendDailyDigest } from "../src/daily_digest.js";
import { openTestDb } from "./d1-shim.js";

const NOW = Date.parse("2026-12-05T11:30:00Z");
const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const messages = [];
  const env = {
    DB: openTestDb(),
    BUDGET_DIGEST_FROM: "digest@example.com",
    BUDGET_DIGEST_TO: "owner@example.net",
    DIGEST_EMAIL: {
      async send(message) {
        messages.push(message);
        return { messageId: "test-message" };
      },
    },
  };
  return { env, messages };
}

async function add(env, id, fields = {}) {
  const {
    account = "visible", amount = 27.2, name = id, timestamp = NOW - 1,
    pending = 0, removed = 0, archived = 0, replacedBy = null, pendingId = null, category = null, categorySource = null, incomeSource = null, flagged = 0,
  } = fields;
  await env.DB.prepare(`INSERT INTO transactions
    (transaction_id, account_id, date, amount, iso_currency, name, pending, removed,
     archived, replaced_by, pending_transaction_id, category, category_source, income_source, flagged, created_at, updated_at)
    VALUES (?, ?, '2026-12-01', ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'test')`)
    .bind(id, account, amount, name, pending, removed, archived, replacedBy, pendingId, category, categorySource, incomeSource, flagged,
      new Date(timestamp).toISOString()).run();
}

test("first digest includes only recent visible rows and safely renders bank text", async () => {
  const { env, messages } = setup();
  await env.DB.exec(`INSERT INTO accounts (account_id, item_id, institution, subtype, status) VALUES
    ('visible', 'bank', 'Test Bank', 'checking', 'missing'),
    ('hidden', 'bank', 'Test Bank', 'checking', 'hidden')`);
  await add(env, "historical", { timestamp: NOW - DAY - 1, category: "Groceries", categorySource: "user" });
  await add(env, "hidden row", { account: "hidden" });
  await add(env, "archived row", { archived: 1 });
  await add(env, "removed row", { removed: 1 });
  await add(env, "replaced row", { replacedBy: "posted row" });
  await add(env, "posted row", { name: "<img src=x> Café & Co.", amount: -12, pendingId: "replaced row" });
  await add(env, "pending row", { pending: 1, category: "Groceries" });
  const result = await sendDailyDigest(env, NOW);
  assert.deepEqual(result, { status: "accepted", count: 2, messageId: "test-message" });
  const [email] = messages;
  assert.deepEqual(email.to, [env.BUDGET_DIGEST_TO]);
  assert.match(email.subject, /2026-12-05$/);
  assert.match(email.text, /Saturday, December 5, 2026\n\n2 new transactions/);
  assert.match(email.text, /USD\s+12\.00 in.*Posted from pending/);
  assert.match(email.text, /USD\s+27\.20 out.*Test Bank.*Groceries.*Pending/);
  assert.match(email.html, /&lt;img src=x&gt; Café &amp; Co\./);
  assert.match(email.html, /<h1[^>]*>Daily digest<\/h1>/);
  assert.match(email.html, /\$27\.20<\/strong>\s*<div class="detail">Money out<\/div>/);
  assert.match(email.html, /\$12\.00<\/strong>\s*<div class="detail">Money in<\/div>/);
  assert.match(email.html, /Dec 1, 2026 · Test Bank checking/);
  assert.match(email.html, /class="category"[^>]*>Groceries<\/a>/);
  assert.match(email.html, /Source unknown · Pending/);
  assert.match(email.html, /href="https:\/\/budget-explorer\.example\.workers\.dev\/transactions"[^>]*>Open transactions<\/a>/);
  assert.doesNotMatch(email.text, /historical|hidden row|archived row|removed row|replaced row/);

  await add(env, "insert landed late", { timestamp: NOW - DAY - 1 });
  assert.equal((await sendDailyDigest(env, NOW + 1)).status, "already_running_or_sent");
  assert.equal((await sendDailyDigest(env, NOW + DAY)).count, 1);
  assert.match(messages[1].text, /insert landed late/);
  assert.doesNotMatch(messages[1].text, /pending row/);
  assert.match(messages[1].text, /1 outstanding from earlier days/);
});

test("a provider failure preserves the original first-run window across days", async () => {
  const { env, messages } = setup();
  await add(env, "retained after failure", { timestamp: NOW - DAY + 1 });
  const binding = env.DIGEST_EMAIL;
  env.DIGEST_EMAIL = { async send() { throw new Error("provider failed"); } };
  await assert.rejects(sendDailyDigest(env, NOW), /provider failed/);
  env.DIGEST_EMAIL = binding;
  assert.equal((await sendDailyDigest(env, NOW + DAY)).count, 1);
  assert.match(messages[0].text, /retained after failure/);
});

test("one scheduled digest goes to every configured recipient, once", async () => {
  const { env, messages } = setup();
  env.BUDGET_DIGEST_TO = "owner@example.net, partner@example.net, owner@example.net, ";
  await add(env, "household transaction");
  assert.equal((await sendDailyDigest(env, NOW)).status, "accepted");
  assert.equal((await sendDailyDigest(env, NOW + 1)).status, "already_running_or_sent");
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].to, ["owner@example.net", "partner@example.net"]);
});

test("overlapping runs share one email send and an empty healthy day stays quiet", async () => {
  const { env, messages } = setup();
  assert.equal((await sendDailyDigest(env, NOW)).status, "empty");
  assert.equal(messages.length, 0);
  const results = await Promise.all([
    sendDailyDigest(env, NOW + DAY, { syncOk: false }),
    sendDailyDigest(env, NOW + DAY, { syncOk: false }),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), ["accepted", "already_running_or_sent"]);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /bank refresh was incomplete/i);
  assert.match(messages[0].html, /No new transactions/);
  assert.match(messages[0].html, /<strong>Bank sync incomplete\.<\/strong>/);
});

test("a digest-only scheduled run sends without refreshing the bank", async () => {
  const { env, messages } = setup();
  const now = Date.now();
  await add(env, "scheduled delivery", { timestamp: now });
  let work;
  await worker.scheduled({ cron: "*/2 * * * *", scheduledTime: now }, env, {
    waitUntil(promise) { work = promise; },
  });
  await work;
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /scheduled delivery/);
  assert.doesNotMatch(messages[0].text, /bank refresh was incomplete/i);
});

test("outstanding posted rows recur until resolved; provenance and receipt status are independent", async () => {
  const { env, messages } = setup();
  await add(env, "old-unfiled", { timestamp: NOW - 5 * DAY });
  await add(env, "ai-needs-review", { category: "Dining", categorySource: "ai", flagged: 1 });
  await add(env, "rule-filed", { category: "Groceries", categorySource: "rule" });
  await add(env, "ai-filed", { category: "Dining", categorySource: "ai" });
  await add(env, "manual-filed", { category: "Rent", categorySource: "user", flagged: 1 });
  await add(env, "legacy-filed", { category: "Rent" });
  await add(env, "old-pending", { timestamp: NOW - 5 * DAY, pending: 1 });
  await add(env, "new-pending", { pending: 1 });
  await add(env, "special?id&x=<bad>", { category: "Rent", categorySource: "user" });
  await env.DB.exec(`INSERT INTO receipt_messages (id, received_at, msg_hash, parse_status, created_at, dismissed)
      VALUES (1,'test','one','parsed','test',0), (2,'test','two','parsed','test',0), (3,'test','three','parsed','test',1),
        (4,'test','four','parsed','test',0), (5,'test','five','parsed','test',0);
    INSERT INTO receipt_matches (receipt_id, transaction_id, status, created_at)
      VALUES (1,'rule-filed','suggested','test'),(2,'manual-filed','accepted','test'),
        (3,'ai-filed','accepted','test'),(4,'ai-needs-review','ambiguous','test'),
        (5,'legacy-filed','rejected','test');`);
  assert.equal((await sendDailyDigest(env, NOW)).count, 7);
  const first = messages[0];
  assert.match(first.text, /2 need attention · 1 outstanding/);
  assert.ok(first.text.indexOf("Needs attention") < first.text.indexOf("Automatically categorized"));
  assert.match(first.text, /ai-needs-review[^\n]*Dining · AI · Ambiguous receipt match/);
  assert.match(first.text, /rule-filed[^\n]*Groceries · Rule · Email receipt match suggested/);
  assert.match(first.text, /manual-filed[^\n]*Rent · Manual · Receipt match confirmed/);
  assert.match(first.text, /ai-filed[^\n]*Dining · AI\)/);
  assert.match(first.text, /legacy-filed[^\n]*Rent · Source unknown\)/);
  assert.doesNotMatch(first.text, /old-pending/);
  assert.match(first.html, /transaction_id=special%3Fid%26x%3D%3Cbad%3E/);
  // No current-day insert: unresolved items alone must send a reminder.
  assert.equal((await sendDailyDigest(env, NOW + DAY)).count, 0);
  assert.match(messages[1].text, /2 outstanding from earlier days/);
  assert.doesNotMatch(messages[1].text, /rule-filed|manual-filed|new-pending/);
  await env.DB.exec("UPDATE transactions SET category='Groceries',category_source='user',flagged=0 WHERE transaction_id IN ('old-unfiled','ai-needs-review')");
  assert.equal((await sendDailyDigest(env, NOW + 2 * DAY)).status, "empty");
  assert.equal(messages.length, 2);
});

test("outstanding row limit does not crowd new rows out, and overflow counts are accurate", async () => {
  const { env, messages } = setup();
  for (let i = 0; i < 101; i++) await add(env, "outstanding-" + i, { timestamp: NOW - 5 * DAY });
  await add(env, "new-rule", { category: "Groceries", categorySource: "rule" });
  assert.equal((await sendDailyDigest(env, NOW)).count, 1);
  assert.match(messages[0].text, /101 outstanding from earlier days/);
  assert.match(messages[0].text, /Showing 101 of 102 transactions/);
  assert.match(messages[0].text, /new-rule/);
});


test("merchant comes first, category remains prominent and clickable, and income sources are shown", async () => {
  const { env, messages } = setup();
  await add(env, "deposit", { name: "Remote deposit", amount: -100, category: "Income", categorySource: "rule", incomeSource: "Employer & Co" });
  await sendDailyDigest(env, NOW);
  const email = messages[0];
  assert.match(email.html, /class="category" href="https:\/\/budget-explorer\.example\.workers\.dev\/transactions\?transaction_id=deposit"[^>]*font-size:19px[^>]*font-weight:700[^>]*>Income<\/a>/);
  assert.match(email.html, /class="category"[^>]*color:#2457a6[^>]*text-decoration:none[^>]*>Income<\/a>/);
  const merchantIndex = email.html.indexOf(">Remote deposit</div>");
  const categoryIndex = email.html.indexOf(">Income</a>");
  assert.ok(merchantIndex >= 0 && categoryIndex > merchantIndex);
  assert.match(email.html, /class="income-source"[^>]*>Employer &amp; Co<\/div>/);
  assert.match(email.text, /Income · Employer & Co · Rule/);
});
