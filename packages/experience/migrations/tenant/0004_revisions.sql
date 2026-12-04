-- Lesson revisions (ADR 0028): a lesson's text is versioned, so a turn records which revision it saw and a retried turn
-- rebuilds the same block from `lesson_revisions` whatever happened to the lesson since. Revision 1 is the text a lesson
-- was created with; every change to its kind, component, cue, lesson or scope adds the next one.
alter table lessons add column revision integer not null default 1 check (revision >= 1);

create table lesson_revisions (
  lesson_id uuid not null references lessons (id) on delete cascade,
  revision integer not null check (revision >= 1),
  kind text not null,
  component text not null,
  cue text not null,
  lesson text not null,
  scope text not null,
  created_at timestamptz not null default now(),
  primary key (lesson_id, revision)
);

insert into lesson_revisions (lesson_id, revision, kind, component, cue, lesson, scope, created_at)
select id, 1, kind, component, cue, lesson, scope, created_at from lessons;
