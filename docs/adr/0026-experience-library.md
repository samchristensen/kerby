# 0026. Experience library: lessons the agent keeps, curated from its own turns

- Status: proposed
- Date: 2026-12-03

## Context

A turn is forgotten when it ends. A person can read a bad turn and fix the prompt by hand, but the fix is a paragraph in
a document: not scoped, with no evidence, and nothing says whether it worked.

Harness² (Google Cloud AI Research, arXiv 2610.14224) makes this two loops over a frozen model. For one task it proposes
harness edits, probes them by executing, and composes the harness from the behavioral contrast; after the task a
reflector writes **at most one** evidence-backed lesson into a per-domain library that later tasks read. Its most useful
result is negative: naive trajectory memory (ReasoningBank) scored _below_ the base harness, because raw reflections are
mostly noise. What makes the library work is a type system, an admission gate, and retrieval scoped by construction.

Kerby already has the pieces around that object: transcripts and traces (ADR 0018), calibrated judgments (ADR 0015),
embeddings and pgvector (ADR 0021), versioned prompts (ADR 0017), durable tasks (ADR 0002). It lacks the object itself.

## Decision

- **A lesson is the unit, in `packages/experience`**, with tenant migration `experience/0001_experience.sql`:
  - `lessons`: `kind` (`fact`, `procedure`, `invariant`, `preference`), `component` (`system`, `guardrails`, `tools`,
    `memory`, `retrieval`: only what an `AgentRun` and its guardrails can actually change), `cue` (the shape of the
    situation, the retrieval key), `lesson` (the checkable operation, naming its component), `scope` (`global`,
    `prompt:<name>`, `user:<externalUserId>`), `status` (`proposed`, `live`, `retired`), `verdict` (`helped`, `hurt`,
    `no_observed_effect`, `confounded`), `confidence`, `uses`, `wins`, `losses`, `superseded_by`, `embedding halfvec`,
    `embedding_model`, `cue_key`, timestamps.
  - `lesson_evidence`: one row per supporting observation, by reference (`conversation_id`, `seq`) and kind (`adopted`,
    `contrast`, `application`), with the edit row as JSON. Text stays where it already lives; nothing is copied.
  - `reflections`: every attempt, including `no_entry`, so the admission rate is measurable.
  - `experience_settings`: one row, `enabled` false, the curator model and the embedding model.
- **Admission is gated.** At most one lesson per reflection and `no_entry` is a normal outcome; a lesson without an
  evidence row is refused by the repo, not by the prompt. A verdict of `confounded` is expected and preferred where one
  rollout is all the evidence there is.
- **Idempotency is structural.** A unique partial index on `(scope, component, cue_key)` where the lesson is live
  (`status <> 'retired' and superseded_by is null`) makes a reflection an upsert: more evidence raises `uses` and
  `confidence`, a contradiction sets `superseded_by` and keeps both rows, a retired lesson leaves the index. The task's
  idempotency key is `reflect:<conversationId>:<seq>`.
- **A reflection is a durable task**, `reflect-conversation` on its own `reflect` queue, so it never takes a turn's slot
  or an index's. It runs on demand from the console from the first milestone, and after a turn only when the tenant
  enables it.
- **The curator is a built-in prompt in git and the verdict is a judgment.** The reflector is an ordinary `AgentRuntime`
  run (no new adapter) whose prose is the `cue` and `lesson`; the `verdict` is a `JudgmentProvider` `choice` and the
  `confidence` a `score`, so trust is calibrated rather than self-assessed (ADR 0015).
- **Proposals never reach a turn.** Only `status = 'live'` lessons are retrievable, and a person accepts them in the
  console: humans steer; a human merges.
- **Retrieval is scoped and bounded.** `matchLessons` filters live, in-scope lessons, ranks cosine neighbours of the
  turn's user text against `cue`, and returns at most `limit` under a character budget. Injection is a delimited block in
  `AgentRun.system`, off until the tenant enables it; a shadow mode records what would have been injected and injects
  nothing.
- **The console is the review surface.** Lessons cross the api like prompts (`packages/contracts/src/experience.ts`,
  routes under `/v1/experience`, scope `admin`, audited by id): `/dashboard/memory` is the review inbox and library and
  `/dashboard/memory/:id` is the case file, with the evidence, the verdict and accept/edit/reject/retire. A chat's turn
  carries a "reflect on this turn" action and a marker when it produced a lesson. Accepting a `component: system` lesson
  creates a Studio draft, never a publish.
- **Tenancy and privacy.** A lesson is tenant content in the tenant's database; logs carry the tenant id, never a cue or
  a lesson. Storage is bounded by `MAX_LESSONS` and a text cap instead of `storedBytes`, as chat chunks are (ADR 0021).
- **No ANN index yet**, on ADR 0021's trigger: 100 000 rows or a 500 ms query.

## Consequences

- The library can hurt. A wrong lesson injected every turn is worse than no library, so acceptance is a person's, the
  injection block has a hard character budget, and the effect view ships before enablement does.
- A reflection is a model call, and a probe is two. Both are off by default, on their own queue, and bounded by the
  tenant's model key and turn limits.
- Lessons are derived from message content, so they inherit the conversation's privacy and are deleted with it only by
  an explicit purge: `lesson_evidence` cascades with its conversation, a lesson whose evidence is all gone stays until
  retired.
- Harness²'s evidence is the authors' own on document-heavy benchmarks, with no correctness oracle. Here the probe can
  use executable signals (a failed tool call, a guardrail block, a turn outcome) only where they exist, and a written
  judgment elsewhere.
- Plan 0008 E5 adds the measurement side: a per-turn injection record (`experience_turns`), the effect view, probe replay of
  read-only turns, an ablation over past conversations, and a Studio draft when a system lesson is accepted. Each is
  described there rather than changing this decision.
- Not built: automatic prompt rewriting or publishing, replay of a turn that wrote (a non-read-only tool), cross-install
  sharing, any change to model weights.

## Amendment: the reflection loop (2026-12-04)

[ADR 0028](0028-reflection-loop.md) replaces the one-shot curator with a reflector agent and a curator agent, makes
approval a toggle (human or automatic), turns reflection on by default behind sampling, replaces `superseded_by`,
`verdict`, `confidence`, `wins` and `losses` with revisions, `observations` and eval-measured effect (ADR 0027), and makes
every change to a lesson an event a person can read. Where the two disagree, 0028 holds.
