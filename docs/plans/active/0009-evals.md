# 0009. Evals: test cases, checks, and runs against a chat prompt

Goal: a person (or a repository, through the SDK) keeps a suite of test cases next to a chat prompt, runs it against a
draft or a version, and sees which checks passed and why the others failed. Decision: [ADR 0027](../../adr/0027-evals.md).
Plan 0010 (the reflection loop, [ADR 0028](../../adr/0028-reflection-loop.md)) depends on this: a failed check is its
clearest trigger and an eval re-run is how it measures a lesson.

## Open questions (block the named milestone)

- **Which linear-time regex engine?** A tenant's regex runs in Kerby's process. Candidates: `re2js` (pure JS port of RE2)
  or `re2` (native bindings, a build step). Recommend the pure JS one: no native build in the images. Check its age and
  maintenance (`pnpm view <pkg> time`, at least 7 days old) and record it in ADR 0005. Blocks E3's `regex` op; E3 can
  ship `contains`/`not_contains`/`equals` first.
- **Reasoning levels per provider.** How the Pi adapter maps `off`/`low`/`medium`/`high` for each chat provider it lists
  (some take a token budget, some an effort name, some nothing). Read the Pi Durable and `pi-ai` docs before E1; a
  provider with no control ignores the field and the adapter's docs say so.

## Milestones

### E1 Reasoning level on a run (port change)

- [x] `packages/agent`: `AgentRun.reasoning?: "off" | "low" | "medium" | "high"`; the Pi adapter maps it per provider
  (open question above). Update ADR 0003's port description.
- [x] `conversations.reasoning` (tenant migration in `packages/conversations`), the contracts for creating a conversation,
  and a chat prompt body's `reasoning` beside `model` (`packages/prompts`, a body migration that defaults it absent),
  resolved at conversation creation like the model (ADR 0017). Studio's chat form gets the field.
- [x] `runTurn` passes the conversation's `reasoning` into the `AgentRun`.
- [x] Tests: a conversation from a prompt takes its reasoning; the adapter receives it (faux provider); absent means
  today's behavior, byte for byte.

### E2 The store

- [x] `conversations.kind` (`chat`, `eval`, `reflection`; default `chat`), respected by: Chats listing (filter, badge),
  search indexing (only `chat`), and `enqueueAfterTurn` (no reflection of a `reflection`; plan 0010 uses the rest).
- [x] `packages/evals`: `evalsMigrationsDir` (`0001_evals.sql`: `eval_suites`, `eval_cases`, `eval_runs`,
  `eval_results`, `eval_settings` with `grader_model`), added to `tenantMigrationDirs` after `prompts`; ARCHITECTURE.md's
  tenancy table and package list. Repo functions take `TenantDb`. Caps from ADR 0027; bodies count against
  `limits.storageBytes`.
- [x] `packages/contracts/src/evals.ts` (and its test): `CheckSchema` (discriminated union `text`, `tool`, `outcome`,
  `semantic`), `EvalCaseSchema`, `EvalSuiteSchema`, `EvalRunSchema`, `EvalResultSchema`, `EvalSuiteFileSchema` (the
  YAML file, `version: 1`, no ids).
- [x] YAML import/export in `packages/evals` with the catalog's `yaml`: export is stable (same suite, same bytes); import
  replaces cases by name in one transaction and reports what was added, changed and removed.
- [x] Tests on real Postgres: CRUD, caps, import → export round trip is byte-identical, an invalid file names the case
  and field.

### E3 Running a suite

- [x] `packages/durable`: an `evals` queue (migration), tasks `run-eval { runId }` and `run-eval-case { runId, caseId }`;
  `services/worker`: the lane (`MAX_RUNNING_EVALS`, default 2, one per tenant), config key, handlers.
- [x] `run-eval` resolves the target once (version, label → version, or a draft revision), marks the run `running`, and
  spawns one `run-eval-case` per case (idempotency `eval:<runId>:<caseId>`); the last case to finish completes the run
  with its totals.
- [x] `run-eval-case`: create a `kind = 'eval'` conversation from the target (variables from the case), seed its earlier
  messages, post the user message, and run the turn through `runTurn` (spawned on `turns`, awaited by the case task).
  Fixtures and the tool policy from ADR 0027 live in `services/worker/src/service/tools.ts`, keyed on the conversation's
  kind and the case's fixtures: a fixture answers without running; a `read` tool runs; a `write` tool without a fixture
  answers the "not run in an eval" error.
