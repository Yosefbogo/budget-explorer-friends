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
    pending = 0, removed = 0, archived = 0, replacedBy = null, pendingId = null, category = null,
  } = fields;
  await env.DB.prepare(`INSERT INTO transactions
    (transaction_id, account_id, date, amount, iso_currency, name, pending, removed,
     archived, replaced_by, pending_transaction_id, category, created_at, updated_at)
    VALUES (?, ?, '2026-12-01', ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, 'test')`)
    .bind(id, account, amount, name, pending, removed, archived, replacedBy, pendingId, category,
      new Date(timestamp).toISOString()).run();
}

test("first digest includes only recent visible rows and safely renders bank text", async () => {
  const { env, messages } = setup();
  await env.DB.exec(`INSERT INTO accounts (account_id, item_id, institution, subtype, status) VALUES
    ('visible', 'bank', 'Test Bank', 'checking', 'missing'),
    ('hidden', 'bank', 'Test Bank', 'checking', 'hidden')`);
  await add(env, "historical", { timestamp: NOW - DAY - 1 });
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
  assert.match(email.html, /Groceries · <span[^>]*>Pending<\/span>/);
  assert.match(email.html, /href="https:\/\/budget-explorer\.example\.workers\.dev\/transactions"[^>]*>Open transactions<\/a>/);
  assert.doesNotMatch(email.text, /historical|hidden row|archived row|removed row|replaced row/);

  await add(env, "insert landed late", { timestamp: NOW - DAY - 1 });
  assert.equal((await sendDailyDigest(env, NOW + 1)).status, "already_running_or_sent");
  assert.equal((await sendDailyDigest(env, NOW + DAY)).count, 1);
  assert.match(messages[1].text, /insert landed late/);
  assert.doesNotMatch(messages[1].text, /pending row/);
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
