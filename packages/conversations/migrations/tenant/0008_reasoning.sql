-- The reasoning level a conversation's turns run at (ADR 0027): set when it is made, from the request or its chat
-- prompt, beside `model`. Null runs as before: the harness's default, which reasons only when asked.
alter table conversations
  add column reasoning text check (reasoning in ('off', 'low', 'medium', 'high'));
