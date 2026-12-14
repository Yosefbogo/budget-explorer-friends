-- Dollar cash out and pesos received for a trip. Peso purchases stay in transactions.
CREATE TABLE IF NOT EXISTS trip_cash_funding (
  id TEXT PRIMARY KEY,
  trip TEXT NOT NULL COLLATE NOCASE,
  source TEXT NOT NULL CHECK (source IN ('exchange', 'atm', 'other')),
  date TEXT NOT NULL,
  cop INTEGER NOT NULL CHECK (cop > 0),
  usd_cents INTEGER NOT NULL CHECK (usd_cents >= 0),
  bank_id TEXT UNIQUE,
  test INTEGER NOT NULL DEFAULT 0 CHECK (test IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS trip_cash_funding_by_trip ON trip_cash_funding (trip, test, date);
