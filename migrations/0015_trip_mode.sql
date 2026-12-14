-- Trip Mode (budget-explorer /budget/trip): cash spending typed in on the phone.
-- Applied by hand (owner approved 2026-12-07). The Worker does not apply this file,
-- and scripts/ci_deploy.sh does not either.
-- Additive only: four new nullable columns and two new account rows. No existing row
-- is changed or removed.
--
--   orig_amount    the amount as typed, in orig_currency, Plaid sign (positive = money out)
--   orig_currency  'COP' or 'USD'
--   fx_rate        pesos per dollar used to turn orig_amount into amount (USD); 1 for USD
--   trip_cat       the everyday category picked on the Trip page (Food, Taxi, ...);
--                  category itself is the trip's category, so trips stay out of monthly totals
--
-- The two wallets are manual accounts (item_id 'manual', like statement imports). They
-- have no bank balance, so they are marked 'closed': net worth never counts them and
-- never flags them as missing. Their transactions still count like any other row.
--   manual:trip-cash  pesos from ATM withdrawals (top-ups are Transfers into it)
--   manual:free-cash  cash that was never part of net worth; every spend from it has a
--                     matching "Free cash used" Transfer in, so it nets to zero

ALTER TABLE transactions ADD COLUMN orig_amount REAL;
ALTER TABLE transactions ADD COLUMN orig_currency TEXT;
ALTER TABLE transactions ADD COLUMN fx_rate REAL;
ALTER TABLE transactions ADD COLUMN trip_cat TEXT;

INSERT OR IGNORE INTO accounts
  (account_id, item_id, name, type, subtype, mask, institution, status, first_seen_at, last_seen_at)
VALUES
  ('manual:trip-cash', 'manual', 'Cash (trip)', 'depository', 'cash', NULL, 'Cash', 'closed',
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  ('manual:free-cash', 'manual', 'Free cash', 'depository', 'cash', NULL, 'Cash', 'closed',
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'));
