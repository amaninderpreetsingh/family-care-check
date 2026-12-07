-- The mean rule needs min_count reviews in 24 hours. Without it, the first review of
-- every facility would be held, because its mean is 0.
UPDATE config SET
  value_json = json_set(value_json, '$.min_count', 3),
  note = 'Hold a new review when its facility gets more than max_24h in 24 hours, or at least min_count and more than mean_multiple times its daily mean over the mean_days before'
WHERE key = 'spike';
