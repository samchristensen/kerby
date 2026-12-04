-- The effect view shows what reflection cost per day (ADR 0028): the api sums a tenant's usage by day, so it reads the
-- rest of a usage row. A row holds a model, token counts and a price, never content.
grant select on usage to kerby_app;
