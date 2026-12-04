-- The evals queue (ADR 0027): `run-eval` starts a run, `run-eval-case` runs one case of it as a real turn (on `turns`)
-- and checks the answer. Its own lane in the worker, so a suite never takes a turn's, a search's or a reflection's slot.
select absurd.create_queue('evals');
