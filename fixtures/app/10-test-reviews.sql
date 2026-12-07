-- Made-up reviews for local use only. Never load these in a live database.
-- Janie's Home has 2, so it stays under the 3 a small home needs before any show.
INSERT OR REPLACE INTO reviews
  (id, submission_id, facility_id, facility_slug, relationship, from_year, to_year, ratings_json, would_choose_again, body, tip,
   display_name, status, verified_at, published_at, is_test, created_at)
VALUES (900001, 'test-devonshire-1', 'fcc-devonshire-oaks', 'devonshire-oaks-nursing-center-redwood-city-ca', 'family_friend', 2025, 2026,
  '{"care":4,"staff":4,"communication":3,"cleanliness":4,"food":3,"safety":4}', 'yes',
  'Test review. The night nurse always called us back the same evening.', 'Test tip. Visit around lunch to see how meals are served.',
  NULL, 'published', '2026-11-10T18:00:00.000Z', '2026-11-10T18:00:00.000Z', 1, '2026-11-10T18:00:00.000Z');
INSERT OR REPLACE INTO reviews
  (id, submission_id, facility_id, facility_slug, relationship, from_year, to_year, ratings_json, would_choose_again, body, tip,
   display_name, status, verified_at, published_at, is_test, created_at)
VALUES (900002, 'test-devonshire-2', 'fcc-devonshire-oaks', 'devonshire-oaks-nursing-center-redwood-city-ca', 'family_friend', 2026, 2026,
  '{"care":2,"staff":2,"communication":1,"cleanliness":3,"food":2,"safety":2}', 'no',
  'Test review. Weekends felt short-staffed and call lights went unanswered for a long time.', NULL,
  NULL, 'published', '2026-11-12T18:00:00.000Z', '2026-11-12T18:00:00.000Z', 1, '2026-11-12T18:00:00.000Z');
INSERT OR REPLACE INTO reviews
  (id, submission_id, facility_id, facility_slug, relationship, from_year, to_year, ratings_json, would_choose_again, body, tip,
   display_name, status, verified_at, published_at, is_test, created_at)
VALUES (900003, 'test-janies-1', 'fcc-janies-home', 'janies-home-foster-city-ca', 'family_friend', 2024, 2025,
  '{"care":4,"staff":4,"communication":4,"cleanliness":3,"food":4,"safety":3}', 'yes',
  'Test review. It felt like a family house.', NULL,
  NULL, 'published', '2026-11-14T18:00:00.000Z', '2026-11-14T18:00:00.000Z', 1, '2026-11-14T18:00:00.000Z');
INSERT OR REPLACE INTO reviews
  (id, submission_id, facility_id, facility_slug, relationship, from_year, to_year, ratings_json, would_choose_again, body, tip,
   display_name, status, verified_at, published_at, is_test, created_at)
VALUES (900004, 'test-janies-2', 'fcc-janies-home', 'janies-home-foster-city-ca', 'family_friend', 2025, 2026,
  '{"care":3,"staff":3,"communication":2,"cleanliness":3,"food":3,"safety":2}', 'not_sure',
  'Test review. Calls were slow to be returned.', NULL,
  NULL, 'published', '2026-11-16T18:00:00.000Z', '2026-11-16T18:00:00.000Z', 1, '2026-11-16T18:00:00.000Z');
