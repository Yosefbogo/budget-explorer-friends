-- Trip Mode, the rest of the roadmap (budget-explorer /budget/trip).
-- Applied by hand (owner approved 2026-12-07). The Worker does not apply this file,
-- and scripts/ci_deploy.sh does not either.
-- Additive only: two nullable columns and two new tables. No existing row is changed.
--
--   transactions.trip_test  1 = an entry made in the Trip page's Test mode. Test entries are
--                           saved archived (archive_reason 'trip-test'), so every total, list,
--                           digest and summary already leaves them out. They can be deleted.
--   transactions.trip_days  a cost that covers several days (a hotel for 3 nights = 3); the
--                           trip dashboard spreads it evenly over those days.
--   trip_atm_links          a bank ATM row the owner marked as Transfer from the Trip page, with
--                           its category before, so "Undo" can put it back exactly.
--   fx_rates                the daily dollar-to-peso rate from a free public feed, cached here.

ALTER TABLE transactions ADD COLUMN trip_test INTEGER;
ALTER TABLE transactions ADD COLUMN trip_days INTEGER;

CREATE TABLE IF NOT EXISTS trip_atm_links (
  transaction_id TEXT PRIMARY KEY,
  before_category TEXT,
  before_source TEXT,
  before_flagged INTEGER,
  linked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fx_rates (
  day TEXT NOT NULL,
  base TEXT NOT NULL,
  quote TEXT NOT NULL,
  rate REAL NOT NULL,
  source TEXT,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (day, base, quote)
);
