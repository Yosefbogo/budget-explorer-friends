-- Apply by hand to budget-db. The Worker does not apply migrations.
-- Keep the date of the manual order so it doesn't follow a transaction if a sync changes its date.
ALTER TABLE transactions ADD COLUMN day_order INTEGER;
ALTER TABLE transactions ADD COLUMN day_order_date TEXT;
