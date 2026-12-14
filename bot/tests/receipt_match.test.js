import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { chooseMatches, amountMatches, inDateWindow, tokenSimilarity, matchReceipts, setMatchStatus } from "../src/receipt_match.js";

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

describe("amount and window", () => {
  it("requires the same absolute amount and the sign when direction is known", () => {
    assert.equal(amountMatches(100, -100, "in"), true);
    assert.equal(amountMatches(100, 100, "in"), false);
    assert.equal(amountMatches(100, 100, "out"), true);
    assert.equal(amountMatches(100, -100, "out"), false);
    assert.equal(amountMatches(100, 100, ""), true);
    assert.equal(amountMatches(100, -100, ""), true);
    assert.equal(amountMatches(100, 99.5, ""), false);
  });

  it("accepts dates from two days before through five days after", () => {
    assert.equal(inDateWindow("2026-11-24", "2026-11-26"), true);
    assert.equal(inDateWindow("2026-11-26", "2026-11-26"), true);
    assert.equal(inDateWindow("2026-12-01", "2026-11-26"), true);
    assert.equal(inDateWindow("2026-11-23", "2026-11-26"), false);
    assert.equal(inDateWindow("2026-12-02", "2026-11-26"), false);
  });
});

describe("chooseMatches", () => {
  const rec = (id, extra = {}) => ({ id, amount: 100, txn_date: "2026-11-12", merchant: "Alex Rivera", counterparty: "Alex Rivera", memo: "rent share", direction: "in", parse_status: "ok", ...extra });
  const txn = (id, extra = {}) => ({ transaction_id: id, date: "2026-11-12", amount: -100, name: extra.name || "Zelle payment from Alex Rivera 123", merchant_name: extra.merchant_name || "Alex Rivera", removed: 0, ...extra });

  it("suggests a unique amount-and-date match", () => {
    const out = chooseMatches([rec(3)], [txn("tx-100")]);
    assert.equal(out.length, 1);
    assert.equal(out[0].transaction_id, "tx-100");
    assert.equal(out[0].status, "suggested");
    assert.ok(out[0].score > 0);
  });

  it("marks same-score amount matches as ambiguous", () => {
    const out = chooseMatches(
      [rec(3, { merchant: "Zelle", counterparty: "" })],
      [
        txn("tx-a", { name: "Zelle payment from Pat 1", merchant_name: "Pat" }),
        txn("tx-b", { name: "Zelle payment from Sam 2", merchant_name: "Sam" }),
      ]
    );
    assert.equal(out.length, 2);
    assert.ok(out.every((r) => r.status === "ambiguous"));
    assert.deepEqual(out.map((r) => r.transaction_id).sort(), ["tx-a", "tx-b"]);
  });

  it("ignores a transaction outside the date window", () => {
    const out = chooseMatches([rec(3)], [txn("tx-old", { date: "2026-10-01" }), txn("tx-far", { date: "2026-11-20" })]);
    assert.equal(out.length, 0);
  });

  it("uses merchant tokens as a tiebreak when one name is clearly better", () => {
    const out = chooseMatches(
      [rec(3)],
      [
        txn("tx-other", { name: "Zelle payment from Jordan Lee", merchant_name: "Jordan Lee" }),
        txn("tx-alex", { name: "Zelle payment from Alex Rivera", merchant_name: "Alex Rivera" }),
      ]
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].transaction_id, "tx-alex");
    assert.equal(out[0].status, "suggested");
  });

  it("does not rematch an already accepted pair or a rejected pair", () => {
    const out = chooseMatches(
      [rec(3)],
      [txn("tx-100")],
      { acceptedReceipts: new Set([3]), acceptedTx: new Set(["tx-100"]), rejectedPairs: new Set() }
    );
    assert.equal(out.length, 0);
    const skipped = chooseMatches(
      [rec(3)],
      [txn("tx-100")],
      { acceptedReceipts: new Set(), acceptedTx: new Set(), rejectedPairs: new Set(["3::tx-100"]) }
    );
    assert.equal(skipped.length, 0);
  });
});

describe("matchReceipts writes", () => {
  it("stores suggested matches and never writes a category", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE receipt_messages (
        id INTEGER PRIMARY KEY, received_at TEXT, from_addr TEXT, subject TEXT,
        amount REAL, txn_date TEXT, merchant TEXT, memo TEXT, currency TEXT,
        msg_hash TEXT, parse_status TEXT, created_at TEXT, direction TEXT, counterparty TEXT
      );
      CREATE TABLE receipt_matches (
        id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id INTEGER NOT NULL, transaction_id TEXT NOT NULL,
        score REAL, status TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(receipt_id, transaction_id)
      );
      CREATE TABLE transactions (
        transaction_id TEXT PRIMARY KEY, date TEXT, amount REAL, name TEXT, merchant_name TEXT,
        category TEXT, removed INTEGER DEFAULT 0
      );
      CREATE TABLE data_version (id INTEGER PRIMARY KEY, version INTEGER);
      INSERT INTO data_version VALUES (1, 10);
      INSERT INTO receipt_messages (id, amount, txn_date, merchant, counterparty, memo, direction, parse_status)
        VALUES (3, 100, '2026-11-12', 'Alex Rivera', 'Alex Rivera', 'rent share', 'in', 'ok');
      INSERT INTO transactions VALUES ('tx-100', '2026-11-12', -100, 'Zelle payment from Alex Rivera', 'Alex Rivera', 'Annual Card Fees', 0);
    `);
    const env = { DB: wrapDb(sqlite) };
    const result = await matchReceipts(env);
    assert.equal(result.matched, 1);
    const row = sqlite.prepare("SELECT receipt_id, transaction_id, status, score FROM receipt_matches").get();
    assert.equal(row.status, "suggested");
    assert.equal(row.transaction_id, "tx-100");
    assert.equal(sqlite.prepare("SELECT category FROM transactions").get().category, "Annual Card Fees");
    assert.equal(sqlite.prepare("SELECT version FROM data_version").get().version, 11);
    const accepted = await setMatchStatus(env, { receipt_id: 3, transaction_id: "tx-100", status: "accepted" });
    assert.equal(accepted.ok, true);
    assert.equal(sqlite.prepare("SELECT status FROM receipt_matches").get().status, "accepted");
    assert.equal(sqlite.prepare("SELECT category FROM transactions").get().category, "Annual Card Fees");
  });
});

describe("similarity helper", () => {
  it("scores overlapping name tokens", () => {
    assert.ok(tokenSimilarity("Alex Rivera", "Zelle payment from Alex Rivera 315") > 0.3);
  });
});
