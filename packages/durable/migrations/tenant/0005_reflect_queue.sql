-- The experience library's queue (ADR 0026): `reflect-conversation` curates one finished turn. It has its own lane in
-- the worker, so a reflection never takes a turn's, an index's or a search's slot.
select absurd.create_queue('reflect');
