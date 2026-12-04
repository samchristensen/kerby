-- A run that measures a lesson (ADR 0028). When a lesson learned from a failed eval case goes live, the worker re-runs
-- that one case against the run's target (`case_ids`, `baseline` holding the outcome it had); a person can run the whole
-- suite with the lesson live from its case file. `lesson_id` links the run to the lesson's timeline, which records the
-- outcome as a `measured` event when the run completes. No foreign key: lessons are the experience package's, migrated
-- after this one, and are retired, never deleted.
alter table eval_runs
  add column case_ids uuid[],
  add column lesson_id uuid,
  add column baseline jsonb;
create index eval_runs_lesson_idx on eval_runs (lesson_id, created_at desc) where lesson_id is not null;
