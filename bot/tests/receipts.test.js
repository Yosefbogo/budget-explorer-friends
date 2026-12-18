import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  extractEmail,
  parseAllowlist,
  senderAllowed,
  isGmailVerifyMail,
  extractGmailVerifyLink,
  extractReceiptFields,
  parseRawEmail,
  ingestReceipt,
  handleIncomingEmail,
  reparseStoredReceipt,
  unwrapForwarded,
} from "../src/receipts.js";

const FIX = new URL("./fixtures/receipts/", import.meta.url);

function raw(name) {
  return readFileSync(new URL(name, FIX));
}

function wrapDb(sqlite) {
  return {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      const bound = (...args) => ({
        async run() {
          const info = stmt.run(...args);
          return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
        },
        async first() { return stmt.get(...args) || null; },
        async all() { return { results: stmt.all(...args) }; },
      });
      return {
        bind(...args) { return bound(...args); },
        async run() { return bound().run(); },
        async first() { return bound().first(); },
        async all() { return bound().all(); },
      };
    },
  };
}

function emptyDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE receipt_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      received_at TEXT NOT NULL,
      from_addr TEXT,
      subject TEXT,
      amount REAL,
      txn_date TEXT,
      merchant TEXT,
      memo TEXT,
      currency TEXT,
      msg_hash TEXT NOT NULL UNIQUE,
      parse_status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      direction TEXT,
      counterparty TEXT
    );
    CREATE TABLE IF NOT EXISTS receipt_matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER NOT NULL,
      transaction_id TEXT NOT NULL,
      score REAL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(receipt_id, transaction_id)
    );
  `);
  return { sqlite, DB: wrapDb(sqlite) };
}

describe("allowlist", () => {
  it("parses a comma-separated list and ignores junk", () => {
    const set = parseAllowlist(" Owner@Example.com , forwarding-noreply@google.com\nnot-an-email");
    assert.deepEqual([...set].sort(), ["forwarding-noreply@google.com", "owner@example.com"]);
  });

  it("accepts a Gmail auto-forward: the envelope is owner+caf_=...@ even though From is the bank", () => {
    const headers = new Headers({ from: "Chase <no.reply.alerts@chase.com>", "x-forwarded-for": "owner@example.com receipts@example.org" });
    const result = senderAllowed({ envelopeFrom: "owner+caf_=receipts=example.org@example.com", headerFrom: "Chase <no.reply.alerts@chase.com>", headers }, "owner@example.com");
    assert.equal(result.ok, true);
    assert.deepEqual(result.emails, ["owner@example.com"]);
  });

  it("does not trust header lines a stranger can write (spoofing)", () => {
    for (const name of ["x-forwarded-for", "reply-to", "x-original-from", "resent-from", "resent-sender", "from"]) {
      const headers = new Headers({ [name]: "Owner <owner@example.com>" });
      const result = senderAllowed({ envelopeFrom: "attacker@evil.example", headerFrom: name === "from" ? "Owner <owner@example.com>" : "x@evil.example", headers }, "owner@example.com");
      assert.equal(result.ok, false, name + " must not let mail in");
    }
    const viaGoogle = senderAllowed({ envelopeFrom: "attacker@evil.example", headers: new Headers({ "reply-to": "forwarding-noreply@google.com" }) }, "owner@example.com");
    assert.equal(viaGoogle.ok, false, "naming Google's confirmation address in a header must not let mail in");
  });

  it("drops mail that is not on the list and is not a Gmail confirmation", () => {
    const result = senderAllowed({ envelopeFrom: "spam@example.net", headerFrom: "Spam <spam@example.net>" }, "owner@example.com");
    assert.equal(result.ok, false);
  });

  it("accepts Gmail forwarding confirmation even when the allowlist is only the owner", () => {
    const result = senderAllowed({ envelopeFrom: "forwarding-noreply@google.com", headerFrom: "Gmail Team <forwarding-noreply@google.com>" }, "owner@example.com");
    assert.equal(result.ok, true);
    assert.equal(result.verifySender, true);
  });
});

describe("parsers", () => {
  const cases = [
    ["zelle_chase.eml", { kind: "zelle", amount: 42.5, merchant: /Alex Rivera/i, memo: /dinner last night/i, txn_date: "2026-11-24", parse_status: "ok", direction: "in", counterparty: /Alex Rivera/i }],
    ["zelle_bofa.eml", { kind: "zelle_bofa", amount: 18, merchant: /Sam Cohen/i, memo: /haircut/i, txn_date: "2026-11-18", parse_status: "ok", direction: "in", counterparty: /Sam Cohen/i }],
    ["venmo.eml", { kind: "venmo", amount: 15, merchant: /Jordan Lee/i, memo: /car wash/i, txn_date: "2026-11-16", parse_status: "ok", direction: "in" }],
    ["cashapp.eml", { kind: "cashapp", amount: 12, merchant: /Taylor/i, memo: /snacks/i, txn_date: "2026-11-15", parse_status: "ok", direction: "in" }],
    ["paypal.eml", { kind: "paypal", amount: 30, merchant: /Pat Morgan/i, txn_date: "2026-11-14", parse_status: "ok", direction: "in" }],
    ["amazon.eml", { kind: "amazon", amount: 9.99, merchant: /Amazon/i, memo: /USB-C cable/i, txn_date: "2026-11-13", parse_status: "ok", direction: "out" }],
    ["generic.eml", { kind: "generic", amount: 7.25, merchant: /Corner Cafe/i, txn_date: "2026-11-12", parse_status: "ok" }],
    ["zelle_chase_forwarded.eml", { kind: "zelle", amount: 100, merchant: /Alex Rivera/i, memo: /rent share/i, txn_date: "2026-11-12", parse_status: "ok", direction: "in", counterparty: /Alex Rivera/i, from_addr: /chase\.com/i }],
    ["amazon_forwarded.eml", { kind: "amazon", amount: 9.99, merchant: /Amazon/i, memo: /USB-C cable/i, txn_date: "2026-11-13", parse_status: "ok", direction: "out", from_addr: /amazon\.com/i }],
    ["toast.eml", { kind: "toast", amount: 34.8, merchant: /River Cafe/i, txn_date: "2026-11-18", parse_status: "ok", direction: "out" }],
    ["clover.eml", { kind: "clover", amount: 12.4, merchant: /Downtown Bakery/i, txn_date: "2026-11-17", parse_status: "ok", direction: "out" }],
    ["square.eml", { kind: "square", amount: 8.75, merchant: /Hilltop Market/i, txn_date: "2026-11-16", parse_status: "ok", direction: "out" }],
    ["no_amount.eml", { kind: "generic", amount: null, merchant: /Corner Cafe/i, txn_date: "2026-11-12", parse_status: "no_amount" }],
  ];

  for (const [file, want] of cases) {
    it("extracts fields from " + file, async () => {
      const email = await parseRawEmail(raw(file));
      const fields = extractReceiptFields(email);
      assert.equal(fields.kind, want.kind, file + " kind");
      assert.equal(fields.amount, want.amount, file + " amount");
      assert.match(String(fields.merchant), want.merchant, file + " merchant");
      if (want.memo) assert.match(String(fields.memo), want.memo, file + " memo");
      assert.equal(fields.txn_date, want.txn_date, file + " date");
      assert.equal(fields.parse_status, want.parse_status, file + " status");
      if (want.direction) assert.equal(fields.direction, want.direction, file + " direction");
      if (want.counterparty) assert.match(String(fields.counterparty), want.counterparty, file + " counterparty");
      if (want.from_addr) assert.match(String(fields.from_addr), want.from_addr, file + " from");
      if (want.parse_status !== "no_amount") assert.notEqual(fields.merchant, "Chase <no.reply.alerts@chase.com>", file + " must not use the forwarded From as merchant");
    });
  }

  it("stores the Gmail confirmation link and does not keep the body", async () => {
    const email = await parseRawEmail(raw("gmail_verify.eml"));
    const fields = extractReceiptFields(email);
    assert.equal(fields.parse_status, "gmail_verify");
    assert.equal(fields.memo, "https://mail.google.com/mail/vf-ABCDEFG12345");
    assert.ok(isGmailVerifyMail({ from: fields.from_addr, subject: fields.subject }));
    assert.equal(extractGmailVerifyLink("Click https://mail.google.com/mail/vf-ABCDEFG12345 now"), "https://mail.google.com/mail/vf-ABCDEFG12345");
  });
});

describe("ingest", () => {
  it("stores extracted fields and ignores a second copy of the same message", async () => {
    const { sqlite, DB } = emptyDb();
    const env = { DB, RECEIPT_SENDER_ALLOWLIST: "owner@example.com" };
    const first = await ingestReceipt(env, { raw: raw("venmo.eml"), envelopeFrom: "owner@example.com" });
    const second = await ingestReceipt(env, { raw: raw("venmo.eml"), envelopeFrom: "owner@example.com" });
    assert.equal(first.stored, true);
    assert.equal(second.stored, false);
    assert.equal(second.reason, "duplicate");
    const rows = sqlite.prepare("SELECT subject, amount, merchant, memo, parse_status, from_addr, length(msg_hash) AS hash_len FROM receipt_messages").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].amount, 15);
    assert.match(rows[0].merchant, /Jordan Lee/i);
    assert.match(rows[0].memo, /car wash/i);
    assert.equal(rows[0].parse_status, "ok");
    assert.equal(rows[0].from_addr, "venmo@venmo.com");
    assert.equal(rows[0].hash_len, 64);
    // No body column exists.
    assert.deepEqual(sqlite.prepare("PRAGMA table_info(receipt_messages)").all().map((c) => c.name).sort(), [
      "amount", "counterparty", "created_at", "currency", "direction", "from_addr", "id", "memo", "merchant", "msg_hash", "parse_status", "received_at", "subject", "txn_date",
    ]);
  });

  it("does not store mail from an unknown sender", async () => {
    const { sqlite, DB } = emptyDb();
    const env = { DB, RECEIPT_SENDER_ALLOWLIST: "someone-else@example.com" };
    const result = await ingestReceipt(env, { raw: raw("venmo.eml"), envelopeFrom: "venmo@venmo.com", headerFrom: "Venmo <venmo@venmo.com>" });
    assert.equal(result.stored, false);
    assert.equal(result.reason, "sender");
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM receipt_messages").get().n, 0);
  });

  it("handleIncomingEmail writes a row for a forwarded message", async () => {
    const { sqlite, DB } = emptyDb();
    const bytes = raw("amazon.eml");
    await handleIncomingEmail({
      from: "owner+caf_=receipts=example.org@example.com",
      to: "receipts@example.com",
      raw: bytes,
      rawSize: bytes.byteLength,
      headers: new Headers({ from: "Amazon.com <auto-confirm@amazon.com>", "x-forwarded-for": "owner@example.com" }),
    }, { DB, RECEIPT_SENDER_ALLOWLIST: "owner@example.com" });
    const row = sqlite.prepare("SELECT merchant, amount, txn_date, parse_status FROM receipt_messages").get();
    assert.equal(row.merchant, "Amazon");
    assert.equal(row.amount, 9.99);
    assert.equal(row.txn_date, "2026-11-13");
    assert.equal(row.parse_status, "ok");
  });
});

describe("helpers", () => {
  it("extracts an address from a From line", () => {
    assert.equal(extractEmail('Chase <no.reply.alerts@chase.com>'), "no.reply.alerts@chase.com");
  });

  it("unwraps a Gmail forwarded block", async () => {
    const email = await parseRawEmail(raw("zelle_chase_forwarded.eml"));
    const u = unwrapForwarded(email);
    assert.equal(u.forwarded, true);
    assert.match(u.subject, /You received money with Zelle/i);
    assert.match(String(u.from), /chase\.com/i);
    assert.equal(u.text.includes("---------- Forwarded message"), false);
  });

  it("re-parse of a stored forwarded Zelle without a body keeps the date and amount and notes the missing name", () => {
    const next = reparseStoredReceipt({
      id: 3,
      subject: "Fwd: You received money with Zelle®",
      from_addr: "owner@example.com",
      merchant: "Chase <no.reply.alerts@chase.com>",
      memo: "",
      amount: 100,
      txn_date: "2026-11-12",
      parse_status: "ok",
    });
    assert.equal(next.direction, "in");
    assert.equal(next.merchant, "Zelle");
    assert.equal(next.txn_date, "2026-11-12");
    assert.equal(next.amount, 100);
    assert.equal(next.counterparty, "");
    assert.match(String(next.reparse_note), /no-body/);
  });
});

describe("bounces", () => {
  it("names our own storage problems and stays quiet about unlisted senders", async () => {
    const { receiptBounceReason } = await import("../src/receipts.js");
    assert.match(receiptBounceReason({ stored: false, reason: "no-table" }), /receipt_messages table is missing/);
    assert.match(receiptBounceReason({ stored: false, reason: "error", error: "boom" }), /boom/);
    assert.equal(receiptBounceReason({ stored: false, reason: "sender" }), "");
    assert.equal(receiptBounceReason({ stored: false, reason: "duplicate" }), "");
    assert.equal(receiptBounceReason({ stored: true }), "");
  });
});

// 2026-12-18: a newsletter that said "win up to $500" was stored as a $500 receipt and
// suggested against a real $500 charge. Only real receipts reach the inbox now.
describe("is it a real receipt (invented emails)", () => {
  const at = "2026-12-10T19:41:00Z";
  const f = (email) => extractReceiptFields({ date: at, ...email });
  it("a product newsletter with a contest prize is not a receipt and has no amount", () => {
    const r = f({ from: "Builder <team@mail.builder.example>", subject: "What's new: an app builder under your brand",
      text: "Hi there,\nThis week, build an app as a gift and compete to win up to $500.\nUnsubscribe | Manage preferences" });
    assert.equal(r.parse_status, "not_receipt");
    assert.equal(r.amount, null);
    assert.match(r.memo, /^Not a receipt: /);
  });
  it("a sale email with prices is not a receipt", () => {
    assert.equal(f({ from: "Store <deals@store.example>", subject: "Flash sale: 40% off everything", text: "Jackets starting at $19.99. Save $50 on orders over $200." }).parse_status, "not_receipt");
  });
  it("a sign-in notice is not a receipt", () => {
    assert.equal(f({ from: "Bank <alerts@bank.example>", subject: "New sign-in to your account", text: "We noticed a new sign-in." }).parse_status, "not_receipt");
  });
  it("a payment request is not a payment", () => {
    assert.equal(f({ from: "Venmo <venmo@venmo.com>", subject: "Sam requests $12.00", text: "Sam requests $12.00 for pizza" }).parse_status, "not_receipt");
  });
  it("a cafe receipt picks the total, not subtotal or tax", () => {
    const r = f({ from: "Corner Cafe <receipts@cafe.example>", subject: "Your receipt from Corner Cafe", text: "Subtotal $11.00\nTax $0.98\nTotal $11.98\nVisa ending 4242" });
    assert.equal(r.parse_status, "ok");
    assert.equal(r.amount, 11.98);
  });
  it("an HTML-only order reads the order total from its table row and ignores the coupon line", () => {
    const r = f({ from: "Shop <orders@shop.example>", subject: "Order confirmation #12345",
      html: "<table><tr><td>Item</td><td>$40.00</td></tr><tr><td>Shipping</td><td>$5.00</td></tr><tr><td>Order total</td><td>&#36;45.00</td></tr></table><p>Get 20% off your next order over $100</p>" });
    assert.equal(r.parse_status, "ok");
    assert.equal(r.amount, 45);
  });
  it("a renewal picks the charged amount, not the upgrade price", () => {
    const r = f({ from: "Stream <billing@stream.example>", subject: "Your subscription has renewed", text: "Amount charged: $15.49\nUpgrade to Premium for only $5 more per month." });
    assert.equal(r.amount, 15.49);
  });
  it("a receipt with an unusual subject still counts when it has a total line", () => {
    assert.equal(f({ from: "Rides <noreply@rides.example>", subject: "Your Thursday evening trip", text: "Thanks for riding\nTotal $23.10" }).parse_status, "ok");
  });
  it("a stored newsletter is moved out on reparse; a stored receipt is not", () => {
    assert.equal(reparseStoredReceipt({ id: 1, subject: "What's new: an app builder under your brand", amount: 500, txn_date: "2026-12-10", merchant: "Builder", parse_status: "ok" }).parse_status, "not_receipt");
    assert.notEqual(reparseStoredReceipt({ id: 2, subject: "Your receipt from Corner Cafe", amount: 11.98, txn_date: "2026-12-10", merchant: "Corner Cafe", parse_status: "ok" }).parse_status, "not_receipt");
    assert.equal(reparseStoredReceipt({ id: 3, subject: "What's new this week", amount: 9, parse_status: "owner_kept" }).parse_status, "owner_kept");
  });
});

// 2026-12-18: what was bought goes to the AI that files the charge.
describe("item names from a receipt (invented emails)", () => {
  it("keeps item names, skips totals, tax, shipping and card lines", () => {
    const r = extractReceiptFields({ date: "2026-12-10T19:41:00Z", from: "Shop <orders@shop.example>", subject: "Order confirmation #12345",
      html: "<table><tr><td>Kids sneakers</td><td>$40.00</td></tr><tr><td>2 x Wool socks</td><td>$8.00</td></tr><tr><td>Shipping</td><td>$5.00</td></tr><tr><td>Order total</td><td>$53.00</td></tr></table><p>Visa ending 4242 charged $53.00</p>" });
    assert.equal(r.memo, "Kids sneakers, Wool socks");
  });
  it("a payment memo still wins over item lines", () => {
    const r = extractReceiptFields({ date: "2026-12-10T19:41:00Z", from: "Chase <no.reply.alerts@chase.com>", subject: "You received money with Zelle", text: "Alex Taylor sent you $25.00.\nMemo: piano lesson" });
    assert.equal(r.memo, "piano lesson");
  });
  it("long digit runs never reach the item list", () => {
    const r = extractReceiptFields({ date: "2026-12-10T19:41:00Z", from: "Cafe <r@cafe.example>", subject: "Your receipt from Cafe", text: "Gift for 123456789 $5.00\nTotal $5.00" });
    assert.ok(!/\d{4,}/.test(r.memo), r.memo);
  });
});
