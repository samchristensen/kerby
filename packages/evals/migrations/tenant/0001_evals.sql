-- Evals (ADR 0027): suites of test cases kept next to a chat prompt, runs of a suite against a version or a draft, and
-- each case's result. Case bodies count against `limits.storageBytes` (`storedBytes` in packages/prompts), as prompt
-- bodies do; a run's results are bounded by its suite's cases.

-- One row: the model semantic checks are judged by, unless a check names its own. Null: `DEFAULT_JUDGMENT_MODEL`.
create table eval_settings (
  id boolean primary key default true check (id),
  grader_model text,
  updated_at timestamptz
);
insert into eval_settings default values;

-- A suite belongs to a chat prompt by name (a published prompt's name never changes, ADR 0017).
create table eval_suites (
  id uuid primary key default gen_random_uuid(),
  prompt_name text not null check (char_length(prompt_name) between 1 and 200),
  name text not null check (char_length(name) between 1 and 100),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (prompt_name, name)
);

-- A case: what it sends (`input`: earlier messages, the user message, variables), canned tool results, and checks. `bytes`
-- is the stored size of the three, which the storage quota counts.
create table eval_cases (
  id uuid primary key default gen_random_uuid(),
  suite_id uuid not null references eval_suites (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 100),
  input jsonb not null,
  fixtures jsonb not null default '[]',
  checks jsonb not null default '[]',
  bytes integer not null check (bytes >= 0),
  source_conversation_id uuid references conversations (id) on delete set null,
  source_seq integer check (source_seq > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (suite_id, name)
);

-- A run of a suite: its target resolved once when it started, and the prompt body it resolved to, so every case renders
-- the same text however the draft or the labels move meanwhile.
create table eval_runs (
  id uuid primary key default gen_random_uuid(),
  suite_id uuid not null references eval_suites (id) on delete cascade,
  target jsonb not null,
  body jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'running', 'completed', 'failed')),
  total integer not null default 0 check (total >= 0),
  passed integer not null default 0 check (passed >= 0),
  failed integer not null default 0 check (failed >= 0),
  errored integer not null default 0 check (errored >= 0),
  error text,
  created_by text not null,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index eval_runs_suite_idx on eval_runs (suite_id, created_at desc, id desc);

-- One case's result in one run. `case_name` keeps the result readable after its case is deleted.
create table eval_results (
  run_id uuid not null references eval_runs (id) on delete cascade,
  case_id uuid references eval_cases (id) on delete set null,
  case_name text not null,
  conversation_id uuid references conversations (id) on delete set null,
  seq integer check (seq > 0),
  outcome text not null check (outcome in ('passed', 'failed', 'errored')),
  checks jsonb not null default '[]',
  error text,
  created_at timestamptz not null default now(),
  primary key (run_id, case_name)
);
create index eval_results_case_idx on eval_results (case_id) where case_id is not null;
