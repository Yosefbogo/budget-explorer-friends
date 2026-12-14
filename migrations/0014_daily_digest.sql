-- Keep delivery progress separate from the bank ledger.
CREATE TABLE IF NOT EXISTS daily_digest (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  initial_since TEXT,
  transaction_cursor INTEGER,
  last_sent_day TEXT,
  last_message_id TEXT,
  lock_token TEXT,
  lock_until INTEGER
);

INSERT OR IGNORE INTO daily_digest (id) VALUES (1);
