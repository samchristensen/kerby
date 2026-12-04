-- The effect view's measurement (Plan 0008 E5): one row per finished turn with injection on. `characters` is the size
-- of the block that was (or, in shadow, would have been) appended to the system prompt; `lessons` is how many lines it
-- held. A row is written once per turn and upserted on a retry, so it records what the model actually saw.
create table experience_turns (
  conversation_id uuid not null references conversations (id) on delete cascade,
  seq integer not null check (seq > 0),
  mode text not null check (mode in ('shadow', 'inject')),
  lessons integer not null check (lessons >= 0),
  characters integer not null check (characters >= 0),
  created_at timestamptz not null default now(),
  primary key (conversation_id, seq)
);

create index experience_turns_created_idx on experience_turns (created_at desc);
