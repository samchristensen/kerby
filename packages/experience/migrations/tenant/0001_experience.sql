-- The experience library (ADR 0026): scoped, evidence-backed lessons curated from past turns, reflection attempts,
-- and per-tenant settings. Text is bounded by the caps in packages/experience instead of `storedBytes`, as chat chunks
-- are (ADR 0021).
--
-- `vector` is installed by control as the admin before migrating (see search/0001_search.sql); this is then a no-op.
create extension if not exists vector;

-- One row per tenant: reflection and injection stay off until the owner turns them on. `updated_at` is null until
-- first set (a tenant database copies the template, whose clock means nothing here).
create table experience_settings (
  id boolean primary key default true check (id),
  enabled boolean not null default false,
  mode text not null default 'shadow' check (mode in ('shadow', 'inject')),
  curator_model text,
  embedding_model text,
  updated_at timestamptz
);
insert into experience_settings default values;

-- Curated lessons. Only `status = 'live'` rows with `superseded_by is null` are retrievable. The partial unique index
-- below makes reflection an upsert per `(scope, component, cue_key)` while active; retiring or superseding frees the
-- slot while keeping the historical row.
create table lessons (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('fact', 'procedure', 'invariant', 'preference')),
  component text not null check (component in ('system', 'guardrails', 'tools', 'memory', 'retrieval')),
  cue text not null check (char_length(cue) between 1 and 500),
  lesson text not null check (char_length(lesson) between 1 and 2000),
  scope text not null check (
    scope = 'global'
    or (scope like 'prompt:%' and char_length(scope) > 7)
    or (scope like 'user:%' and char_length(scope) > 5)
  ),
  status text not null default 'proposed' check (status in ('proposed', 'live', 'retired')),
  verdict text not null check (verdict in ('helped', 'hurt', 'no_observed_effect', 'confounded')),
  confidence double precision not null check (confidence >= 0 and confidence <= 1),
  uses integer not null default 0 check (uses >= 0),
  wins integer not null default 0 check (wins >= 0),
  losses integer not null default 0 check (losses >= 0),
  -- Deferrable so a contradiction can mark the old row superseded and insert its replacement in one transaction
  -- without colliding on the active `(scope, component, cue_key)` unique index.
  superseded_by uuid references lessons (id) deferrable initially deferred check (superseded_by is distinct from id),
  embedding halfvec,
  embedding_model text,
  cue_key text not null check (char_length(cue_key) > 0),
  cue_tsv tsvector generated always as (to_tsvector('english', cue)) stored,
  retired_reason text,
  last_used_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((embedding is null) = (embedding_model is null))
);

create unique index lessons_active_cue_idx
  on lessons (scope, component, cue_key)
  where status <> 'retired' and superseded_by is null;

create index lessons_live_scope_idx
  on lessons (scope, component)
  where status = 'live' and superseded_by is null;

create index lessons_status_updated_idx
  on lessons (status, updated_at desc, id desc);

create index lessons_cue_tsv_idx
  on lessons using gin (cue_tsv);

-- Supporting observations for a lesson, by reference into conversations (no message text copied). Cascades when its
-- conversation is deleted; the lesson itself remains until retired.
create table lesson_evidence (
  id uuid primary key default gen_random_uuid(),
  lesson_id uuid not null references lessons (id) on delete cascade,
  conversation_id uuid not null references conversations (id) on delete cascade,
  seq integer not null check (seq > 0),
  kind text not null check (kind in ('adopted', 'contrast', 'application')),
  edit jsonb,
  created_at timestamptz not null default now()
);

create index lesson_evidence_lesson_idx on lesson_evidence (lesson_id, created_at, id);
create index lesson_evidence_conversation_idx on lesson_evidence (conversation_id, seq);

-- Every reflection attempt, including `no_entry`, so admission rate is measurable. Unique per turn `(conversation_id, seq)`.
create table reflections (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations (id) on delete cascade,
  seq integer not null check (seq > 0),
  outcome text not null check (outcome in ('entry', 'no_entry')),
  lesson_id uuid references lessons (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (conversation_id, seq),
  check (outcome <> 'no_entry' or lesson_id is null)
);

create index reflections_lesson_idx on reflections (lesson_id) where lesson_id is not null;
