-- Receipts page "Dismiss": hide a receipt without erasing it. Additive only.
-- A dismissed receipt is left out of the Receipts list (unless "Show hidden" is on) and out
-- of matching. Undo sets dismissed back to 0.
ALTER TABLE receipt_messages ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE receipt_messages ADD COLUMN dismissed_at TEXT;
