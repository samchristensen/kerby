-- What a conversation is for (ADR 0027): `chat` (a person or an application talking to an agent), `eval` (one test
-- case of a run), `reflection` (the reflector's own conversation about a turn, ADR 0028). Chats lists `chat` by
-- default, only `chat` is search-indexed, and a `reflection` is never reflected on. Every existing row is a chat.
alter table conversations
  add column kind text not null default 'chat' check (kind in ('chat', 'eval', 'reflection'));
create index conversations_kind_updated_idx on conversations (kind, updated_at desc, id desc);