- [x] Deterministic checks (`services/worker/src/service/eval-checks.ts`, pure, unit-tested): `text` (`contains`,
  `not_contains`, `equals`, `regex` on the engine chosen above), `tool` (`called` with an args subset, `not_called`,
  `max_calls`), `outcome`. Each result says why: the text that was missing, the calls that were made.
- [x] Tests: a suite of three cases runs to a completed run with the right totals; a fixture answers in place of the tool
  and the tool's server sees no call; a write tool without a fixture never runs; a retried case task does not post its
  message twice; the regex engine rejects a backreference and a 1 001-character pattern.

### E4 The semantic check

- [x] `semantic` checks run through the judgment port (`runJudgment`, as `reflection.ts` does): one `score` question with
  ADR 0027's nine levels in order, `state` = `{ question, expected, response }`. Store the shifted score (−4…4), the
  rounded level, `confidence` and the distribution; pass when the level ≥ `pass`.
- [x] `GET`/`PUT /v1/evals/settings` (`grader_model`); a check's own `model` overrides it. A run with a semantic check and
  no key for the grader's provider is refused at the api (400 `invalid_model`). A grader refusal mid-run makes the case
  `errored` with the refusal's message (scrubbed).
- [x] Tests with a stubbed judgment provider: level 4 passes at `pass: 3`, level 2 fails, a refusal errors the case; the
  distribution is stored.

### E5 The api and the SDK

- [x] `/v1/evals` routes (scope `admin`, audited by id): suites and cases CRUD, runs (start, get with results, list per
  suite), settings, `GET .../export` (YAML), `POST /v1/evals/suites/import`. Parse at the boundary; 404/409/413 as the
  prompts routes do.
- [x] `packages/sdk`: `evals.import`, `evals.export`, `evals.run`, `evals.get`; INTEGRATION.md documents the file format
  and a script that imports a directory of suites and runs them.
- [x] Tests: api tests for each route and the audit rows; an SDK test against the real api.

### E6 The console

- [x] Studio chat prompt: an **Evals** tab with suites, a case form (input messages, variables, fixtures, a form per
  check kind), run against the draft or a version, a runs list, and a results table where a failed check shows its
  reason and a semantic check its level and distribution.
- [x] Chats: **Save as test case** on a turn (pick or create the suite of the conversation's prompt; history and user
  message pre-filled; the person writes the checks). Eval conversations carry a badge and are hidden by default.
- [x] Tests: console service against a stubbed api (suites, cases, run, results, save-as-case); the results page renders a
  failed text check and a semantic check.

### E7 Proof on a real stack

- [ ] On a fresh Compose project with a real chat key and a real judgment key: a suite of at least five cases (text,
  tool, outcome and semantic, including the "which NFL team plays in Minnesota" case) runs against a draft and a
  version; one case fails on purpose and shows why; the YAML exports, is edited by hand, imports, and runs again; the
  cost of the run appears in usage. Log the numbers here.

## Not in this plan

Repeated runs and flaky detection, scheduled runs, comparing runs, bulk import from production traffic, checks on
intermediate messages, and anything that reflects (plan 0010).

## Log

- 2026-12-04 Planned with the owner after the plan 0008 review: suites in the database with YAML import/export, read-only
  tools plus fixtures in an eval, text/tool/semantic checks first, flaky cases deferred, the semantic check as one
  nine-level `score` question.
- 2026-12-04 Open question, reasoning per provider: Pi Durable 1.4 takes `thinkingLevel` on the agent (default `off`) and
  passes any other level to pi-ai as `reasoning`, which maps it per provider (OpenAI `reasoning_effort`, Anthropic and
  Google thinking budgets, OpenAI-compatible `thinkingFormat`) and ignores it for a model with `reasoning: false`. So the
  adapter passes `AgentRun.reasoning` through as `thinkingLevel`; absent and `off` send nothing. Recorded in ADR 0003.
