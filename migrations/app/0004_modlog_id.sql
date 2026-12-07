-- In a BEFORE INSERT trigger, a row that has no id yet has the id -1. So one saved row with the id -1
-- would make moderation_log_no_replace refuse every row after it. Log ids start at 1.
-- A trigger, not a CHECK: a CHECK needs a new table, and this one's rows must never be moved.
CREATE TRIGGER moderation_log_id AFTER INSERT ON moderation_log
WHEN NEW.id < 1
BEGIN
  SELECT RAISE(ABORT, 'moderation_log ids start at 1');
END;
