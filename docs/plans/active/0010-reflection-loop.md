# 0010. The reflection loop: reflector, curator, sampling, and an observable library

Goal: when a turn fails (an eval check, or a runtime signal), a reflector agent reflects on it in its own conversation and
negotiates a lesson with a curator agent until it is at the right level of specificity; the curator records it as new,
corroborates a known lesson, or refines one. Every step can be read afterwards. Decision:
[ADR 0028](../../adr/0028-reflection-loop.md), amending [ADR 0026](../../adr/0026-experience-library.md). Depends on plan
0009 ([ADR 0027](../../adr/0027-evals.md)) from R2 on: `conversations.kind`, `AgentRun.reasoning`, eval runs. R0 does not
depend on it and can start at once.

## Open questions (block the named milestone)

- **The similarity floor.** ADR 0028 sets `min_similarity` to 0.35 as a starting point; measure it on a real embedding
  model (the tenant's search model) with a handful of related and unrelated messages before R0 ships, and record the
  value chosen. Blocks R0's floor.
- **The firing corpus for `global` scope.** The last 200 `chat` user messages across the tenant, or across the prompts
  that would retrieve it? Recommend the former (it is what a global lesson would actually be offered against). Blocks
  R3's measurement.

## Milestones

### R0 Fixes from the plan 0008 review (no new behavior)

- [x] Tool results: the S3 key includes the task id (`conversations/<id>/tool-results/<sha256(taskId:callId)>.json`), so
  a provider that reuses a call id across turns cannot overwrite an earlier turn's checkpointed object; regression test.
- [x] Retrieval: a similarity floor (`experience_settings.min_similarity`); keyword matching as an OR over the message's
  terms ranked by `ts_rank_cd`; unembedded lessons matched by keyword in the same query; tests with a full-sentence
  message and an unrelated lesson that must not appear.
- [x] Embed a lesson whenever its cue changes (accept, edit), through a worker task as preview does; the accept-time
  "already known" check then always has a vector; fix the case file's copy.
- [x] Turn injection from one checkpointed `experience:block` step returning `{ mode, lessons: [{ id, revision }] }` (add
  `lessons.revision`); a retried turn rebuilds the same block from it; `uses` and the effect step use those ids. The block
  gets a fixed header and footer inside the budget; no lessons means no block. Tests: a retried turn sees the same block
  after a lesson is retired between attempts; a turn with no lessons is byte-identical.
- [x] api: state conflicts are 409 (`LessonStateError`): reject a non-proposed lesson, retire a non-live one, edit a
  retired one; accept and reject update with a status/revision condition (no check-then-act); `PATCH` runs the lint
  server-side; the list cursor orders by `created_at`, and counters no longer touch `updated_at`.
- [x] `MAX_LESSONS` counted under a tenant-wide advisory lock; a full library is a recorded outcome, not a retry.

### R1 The schema cutover

- [x] `experience/0003_…sql`: `lesson_events`; `lessons.observations` and `revision`; a pending revision for human
  approval (`lesson_revisions` or columns, the implementer's call, recorded in the Log); drop `superseded_by`, `verdict`,
  `confidence`, `wins`, `losses`; `reflections` gains `outcome` ∈ `recorded`, `declined`, `nothing_proposed`, `failed`,
  `error`, `reflection_conversation_id`; `curation_rounds`; `tool_proposals`; `reflection_decisions`;
  `reflection_overrides`; `experience_turns` gains `lessons` (ids and revisions) and `block`; `experience_settings`
  splits into `reflection_enabled` (default true), `injection_enabled`/`mode`, and adds `approval`, `min_similarity`,
  reflector and curator `model`/`reasoning`, and the three sampling rates.
- [x] `conversations.reflects_conversation_id` and `reflects_seq` for `kind = 'reflection'`.
- [x] The repo writes an event for every change (create, revision proposed, refine, corroborate, accept, reject, edit,
  retire, measured, embedded) in the same transaction as the change, with actor and before/after.
- [x] Clean cutover of every caller: api, console, contracts, worker, tests. `EXPERIENCE_APPROVAL` install config sets a
  new tenant's default (`human`; Compose dev `auto`).
- [x] Tests: each change writes its event; a rejected refinement leaves the live text and retrieval unchanged; a
  corroboration raises `observations` and not `uses`.

### R2 Sampling and the reflector

- [x] `enqueueAfterTurn` classifies every finished `chat`/`eval` turn (`failed_check`, `signal`, `passed`), applies the
  rate (override by prompt, else the tenant's), draws deterministically from `hash(conversationId:seq)`, writes
  `reflection_decisions`, and spawns `reflect-turn` when sampled. Failed and refused turns are classified too (today only
  completed turns reach follow-up work). An eval case's result reaches the classification (the case task records it
  before the decision, or the decision waits for it; the implementer's call, in the Log).
- [x] `reflect-turn` replaces `reflect-conversation` (clean cutover, the api's `POST /v1/experience/reflect` and the
  console's button spawn it): create the `kind = 'reflection'` conversation, write the source-turn message (transcript,
  trace, tool errors, guardrail blocks, outcome, and for an eval the checks with expected/actual/semantic level), and run
  it through `runTurn` with the reflector's model and reasoning, no tenant tools, no injection, no follow-up.
- [x] `packages/experience/src/prompts/reflector.md`: the reflector's prompt (state the mistake in your own words, why it
  happened, what would have prevented it; propose a lesson or a tool, or finish with nothing; answer the questions you
  are asked).
- [x] Built-ins `kerby/propose_lesson` and `kerby/propose_tool`, offered only in reflection conversations;
  `propose_tool` writes `tool_proposals`.
- [x] Tests (faux provider): a failed eval case and a refused turn are sampled at rate 1 and a passed turn at rate 0; the
  draw is stable across retries; a reflection conversation is never classified; the reflection's transcript is readable
  through the conversations API.

### R3 The curator

- [x] `propose_lesson` runs the curator in its tool step: inputs per ADR 0028 (proposal, earlier rounds, source summary,
  eval diff, lint, nearest lessons with `observations`, the firing measurement over the last 200 in-scope user
  messages); `packages/experience/src/prompts/curator.md`; the reply parsed into `ask` (`why`/`narrow`), `accept`
  (`new`/`corroborate`/`refine`), or `decline`. The reflector gets the question, `recorded`, or `not recorded: <reason>`.
- [x] At most five rounds and one recorded lesson per reflection; round six is declined without a curator call.
- [x] The accept path writes the lesson (live or proposed per `approval`; a refinement replaces or waits as a pending
  revision), evidence, events, the round and the `reflections` row in one transaction.
- [x] Usage recorded per reflector and curator run (dedupe keys include the attempt, so a retry's real spend counts).
- [x] Tests (faux reflector and curator): an over-specific proposal gets a `narrow` question, a platitude a `why`, and the
  revision is accepted; an identical lesson corroborates (the reflector still sees `recorded`); a refinement under
  `human` leaves the live text until accepted; a crash after the lesson write and before the step checkpoint records
  nothing twice; round six is declined.

### R4 Effect from evals

- [x] When a lesson learned from a failed eval case goes live (new or refined), spawn a one-case eval run against the same
  target and record a `measured` event with the outcome before and after.
- [x] The case file can start a full-suite run with the lesson live and links the run on the timeline.
- [x] Tests: a lesson that fixes its case records `failed → passed`; one that does not records `failed → failed`.

### R5 The console

- [x] Chat turn: the lessons it saw (linked, with revision), the reflection decision (class, rate, sampled), and a link to
  the reflection conversation. The "reflected" marker comes from the read model, not client state.
- [x] Reflection conversation: each `propose_lesson` round with the curator's decision, direction, rationale, lint and
  firing facts inline.
- [x] Lesson case file: the event timeline (with before/after), evidence, `observations`, measured effect, and the
  reflections that observed it; a pending revision is accepted or rejected there.
- [x] Tool proposals list; Reflection settings (switch, rates, per-prompt overrides, approval, reflector and curator
  model and reasoning, `min_similarity`); the effect view gains reflection cost per day and the decision counts per
  class.
- [x] Tests: console service against a stubbed api for each; the pages render a timeline and a reflection with two rounds.

### R6 Proof on a real stack

- [ ] On a fresh Compose project with real keys and `approval = auto`: a plan 0009 suite with a case that fails on
  purpose; the failure is sampled, the reflection conversation shows at least one curator question and a recorded
  lesson; a second, similar failure corroborates instead of adding a lesson; injection on, the re-run passes or the
  timeline shows it did not; switching to `human` leaves the next lesson proposed. Log the per-reflection cost.

## Not in this plan

Building a proposed tool, reflecting across several turns, merging two existing lessons, automatic retirement, and
retiring probe replay and ablation (they stay until evals have measured enough to decide).

## Log

- 2026-12-04 Planned with the owner after reviewing plan 0008: observability over gating, approval as a toggle (auto in
  dev), three agents with their own model and reasoning, the five-whys curator that may corroborate or refine in
  private, sampling per class with reflection on by default, effect measured by evals, real keys in dev.
- 2026-12-04 R0: tool-result keys hash `<taskId>:<callId>`; regression test reuses `call-1` across two turns (red before).
- 2026-12-04 R0: `experience_settings.min_similarity` (0.35, `experience/0003`), settable by `PUT /v1/experience/settings`; keyword match is an OR of `plainto_tsquery` terms; with an embedding, lessons the model has not embedded match by word in the same query, ranked after semantic ones. The floor's measurement on a real model waits for a key (plan 0002 Blocked).
- 2026-12-04 R0: `embed-lesson { lessonId, cueKey }` on the `search` lane; the api spawns it after a cue edit and before accepting a lesson with no vector, and waits `searchWaitMs`; no answer in time is a 503 `embedding_unavailable` on accept (the edit stands). No model or a refusal leaves the check to the text. A task for an older cue writes nothing. Also fixed the contracts test the floor commit broke.
- 2026-12-04 R0: `lessons.revision` plus `lesson_revisions` (every text a lesson had; `experience/0004`), so a retry rebuilds the block from `(id, revision)` even after an edit or a retire; R1's pending revision will be a row past `lessons.revision`. The block is `<lessons>`, one line of guidance, the lines, `</lessons>`, all inside the 1 200-character budget; probe replay injects the same frame.
- 2026-12-04 R0: `LessonStateError` replaces `LessonRetiredError` (409 `lesson_state`, the console shows the api's message); `acceptLesson(id, revision)`, `rejectLesson` and `retireLesson` are single conditional updates; the server lints a PATCH (without the duplicate check, which waits for the accept's vector); shelves page by `created_at` (`experience/0005` swaps the index); `uses` and the effect counters leave `updated_at` alone.
- 2026-12-04 R0: `upsertLesson` counts under `pg_advisory_xact_lock(hashtext('kerby.lessons.create'))`; a reflection that meets a full library records `no_entry` (logged `library_full`) on its first attempt instead of retrying. R1's `reflections.outcome` will record it as `failed` with the error.
- 2026-12-04 R0 observed on a Compose stack (fake model): two echo turns reusing a call id wrote two tool-result objects; a full-sentence message matched a live lesson by keyword and got the framed 253-character block (`experience_turns`, `uses` 1); PATCH lint 400, retire-a-proposal and reject-a-live 409 `lesson_state`; accept ran `embed-lesson` (no model: text-only check); no lesson text in the logs.
- 2026-12-04 R1: `experience/0006_reflection_loop` (the plan's `0003` was taken by R0's migrations). The pending revision
  is a `lesson_revisions` row past `lessons.revision`, named by `lessons.pending_revision` (one at a time: a newer
  refinement replaces it); superseded rows became retired (`superseded`) before the pointer went; `experience_turns`
  keeps `lesson_count` and gains `lessons` (id, revision) and `block`. Every repo write takes an actor and appends its
  `lesson_events` row in the same transaction; `GET /v1/experience/lessons/:id/events` reads the timeline. The effect
  view lost confounding and contradictions for the reflection outcomes and the refinements waiting. Until R2's sampling,
  the old one-shot `reflect-conversation` still runs only where injection is on (as `enabled` did), records `failed`
  for a full library, and refines (pending under `human`) instead of superseding. `EXPERIENCE_APPROVAL` (control) sets a
  new tenant's approval; Compose sets `auto`.
- 2026-12-04 R2 done. A chat turn is classified in `runTurn`'s `finish`, on every outcome (a blocked user message is
  `passed`: not the agent's mistake); an eval case's turn is classified by its case task right after `recordResult`, so
  the checks decide (`failed_check` for a case that did not pass), and `runTurn` leaves eval turns alone. Tool trouble is
  read from the stored tool messages (a harness answers a call to a tool it was not offered itself, without
  `executeTool`), with an earlier attempt's counted on retry. The draw is the first 48 bits of `sha256(conversationId:seq)`;
  reflection off is rate 0, still recorded. `reflect-turn` makes the reflection conversation and its first message in
  one step and runs `runTurn` inline in the reflect task (the `reflect` lane), so a reflection never takes a turn slot.
  Until R3, `propose_lesson` checks its input and answers `not recorded: the curator is not connected yet`. A post to an
  eval or reflection conversation is a 409 `not_a_chat`. Observed on the Compose stack: a failed tool call sampled as
  `signal`, its reflection readable at `/v1/conversations/:id`, a post to it refused.
- 2026-12-04 R3 done. The curator runs in `propose_lesson`'s tool step (`service/curator.ts`, `prompts/curator.md`):
  the cue is embedded, linted (with the nearest live lesson for `already_known`), set against the five nearest live or
  proposed lessons in the source's scopes (`findNearestLessons`) and measured for firing (`measureCueFiring` in
  `packages/search`, over the chat index); a call that already has a round is answered from it, so a retry after the
  write records nothing twice. An accept writes the lesson (`upsertLessonInTx`, `corroborateLessonInTx`,
  `refineLessonInTx`), the round, the `reflections` row and, for a cue with no vector, `embed-lesson`, in one
  transaction; the actor is `reflection:<reflection conversation>`; a proposal's `prompt`/`user` scope falls back to the
  narrowest the source has. `reflect-turn` takes its outcome from the rounds (an accepted lesson, else `declined` once
  any round ran, else the turn) and a retry finishes the reflector's turn before answering from the record. Divergences
  in ADR 0028's amendment. Proven by the worker tests (faux reflector and curator) and the search test; on the Compose
  stack the fake reflector proposes nothing, so the curator's path waits for R6's real keys.
- 2026-12-04 R4: `eval_runs` gains `case_ids`, `lesson_id` and `baseline` (`evals/0003_lesson_runs.sql`); a lesson that
  goes live with new text (the curator's accept under `auto`, or a person's accept) re-runs the newest failed case it
  has evidence from, and the case task that completes a lesson's run writes `measured` once (`recordLessonMeasured`,
  actor `eval_run:<id>`). Measuring runs inject live lessons whatever the switch and are not reflected on (ADR 0028
  amendment). `POST /v1/experience/lessons/:id/measure` starts the whole suite; its console button (the second box)
  lands with R5's case file. Accepting a pending revision measures too once R5 adds its route. Observed on the Compose stack: `POST .../measure` on a live
  lesson with evidence from the failed `echoes` case ran the suite with the lesson injected (mode `inject`, injection
  off), wrote one `measured` event with the totals, and sampled none of its cases.
- 2026-12-04 R5 done. New api routes (scope `admin`): `GET /v1/experience/conversations/:id/turns` (each turn's lessons
  with revision and cue, its decision, its reflection: the chat's markers come from here) and `.../:id/rounds`; `GET
  /v1/experience/lessons/:id/reflections` and `.../runs`; `POST .../lessons/:id/revisions/:revision/accept|reject`
  (accept embeds the new cue and measures it on its case); `GET /v1/experience/tool-proposals`; `GET|PUT|DELETE
  /v1/experience/reflection-overrides[/:prompt]`; the effect view gains decisions per class and reflection cost per day
  (usage rows keyed `curator:*` or by a reflection conversation, read from control, so `kerby_app` now reads `usage`:
  `control/0011`, with a role test). The lesson view carries the pending revision's text. Console: a chat turn shows
  its lessons, decision and reflection; a reflection shows its source and each round under its `propose_lesson` call;
  eval and reflection conversations have no composer; the case file shows the pending refinement (accept or reject),
  measured effect with "Run the suite with this lesson live" (R4's second box), the reflections that recorded it and
  the timeline; Memory links Tools proposed and Settings (switch, rates in percent, approval, both agents' model and
  reasoning, the floor, per-prompt rates). Observed in a browser on the Compose stack: the chat turn's markers, the
  reflection page, a suite run started from the case file, a refinement accepted there (timeline diff, then the re-run's
  `failed → failed`), settings saved, the effect view's cost and sampling.
- 2026-12-04 R6 blocked: no real model keys here (plan 0002, Blocked). Everything before it is done and observed as far
  as the fake model allows.
