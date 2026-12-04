-- A case's conversation (ADR 0027): which run and case an `eval` conversation belongs to, and the case's input, fixtures
-- and checks as they were when its run reached it, so the turn (which runs on its own lane) answers tool calls from them
-- and an edit mid-run changes no case already under way. `storage_bytes` is the tenant's quota when the run started:
-- the worker posts each case's messages against it.
create table eval_conversations (
  conversation_id uuid primary key references conversations (id) on delete cascade,
  run_id uuid not null references eval_runs (id) on delete cascade,
  case_id uuid references eval_cases (id) on delete set null,
  case_name text not null,
  input jsonb not null,
  fixtures jsonb not null,
  checks jsonb not null,
  created_at timestamptz not null default now(),
  unique (run_id, case_name)
);

alter table eval_runs add column storage_bytes bigint not null default 1073741824 check (storage_bytes > 0);
