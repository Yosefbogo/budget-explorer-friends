// "Do it automatically" for income (the Details button and the offer on Income) saves an
// ordinary rule: bank text prefix, amount_min = amount_max = the deposit (Plaid's sign, so
// negative), category Income, an income source. This checks that budget-bot files exactly
// those deposits with that rule, and nothing else. Made-up rows only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyRulesToUncategorized } from "../src/index.js";
import { openTestDb } from "./d1-shim.js";

test("an exact-amount deposit rule files only that deposit, with its source", async () => {
  const DB = openTestDb();
  await DB.exec(`INSERT INTO rules (field, match_type, pattern, category, amount_min, amount_max, income_source, created_at, updated_at) VALUES
    ('name', 'prefix', 'REMOTE ONLINE DEPOSIT', 'Income', -1834.27, -1834.27, 'Demo School', 'x', 'x')`);
  await DB.exec(`INSERT INTO transactions (transaction_id, account_id, date, amount, name, pending, created_at, updated_at) VALUES
    ('d-match', 'acc', '2026-12-01', -1834.27, 'REMOTE ONLINE DEPOSIT # 3', 0, 'x', 'x'),
    ('d-cent', 'acc', '2026-12-01', -1834.28, 'REMOTE ONLINE DEPOSIT # 4', 0, 'x', 'x'),
    ('d-out', 'acc', '2026-12-01', 1834.27, 'REMOTE ONLINE DEPOSIT # 5', 0, 'x', 'x'),
    ('d-other', 'acc', '2026-12-01', -1834.27, 'ZELLE FROM SOMEONE', 0, 'x', 'x'),
    ('d-pending', 'acc', '2026-12-02', -1834.27, 'REMOTE ONLINE DEPOSIT # 6', 1, 'x', 'x')`);
  await applyRulesToUncategorized({ DB });
  const rows = (await DB.prepare("SELECT transaction_id, category, category_source, income_source FROM transactions ORDER BY transaction_id").all()).results;
  const byId = Object.fromEntries(rows.map((r) => [r.transaction_id, r]));
  assert.deepEqual(byId["d-match"], { transaction_id: "d-match", category: "Income", category_source: "rule", income_source: "Demo School" });
  assert.deepEqual(byId["d-pending"], { ...byId["d-match"], transaction_id: "d-pending" });
  for (const id of ["d-cent", "d-out", "d-other"]) assert.equal(byId[id].category, null, id);
});
