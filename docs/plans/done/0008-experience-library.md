# 0008. Experience library: lessons the agent keeps, and the console to review them

Goal: a turn that goes wrong can become a **lesson** — scoped, typed, backed by evidence — that a person reviews and
accepts, and that later turns can retrieve. Then measure whether it helped. Decision:
[ADR 0026](../../adr/0026-experience-library.md). Inspired by Harness² (arXiv 2610.14224) and its negative result: raw
trajectory memory hurts, so admission is gated and only accepted lessons are retrievable.

E1 to E3 change no live turn: proposals exist and can be reviewed, nothing is injected. E4 turns retrieval on behind a
setting. E5 measures it.

## Open questions (block the named milestone)

- **Which embedding model does a lesson use?** Recommend the tenant's search model (`search_settings.embedding_model`),
  resolved when the lesson is written and stored in `experience_settings`; a tenant with none gets keyword-only review.
  Blocks E1's `matchLessons` (E1 can ship with the exact scan and no semantic list).
  _Resolved in E3: that model when the tenant has one, keyword-only otherwise._
- **Who reviews, and how much can they bulk-accept?** One operator per install (ADR 0024). Recommend no bulk accept
  until the effect view exists (E5); until then the inbox is the control. Blocks E3's toolbar.
  _E5 ships the effect view; bulk accept was not added in this plan._
