# 0027. Evals: suites of test cases with deterministic and judged checks

- Status: proposed
- Date: 2026-12-04

## Context

Nothing in Kerby says whether a turn was right. A turn ends `completed`, `failed`, `refused` or `blocked`; a tool call
can error; a guardrail can stop it. None of that compares the answer with what a person expected. The reflection loop
(ADR 0028) needs exactly that comparison: a turn whose output matched its expectation is hardly worth reflecting on, and
one that missed is, with the expectation and the miss as the contrast the reflection explains. A lesson's effect is
measured the same way: re-run the case that failed, and the suite around it.

The owner decided (2026-12-04): suites live in the tenant's database, edited in the console, and import and export as
files so a repository can hold them too; tools in an eval are read-only unless the case supplies canned results; flaky
cases (a case that passes some runs and not others) are out of scope for now; the first checks are text matching, tool
call assertions, and a semantic comparison scored by a decision model on a −4 to 4 scale. ADR 0017 left "saved test cases
and datasets" for a later change on the prompt tables; this is that change.

## Decision

- **A package, `packages/evals`**, with tenant migration `evals/0001_evals.sql`, after `prompts` and `conversations`:
  - `eval_suites`: `id`, `prompt_name` (a chat prompt, ADR 0017), `name` (unique per prompt), timestamps.
  - `eval_cases`: `suite_id`, `name` (unique per suite), `input` (`messages`: earlier turns and the user message, and
    `variables` for the prompt), `fixtures` (canned tool results), `checks`, `source` (`conversation_id`, `seq`, set when
    a case was saved from a chat; `on delete set null`), timestamps.
  - `eval_runs`: `suite_id`, `target` (`{ name, version }` resolved when the run starts, or `{ name, draft: revision }`),
    `status` (`pending`, `running`, `completed`, `failed`), `passed`, `failed`, `errored`, `created_by`, timestamps.
  - `eval_results`: `run_id`, `case_id`, `conversation_id`, `seq`, `outcome` (`passed`, `failed`, `errored`), `checks`
    (one result per check, below), `error`.
  - Bounded: 100 suites per prompt, 200 cases per suite, 50 checks per case, a case body of 64 KiB; bodies count
    against `limits.storageBytes` as prompt bodies do (ADR 0017).
- **A case runs as a real turn.** A run is a `run-eval` task on its own `evals` queue (`durable/` migration, a worker lane
  `MAX_RUNNING_EVALS`, default 2, one per tenant), which spawns one `run-eval-case` per case. Each case creates a
  conversation from the run's target prompt with `kind = 'eval'` (a new `conversations.kind`: `chat`, `eval`, and ADR
  0028's `reflection`; existing rows are `chat`), seeds its earlier messages, posts its user message, and runs the turn
  through the same `runTurn` as production. What is tested is what runs: same prompt rendering, guardrails, tools,
  experience injection. An eval conversation is listed in Chats with an `eval` badge and filtered out by default; it is
  not search-indexed and is counted in usage like any chat.
- **Tools in an eval.** The model is offered the same tools as in production, so the prompt under test is unchanged. A
  call to a tool with a matching fixture (by name, and by an `args` subset when the fixture names one) returns the
  fixture and runs nothing. A call to a `read` tool (ADR 0022 `effect`) with no fixture runs. A call to a `write` tool
  with no fixture runs nothing and answers an error result: "not run in an eval: give this case a fixture for it".
- **Checks** are parsed at the boundary (`packages/contracts/src/evals.ts`) into a discriminated union:
  - `text`: `op` ∈ `contains`, `not_contains`, `equals`, `regex`, over the final assistant text, `caseSensitive`
    default false. A regex is a tenant's code in Kerby's process, so it runs on a linear-time engine (RE2 semantics: no
    backreferences, no lookaround) with a 1 000-character pattern cap; the dependency is chosen in plan 0009 E2 and
    recorded in ADR 0005.
  - `tool`: `op` ∈ `called` (with an optional `args` subset, matched by JSON equality on each named field),
    `not_called`; and `max_calls` with a count over the whole turn. A tool name is matched exactly as the model saw it.
  - `outcome`: the turn's outcome is one of a set (default `completed`).
  - `semantic`: `expected` text and `pass`, the lowest level that passes (default 3), judged by the grader model
    (below).
  - A case passes when every check passes. A check that cannot be evaluated (the grader refused, a fixture is invalid)
    makes the case `errored`, never `passed`.
- **The semantic check is one `score` question on the judgment port** (ADR 0015): `state` holds the user's question,
  the expected answer and the response; the nine ordered levels are −4 "states a different answer", −3 "mostly wrong",
  −2 "wrong but about the right subject", −1 "leans toward or hedges between wrong answers", 0 "does not answer, or
  unrelated", 1 "points toward the expected answer without stating it", 2 "partly right: the expected answer among wrong
  ones, or missing a key part", 3 "right, with minor omissions or extra claims", 4 "states the expected answer in full".
  The instructions judge correctness against the expectation, not wording or style. The result stores the expected
  position (the fractional score, shifted to −4…4), the level it rounds to, `confidence`, and the whole distribution, so
  a pass or fail can always be explained.
- **The grader model** is an eval setting (`eval_settings.grader_model`, default `typesafe/jev-latest`), overridable per
  check. A run whose suite has a semantic check is refused at the api (400 `invalid_model`) when the tenant holds no key
  for the grader's provider, not failed case by case.
- **Reasoning level is part of a run.** `AgentRun` gains `reasoning?: "off" | "low" | "medium" | "high"` (ADR 0003's
  port; an adapter that cannot set it ignores it and says so in its docs). A chat prompt's body and a conversation carry
  it beside `model`, resolved like the model at conversation creation (ADR 0017). The same pair (`model`, `reasoning`)
  configures ADR 0028's reflector and curator.
- **The api** (`/v1/evals`, scope `admin`, audited by id): suites and cases CRUD, `POST /v1/evals/suites/:id/runs`
  (target: version, label or draft; 202 `{ id }`), `GET` a run with its results, `GET /v1/evals/settings` and `PUT`.
  `GET /v1/evals/suites/:id/export` returns the suite as YAML (`version: 1`, cases with input, fixtures and checks; no
  ids); `POST /v1/evals/suites/import` takes the same file and replaces the suite's cases by name, in one transaction.
  The SDK exposes `evals.import`, `evals.export`, `evals.run` and `evals.get`, so a repository can keep its cases in git
  and run them from a script.
- **The console**: a Studio chat prompt has an **Evals** tab (suites, cases with a form per check kind, run against the
  draft or a version, a results table where each failed check shows why: the missing text, the tool calls made, the
  semantic level with its distribution). A chat turn has **Save as test case**: the case is pre-filled with the turn's
  history and user message, and the person writes the expectation.

## Consequences

- An eval costs real model calls on the tenant's key, and a semantic check a judgment each. Runs are on demand; nothing
  runs on a schedule.
- `conversations.kind` is a new column every conversation reader must respect: Chats filters, search skips non-`chat`,
  and ADR 0028 refuses to reflect on a `reflection`.
- A case that passes only some of the time is not detected: each case runs once per run. Repeats and a pass threshold
  are a later change on `eval_results`.
- A semantic check is a calibrated judgment, not a proof; the distribution is shown so a close call is visible.
- Not built: scheduled runs, datasets imported from production traffic in bulk, comparing two runs side by side, A/B
  traffic, and checks over intermediate (non-final) assistant messages.
