-- Trip Mode: a card charge typed in on the phone, matched to the bank's row when it syncs.
-- Apply by hand with the owner's OK, after a Time Travel bookmark (docs/DATABASE.md).
-- Neither Worker applies this file, and neither ci_deploy.sh does.
-- Additive only: two nullable columns, two new tables and one new account row.
-- No existing row is changed or removed.
--
--   transactions.trip_title  the name he typed for a trip charge. Plaid rewrites name and
--                            merchant_name on every sync, so a matched bank row shows this
--                            instead when it is set.
--   transactions.trip_card   on a typed card charge: the account_id of the card he picked
--                            (NULL = any card). Matching prefers that card's rows.
--   trip_card_matches        one typed card charge <-> one bank row. before_json keeps the bank
--                            row's own category, note and trip fields from before the match, so
--                            Unlink puts them back exactly.
--   manual:trip-card         the account typed card charges sit on until they match. Closed like
--                            the two cash wallets, so net worth never counts it.
-- A matched typed charge is archived (archive_reason 'trip-matched', replaced_by = bank id), so
-- every total counts the bank row once and the typed row never.

ALTER TABLE transactions ADD COLUMN trip_title TEXT;
ALTER TABLE transactions ADD COLUMN trip_card TEXT;

CREATE TABLE IF NOT EXISTS trip_card_matches (
  manual_id TEXT PRIMARY KEY,
  bank_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('auto', 'manual')),
  score REAL,
  matched_at TEXT NOT NULL,
  before_json TEXT
);

-- A pair he unlinked or said "not this one" to, so the automatic matcher never pairs it again.
--   kind 'card': left_id = typed card charge id; kind 'atm': left_id = trip_cash_funding.id.
CREATE TABLE IF NOT EXISTS trip_match_rejects (
  kind TEXT NOT NULL CHECK (kind IN ('card', 'atm')),
  left_id TEXT NOT NULL,
  bank_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, left_id, bank_id)
);

INSERT OR IGNORE INTO accounts
  (account_id, item_id, name, type, subtype, mask, institution, status, first_seen_at, last_seen_at)
VALUES
  ('manual:trip-card', 'manual', 'Card (waiting for bank)', 'credit', 'credit card', NULL, 'Card', 'closed',
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'));
