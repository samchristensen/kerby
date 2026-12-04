-- The reflection loop's schema (ADR 0028). A lesson's weight is how many separate reflections arrived at it
-- (`observations`), its effect is measured by evals, and every change to it is an event a person can read. A
-- refinement under human approval waits as a pending revision; nothing automated can take a live lesson out of retrieval
-- without an event. Reflection is sampled per class of turn, and every decision, curation round and tool proposal is
-- kept.

-- A superseded lesson was out of retrieval already: it becomes a retired one, with why, before the pointer goes.
update lessons
   set status = 'retired', retired_reason = coalesce(retired_reason, 'superseded')
 where superseded_by is not null and status <> 'retired';

drop index lessons_active_cue_idx;
drop index lessons_live_scope_idx;
alter table lessons
  drop column superseded_by,
  drop column verdict,
  drop column confidence,
  drop column wins,
  drop column losses,
  add column observations integer not null default 1 check (observations >= 1),
  -- A refinement a person has not accepted yet: its `lesson_revisions` row, past `revision`.
  add column pending_revision integer check (pending_revision is null or pending_revision > revision);
create unique index lessons_active_cue_idx on lessons (scope, component, cue_key) where status <> 'retired';
create index lessons_live_scope_idx on lessons (scope, component) where status = 'live';

-- Every change to a lesson, appended in the transaction that makes it, with who made it and what it was before and
-- after. Tenant content (it quotes the lesson): the control audit keeps ids only.
create table lesson_events (
  id bigint generated always as identity primary key,
  lesson_id uuid not null references lessons (id) on delete cascade,
  type text not null check (type in (
    'created', 'revision_proposed', 'refined', 'corroborated', 'accepted', 'rejected', 'edited', 'retired', 'measured',
    'embedded'
  )),
  -- `reflection:<id>`, `curator`, `user:<id>`, `key:<id>`, `eval_run:<id>`, `system`
  actor text not null check (char_length(actor) between 1 and 200),
  conversation_id uuid references conversations (id) on delete set null,
  seq integer check (seq > 0),
  revision integer,
  before jsonb,
  after jsonb,
  created_at timestamptz not null default now()
);
create index lesson_events_lesson_idx on lesson_events (lesson_id, id);

-- Every reflection attempt, failures included. `outcome`: a lesson was recorded (new, corroborated or refined), the
-- curator declined, the reflector proposed nothing, it could not record (`failed`: the library is full, the reflector's
-- turn did not finish), or the task failed for good (`error`).
alter table reflections drop constraint reflections_check;
alter table reflections drop constraint reflections_outcome_check;
update reflections set outcome = case outcome when 'entry' then 'recorded' else 'nothing_proposed' end;
alter table reflections
  add constraint reflections_outcome_check
    check (outcome in ('recorded', 'declined', 'nothing_proposed', 'failed', 'error')),
  add constraint reflections_lesson_check check (outcome = 'recorded' or lesson_id is null),
  add column reflection_conversation_id uuid references conversations (id) on delete set null,
  add column error text;

-- One row per `propose_lesson` call of a reflection: what the reflector proposed, the facts the curator was given (the
-- lint, the nearest lessons, how often the cue would have fired), and what it decided, privately.
create table curation_rounds (
  id uuid primary key default gen_random_uuid(),
  reflection_conversation_id uuid not null references conversations (id) on delete cascade,
  round integer not null check (round >= 1),
  call_id text not null,
  proposal jsonb not null,
  lint jsonb not null default '[]',
  nearest jsonb not null default '[]',
  firing jsonb,
  decision text not null check (decision in ('ask', 'accept', 'decline')),
  direction text check (direction in ('why', 'narrow')),
  question text,
  action text check (action in ('new', 'corroborate', 'refine')),
  lesson_id uuid references lessons (id) on delete set null,
  accepted jsonb,
  rationale text,
  created_at timestamptz not null default now(),
  unique (reflection_conversation_id, round)
);

-- A tool the reflector says would have made a turn easier, faster or cheaper: a suggestion for a person (Kerby builds no
-- tool; tools are MCP servers an admin registers).
create table tool_proposals (
  id uuid primary key default gen_random_uuid(),
  reflection_conversation_id uuid not null references conversations (id) on delete cascade,
  call_id text not null,
  name text not null check (char_length(name) between 1 and 200),
  purpose text not null,
  inputs jsonb not null default '{}',
  evidence text not null,
  created_at timestamptz not null default now(),
  unique (reflection_conversation_id, call_id)
);
create index tool_proposals_created_idx on tool_proposals (created_at desc);

-- Why every finished `chat` or `eval` turn was or was not reflected on: its class, the rate that applied, the draw.
create table reflection_decisions (
  conversation_id uuid not null references conversations (id) on delete cascade,
  seq integer not null check (seq > 0),
  class text not null check (class in ('failed_check', 'signal', 'passed')),
  rate double precision not null check (rate >= 0 and rate <= 1),
  draw double precision not null check (draw >= 0 and draw < 1),
  sampled boolean not null,
  prompt_name text,
  created_at timestamptz not null default now(),
  primary key (conversation_id, seq)
);
create index reflection_decisions_created_idx on reflection_decisions (created_at desc);

-- A chat prompt's own sampling rates, in place of the tenant's: high while it is developed, low in production.
create table reflection_overrides (
  prompt_name text primary key check (char_length(prompt_name) between 1 and 200),
  failed_check_rate double precision not null check (failed_check_rate >= 0 and failed_check_rate <= 1),
  signal_rate double precision not null check (signal_rate >= 0 and signal_rate <= 1),
  passed_rate double precision not null check (passed_rate >= 0 and passed_rate <= 1),
  updated_at timestamptz not null default now()
);

-- What a turn saw, exactly: each lesson by id and revision, and the block itself (null when it saw none).
alter table experience_turns rename column lessons to lesson_count;
alter table experience_turns
  add column lessons jsonb not null default '[]',
  add column block text;

-- Reflecting and injecting are separate switches. Reflection is on by default and sampled; approval is a person's
-- unless the install says otherwise (control sets a new tenant's from `EXPERIENCE_APPROVAL`). Each agent has its own
-- model and reasoning level: null is the conversation's model and the provider's default.
alter table experience_settings rename column enabled to injection_enabled;
alter table experience_settings
  add column reflection_enabled boolean not null default true,
  add column approval text not null default 'human' check (approval in ('human', 'auto')),
  add column reflector_model text,
  add column reflector_reasoning text check (reflector_reasoning in ('off', 'low', 'medium', 'high')),
  add column curator_reasoning text check (curator_reasoning in ('off', 'low', 'medium', 'high')),
  add column failed_check_rate double precision not null default 1
    check (failed_check_rate >= 0 and failed_check_rate <= 1),
  add column signal_rate double precision not null default 1 check (signal_rate >= 0 and signal_rate <= 1),
  add column passed_rate double precision not null default 0 check (passed_rate >= 0 and passed_rate <= 1);