- **When does background reflection turn on by default?** Recommend never: `enabled` stays false and reflection is on
  demand (a chat's button) until the review inbox clears faster than it fills. Blocks E5.
  _Resolved in E5: a finished turn reflects only when `enabled` is on, and its default remains false._

## Milestones

### E1 The store (no behavior change)

- [x] `packages/experience`: `experienceMigrationsDir`, the lesson types (`LessonKind`, `LessonComponent`,
  `LessonStatus`, `LessonScope`), `repo.ts` (upsert by cue key, add evidence, supersede, retire, read), `query.ts`
  (`matchLessons`: live and in-scope only, cosine over `cue`, `limit` under a character budget), `lint.ts` (the
  specificity check, pure and tested). `MAX_LESSONS` (500), `MAX_LESSON_TEXT` (2 000), `MAX_CUE_TEXT` (500).
- [x] `migrations/tenant/0001_experience.sql`: `lessons`, `lesson_evidence` (cascades with its conversation),
  `reflections` (unique per conversation and seq), `experience_settings` (one row, `enabled` false). The unique partial
  index on `(scope, component, cue_key)` where live. Text is not counted in `storedBytes`; it is bounded by the caps, as
  chat chunks are (ADR 0021).
- [x] Add `experienceMigrationsDir` to `tenantMigrationDirs` after `search` (it references `conversations`), and the
  package's row to ARCHITECTURE.md's tenancy table.
- [x] Tests on real Postgres: an upsert adds evidence and raises `uses`; an identical cue creates no second row; a
  contradiction supersedes and keeps both; a retired lesson is not retrievable; retrieval filters by status, scope and
  component; a lesson with no evidence is refused; `matchLessons` respects the character budget.

### E2 Reflection (proposals; still no injection)

- [x] `packages/durable`: a `reflect` queue and `reflect-conversation { conversationId, seq }`; result
  `{ outcome: "entry" | "no_entry"; lessonId: string | null }`. `services/worker`: the lane
  (`maxRunningReflections`, default 1), the config key, the handler.
- [x] `packages/experience/src/prompt.ts`: the curator's system prompt, in git, carrying the paper's contract — at most
  one entry, `cue` is the shape of the situation, `lesson` is the operation and names its component, evidence cites the
  contrast, `NO_ENTRY` when nothing isolates; "too generic is useless, too specific never fires again"; facts are
  anchored to this workspace, procedure is scoped to the domain.
- [x] `services/worker/src/service/reflection.ts`: read the turn (messages, trace, tool errors, guardrail blocks,
  outcome), run the curator through `AgentRuntime`, ask `JudgmentProvider` for the `verdict` (`choice`) and
  `confidence` (`score`), then upsert or record `no_entry`. A curator run that fails is a retry, never a partial lesson.
- [x] `POST /v1/experience/reflect` (`{ conversationId, seq }`, scope `admin`, 202 `{ id }`) and
  `GET /v1/experience/reflections/:id` for the console to poll; the id is a `reflect-conversation` task.
- [x] Tests: a scripted harness yields one lesson with evidence; a `NO_ENTRY` curator yields a `reflections` row and no
  lesson; a duplicated spawn writes once; a contradicting reflection supersedes; the reflector never sees a grader,
  rubric or score (there is none in a tenant's data, and the prompt says so).

### E3 The console (the review loop; still no injection)

- [x] `packages/contracts/src/experience.ts` (and its test): `LessonSchema`, `LessonSummarySchema`,
  `ListLessonsQuerySchema`, `ListLessonsResponseSchema` (with `counts` for the inbox badge), `UpdateLessonRequestSchema`,
  `RejectLessonRequestSchema` (`reason` ∈ `too_generic`, `too_specific`, `wrong_component`, `not_true`,
  `already_known`, `not_worth_it`), `ReflectRequestSchema`.
- [x] The api (`services/api/src/service/experience.ts`, routes under `/v1/experience`, scope `admin`, audited by id):
  `GET /v1/experience/lessons` (status, kind, component, scope, `q`, cursor), `GET /v1/experience/lessons/:id` (with its
  evidence refs), `PATCH` (edit cue/lesson/kind/component/scope), `POST .../accept`, `POST .../reject`,
  `POST .../retire`. A lesson is never edited by a client after retirement.
- [x] `services/console/src/service/memory.ts`: `lessons`, `lesson`, `proposals`, `acceptLesson`, `rejectLesson`,
  `editLesson`, `retireLesson`, `reflect`. All through the api with the session token, like `studio.ts`.
- [x] Routes: `/dashboard/memory` (a `SectionShell` list pane as in Studio: tabs Review, Library, Retired; filters;
  one cue per row; the pending count) and `/dashboard/memory/:id` (the case file: cue, lesson, kind, component, scope,
  verdict and confidence, evidence links into Chats, an edit form with the lint, and accept/reject/retire). Server
  actions in `services/console/src/app/dashboard/memory/actions.ts`.
- [x] Chats: a **Reflect on this turn** action beside a turn in `services/console/src/app/dashboard/chats/[chatId]/thread.tsx`
  (a server action that posts `/v1/experience/reflect` and refreshes), and a per-turn marker once the read model carries
  it. The thread's existing `chatStatusAction` shows the turn is running; the reflection's own status is a small poll.
- [x] Nav: a `Memory` entry in `services/console/src/app/dashboard/layout.tsx`, badge from the list's `counts.pending`.
  Overview: one card, "lessons awaiting review".
- [x] The lint runs in the edit form and again on accept (server-side): dates, ids and amounts in a cue are
  `too_specific`; a phrase like "be careful" or a lesson naming no component is `too_generic`; a cue within 0.92 cosine
  of a live lesson is `already known` with a link to it.
- [x] Tests: the console service against a stubbed api (list, accept, reject, edit, retire, reflect); the pages render a
  proposal and a case file; an edit that the lint rejects does not reach the api.

### E4 Injection (turns it on)

- [x] `experience_settings { enabled, mode }` (`shadow` or `inject`) behind `GET`/`PUT /v1/experience/settings`
  (scope `admin`, audited). Default `enabled` false.
- [x] `runTurn` (`services/worker/src/service/turn.ts`): before building the `AgentRun`, resolve the scope from the
  conversation (`prompt_name`, `external_user_id`), embed the turn's user text, `matchLessons`, and append the block to
  `system` under a hard budget (`EXPERIENCE_BUDGET_CHARS`, default 1 200): one line per lesson,
  `[kind · component] cue → lesson`. In `shadow`, log the block's lesson ids and length and inject nothing.
- [x] `GET /v1/experience/preview` returns the exact block for the current lessons of a conversation, with its character
  count, for the console's "what the agent will see".
- [x] Effect counters: a lesson injected into a turn increments `uses`; the turn's outcome (or a chat's thumbs) increments
  `wins` or `losses`. Do not show a rate below ten uses.
- [x] Tests: injection is the lesson block and nothing else; the budget drops whole lines, never half a line; a
  `proposed` lesson never appears; shadow writes no message difference; a turn with no lessons is byte-identical to
  before.

### E5 Evaluation and background reflection

- [x] After `run-turn`, spawn `reflect-conversation` beside `enqueueIndexing` in the same transaction, only when
  `enabled`; `MAX_REFLECTIONS_PER_TURN` is one and the idempotency key is `reflect:<conversationId>:<seq>`.
- [x] The effect view (`/dashboard/memory/effect`): admission rate, `confounded` share, characters injected per turn,
  stale lessons (no application in 30 days), contradictions awaiting a decision. Charts reuse the console's existing
  patterns.
- [x] Probe replay for turns whose tool calls were all `readOnly`: rebuild the `AgentRun` twice (base, base + one
  lesson), compare with `JudgmentProvider`, store a `contrast` evidence row. A turn with any other tool is never replayed.
- [x] Studio bridge: accepting a `component: system` lesson creates a **draft** prompt version (the lesson spliced into
  the system text), never a publish; the existing draft bar and chat playground test it.
- [x] Ablation: choose a lesson and a set of past conversations, replay with it off and on, and show the delta with its
  sample size.

## Not in this plan

Automatic prompt rewriting or publishing, probe replay of a turn that wrote (a non-read-only tool), sharing lessons
between installs or tenants, an ANN index (ADR 0021's trigger), and any change to model weights.

## Log

- 2026-12-03 Planned. Read Harness²'s source (`core/library.py`, the experience reflector prompt) and the console's
  Studio and Chats patterns. Found: the paper's reflector prompt already states the specificity rule this plan's lint
  enforces, and its library is retrieved by domain scope plus an index rather than embeddings, which is why E1 scopes
  before it ranks.
- 2026-12-03 E1: built `@kerby/experience` (`0001_experience.sql`, types/caps, repo with deferrable `superseded_by` FK
  for atomic cue-slot swaps, `matchLessons` exact cosine/keyword scan under a whole-line character budget, pure
  `lintLesson`), wired `experienceMigrationsDir` after `search` in `tenantMigrationDirs` and `ARCHITECTURE.md`, and
  verified both on real Postgres tests and on a live Compose install (`experience/0001_experience.sql` applied, tables
  owned by the tenant role, `experience_settings` defaulted to `enabled = false`).
- 2026-12-04 E2: added the `reflect` queue and `reflect-conversation` task (`durable/0005_reflect_queue.sql`) with its
  own lane (`MAX_RUNNING_REFLECTIONS`, one per tenant) and handler; `packages/experience/src/prompt.ts` holds the
  curator prompt and a reply parser that throws on anything but one valid lesson or `NO_ENTRY`, so a failed curator is
  a retry. `services/worker/src/service/reflection.ts` reads the turn by time (messages, trace, tool errors, guardrail
  blocks, outcome), runs the curator with no tools, then asks the judgment for `verdict` (`choice`) and `confidence`
  (`score`); the scope is the conversation's prompt, else its end user, else the workspace, and the curator model is
  `experience_settings.curator_model`, else the conversation's model. The whole body is one step and a turn's stored
  reflection answers a repeat before the curator is called; a same-cue, different-operation lesson supersedes (keeps
  both rows), identical text only adds evidence. `POST /v1/experience/reflect` (admin, audited by id) refuses a seq
  that is not a user message (400) and a turn still running (409), and `GET /v1/experience/reflections/:id` reports
  pending/running/completed/failed. Tests on real Postgres: entry with evidence, `NO_ENTRY`, write-once, supersede, and
  the curator sees the turn only; the api test covers the idempotent id, polling, 400/409/404. Verified on a fresh
  Compose project: 202 with one id for two clicks, the worker claimed the task on the `reflect` lane, and a failed
  curator left no `lessons` or `reflections` row and reported `failed` (the dev fake model cannot answer the curator
  prompt; the entry path was observed in the integration tests with the scripted curator and judgment).
- 2026-12-04 E3: contracts, the api's review routes (list with filters/q/cursor/counts, case file, PATCH, accept, reject,
  retire; admin and audited by id), the console's Memory inbox and case file, the nav badge and overview card, and
  "Reflect on this turn" with its poll. The edit form runs the pure lint before any request, so a rejected edit never
  reaches the api; accept runs it again, with the nearest live neighbour when the cue has an embedding. Reflection now
  embeds each proposed cue with the tenant's search model (remembered in `experience_settings`) so that check has a
  neighbour; with no model it stays keyword-only, as the open question allowed. `make check` and `make test` green (748
  tests); on a fresh Compose project (`kerby-e3`) the inbox listed two proposals, a bad edit showed both field errors
  without a request, accept moved one to the library and updated both badges, search and the reason-filtered reject
  moved the other to Retired, and the chat's reflect button polled the task the worker claimed (the dev fake model
  cannot answer the curator prompt, as in E2).
