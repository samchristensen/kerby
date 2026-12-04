-- The similarity floor for semantic retrieval (ADR 0028): a lesson whose cue is less similar than this to the turn's
-- text is not offered, however few lessons there are. 0.35 is the starting point plan 0010 measures before relying on.
alter table experience_settings
  add column min_similarity double precision not null default 0.35
    check (min_similarity >= -1 and min_similarity <= 1);
