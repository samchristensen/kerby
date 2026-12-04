-- A reflection conversation's source turn (ADR 0028): the conversation and the user message it reflects on.
alter table conversations
  add column reflects_conversation_id uuid references conversations (id) on delete set null,
  add column reflects_seq integer check (reflects_seq > 0),
  add constraint conversations_reflects_check check (kind = 'reflection' or reflects_seq is null);
create index conversations_reflects_idx on conversations (reflects_conversation_id, reflects_seq)
  where reflects_conversation_id is not null;