- 2026-12-04 E4: injection is live behind `experience_settings` (`enabled` false, `mode` shadow/inject) at
  `GET|PUT /v1/experience/settings` (admin, audited). `runTurn` resolves the conversation's scopes, embeds its user text
  with the model a reflection remembered in `experience_settings` (keyword-only without one), matches live in-scope
  lessons under the 1 200-character budget,
  and appends only the formatted lines after the user-message guardrails, before the `AgentRun` is built; a retrieval
  failure logs and leaves the turn untouched (`services/worker/src/service/experience.ts`). Shadow logs ids and length
  and injects nothing. `uses` and the outcome's `wins`/`losses` are counted inside Absurd steps, so a retried turn
  counts once; the case file shows a rate only from ten uses. `GET /v1/experience/preview` asks a worker
  `preview-experience` task (the interactive `search` lane, since only a worker opens the embedding key) for the exact
  block and its character count. `make check` and `make test` green (758 tests); on a fresh Compose project
  (`kerby-e4`) preview returned the 129-character lesson line with injection off, inject counted one use and one win,
  shadow logged the same line and counted nothing, a proposed lesson stayed out of the block, and the control audit
  held both settings PUTs.
- 2026-12-04 E5: a finished turn now queues its index and, with experience enabled, one background reflection in the
  same tenant transaction (`services/worker/src/service/follow-up.ts`; `MAX_REFLECTIONS_PER_TURN` is one, keyed
  `reflect:<conversationId>:<seq>`). `experience/0002_effect.sql` adds `experience_turns`, one row per turn with the
  block's line count and characters, written in an Absurd step in shadow and inject mode; `readExperienceEffect`
  aggregates admission (entries over reflections), the `confounded` share of current lessons, characters per turn over
  thirty days, live lessons unapplied for thirty days, and superseded lessons whose replacement is still proposed.
  `GET /v1/experience/effect` and `/dashboard/memory/effect` show them with the console's bar pattern. Probe replay
  (`probe-lesson`) rebuilds a finished turn's `AgentRun` twice — base, then base plus one lesson line — but only when
  every tool it called is still offered and read-only; a write tool called during the replay answers an error instead
  of running. The comparison is a calibrated `choice` and lands as a `contrast` evidence row with ids and sizes only.
  The case file probes each evidence turn. Ablation (`ablate-lesson`) replays up to ten conversations' newest turns and
  reports better/same/worse/confounded with the sample size and `(better - worse) / samples`; the effect view chooses
  the lesson and conversations. Accepting a `component: system` lesson scoped to `prompt:<name>` appends its line to
  that chat prompt's draft (never a publish) and logs rather than undoing the accept if the draft cannot be saved.
  `make check` and `make test` green (771 tests). On a fresh Compose project (`kerby-e5`) the effect route answered
  with null rates, enabling inject recorded a zero-character `experience_turns` row and spawned the turn's
  `reflect-conversation` task, accepting the system lesson turned `support`'s draft to revision 1 with the lesson line
  and no versions, and the probe/ablation routes answered 202 and reported a task (`skipped` for the ablation, and the
  probe sleeping, because the development fake model has no judgment key, as in E2).
