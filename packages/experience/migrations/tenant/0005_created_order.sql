-- The review shelves page by creation (ADR 0028): an accept, an edit or a counter no longer moves a lesson in the list.
drop index lessons_status_updated_idx;
create index lessons_status_created_idx on lessons (status, created_at desc, id desc);