- 2026-12-04 E1: `conversations.reasoning` (`conversations/0008`), `CreateConversationRequest.reasoning` (refused beside
  `prompt`), a chat body's optional `reasoning` (no body migration: absent already means the default), `RenderedPrompt`
  and the conversation resource carry it, Studio's Model card has a Reasoning select, and `runTurn` passes it.
- 2026-12-04 E2: `conversations.kind` (`conversations/0009`, indexed with `updated_at`); `GET /v1/conversations?kind=`
  (`chat` default, `eval`, `reflection`, `all`) and `kind` on the resource; only `chat` is indexed (follow-up skips the
  spawn, and `search_progress` is made only for a chat, which also covers a backfill); a `reflection` is never reflected
  on. The console's badge and filter land with E6's Chats change.
- 2026-12-04 E2: `packages/evals` (`evals/0001`, after prompts in `tenantMigrationDirs`): suites by prompt name, cases with
  their stored `bytes`, runs that keep the resolved prompt `body` (so a draft edited mid-run changes no case), results
  keyed `(run, case_name)` and counted into the run in the transaction that records them. `storedBytes` adds
  `eval_cases` when the table exists (a tenant one migration behind has none). Export parses through the file schema
  (schema key order) and sorts `args` keys, since jsonb keeps no key order; import compares cases the same way, keeps a
  changed case's id, and checks the quota on the whole change. `yaml` was already in the catalog (`packages/config`).
- 2026-12-04 Open question, the regex engine: `re2js` 2.10.0 (2026-11-10, MIT, no dependencies, pure JS), in ADR 0005.
  It refuses backreferences and lookaround at compile time; `(a+)+$` on 50 000 characters returns at once.
- 2026-12-04 E3: the api resolves the target and stores the prompt body (model filled in) and the quota in the run when it
  starts, rather than `run-eval` (an unknown label is a 404 at once, and the run row says what it ran from the first
  moment); `run-eval` starts it and spawns the case tasks in one step. A case task snapshots the case (input, fixtures,
  checks) into `eval_conversations` (`evals/0002`) in the transaction that makes its conversation, so the turn reads its
  fixtures there and a mid-run edit changes nothing under way; it waits for the turn by polling `readTurnEnd` every 250 ms
  (at most 15 minutes) while it holds its lease, the boring choice over adding Absurd's sleep to `RunContext`. A case
  deleted after the run started is left out of its total. Semantic checks are left unevaluated (the case `errored`)
  until E4.
- 2026-12-04 E4: the semantic check is judged inside the case's `result` step (usage key
  `eval:<run>:<case>:check:<n>`, so a retry pays once); `score − 4` is the position, rounded and clamped the level; a
  refusal leaves the check unevaluated and the case `errored` with the refusal as its error. The settings route and the
  api's refusal of a run without a grader key land with E5's routes.
- 2026-12-04 E5: `/v1/evals` routes (suites, cases, `GET .../export` as `application/yaml`, `POST /v1/evals/suites/import`
  taking the YAML body up to 16 MiB via `@kerby/serve`'s new `readText`, runs, settings), each change audited by id;
  starting a run refuses a missing chat key or a semantic check's grader key (400 `invalid_model`) before anything runs;
  `PUT /v1/evals/settings` refuses a grader without a key. SDK `kerby.evals.import|export|run|get|wait` (the transport
  learned a text body and a text answer); INTEGRATION.md §9a. `make sdk-e2e` on a Compose stack (fake model) imports a
  two-case suite, round-trips its export, runs it against a label and gets 1 passed, 1 failed with the reason.
- 2026-12-04 E6: Studio's Evals tab (chat prompts only): suites, a suite's cases, a run form (the draft, each label, each
  version), runs, a run's results refreshed while it runs, and the suite's YAML; a case editor with messages, variables,
  fixtures and a form per check kind. Chats: "Save as test case" under each user turn of a chat started from a prompt
  opens that prompt's Evals tab with the turn's history filled in (`source` kept); eval cases and reflections are hidden
  unless "Show eval cases and reflections" is ticked, and carry a badge. The results table renders in a test
  (`eval-results.test.tsx`; vitest now includes `*.test.tsx`). Observed on the Compose stack in a browser: a run against
  the draft showed the failed regex with the answer it got, a turn saved from a chat kept its source, and a run with a
  semantic check and no `typesafe` key showed the api's refusal.
