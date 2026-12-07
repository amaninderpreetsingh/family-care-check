-- Site-wide caps that keep a burst of abuse inside the free tiers.
INSERT INTO config (key, value_json, note) VALUES
  ('cap.emails', '80', 'Emails the site sends per day (UTC), under Resend''s free 100. The last one is the alert to the owner.'),
  ('cap.stored_bytes', '8000000000', 'New bill photos are refused when R2 would hold more than this. The free 10 GB is for all buckets together.');

-- One row: the bytes in RAW and PRIVATE. The Worker adds each new photo. The nightly maintenance
-- job sets the real total, which is the only way ETL files and deletions get counted. So run
-- that job once after this migration and after any large backfill.
CREATE TABLE stored_bytes (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bytes INTEGER NOT NULL CHECK (bytes >= 0)
);
INSERT INTO stored_bytes VALUES (1, 0);
