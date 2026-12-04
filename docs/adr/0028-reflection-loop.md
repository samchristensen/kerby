# 0028. The reflection loop: a reflector agent, a curator agent, and everything observable

- Status: proposed
- Date: 2026-12-04
- Amends: [ADR 0026](0026-experience-library.md)

## Context

ADR 0026 built the experience library: typed, scoped lessons, a reflection task, a review inbox, and injection behind a
setting. A review of plan 0008 (2026-12-04) found that the reflection is one curator call that reads a turn and writes a
lesson, with nothing that tests whether the lesson is pitched at the right level: the lint never runs on its output, the
judgment asks whether the lesson helped rather than whether it generalizes, and the curator never sees the library, so
repeated lessons accumulate instead of condensing. A model that reflects on its own mistake tends to land either too
specific ("because this order had this id, do this") or too generic ("be more careful"), and Harness²'s negative result is
that unfiltered reflections make an agent worse.

The review also found that much of what the loop does cannot be seen afterwards: which lessons a turn saw, how a lesson
came to say what it says, why a reflection produced nothing, and an automatic supersede that silently drops a live lesson.

The owner decided (2026-12-04):

- **Observability over gating.** Every step the agents take must be viewable afterwards. A person approving each lesson is
  a separate, optional control: a toggle between human and automatic approval, automatic in local development.
- **Three agents.** The chat agent does the task and answers the user. When reflection is on, a second agent (the
  reflector) reflects on the finished turn in its own conversation, without delaying the answer. It may propose a lesson
  or a tool. A lesson goes to a third agent (the curator) behind an ordinary tool call. The curator, mildly skeptical,
  questions the proposal five-whys style until it is at the right level of specificity. It then decides on its own
  whether the lesson is new, the same as a known lesson (weight goes up), or a refinement of one. The reflector is only
  told it was recorded.
- **Each agent has its own model and reasoning level.**
- **Reflection is on by default, trivial to turn off, and sampled.** It runs at a high rate while a prompt is being
  developed and at a low rate or not at all in production.
- **A failed eval check (ADR 0027) is the clearest reason to reflect.** A passing case is hardly ever worth it.
- **Local development uses real model keys.** The fake model is not extended for this loop.

## Decision

### Sampling: which turns are reflected on

- `experience_settings` splits into two independent switches:
  - `reflection_enabled`, default **true**.
  - `injection_enabled` and `mode` (shadow or inject), as in ADR 0026, default false.

  Reflecting and injecting no longer share one flag.
- **A turn's class** is decided after it finishes, in `enqueueAfterTurn`:
  - `failed_check`: an eval case that failed or errored.
  - `signal`: the turn ended `failed` or `refused`, a tool call returned an error, or a guardrail stopped a tool call.
    A blocked user message is not the agent's mistake and is not a signal.
  - `passed`: everything else.
- Each class has a sampling rate in 0…1. The defaults are `failed_check` 1, `signal` 1 and `passed` 0. A chat prompt can
  override all three (`reflection_overrides`, keyed by `prompt_name`).
- The draw is deterministic: `hash(conversationId:seq)` is compared with the rate, so a retried turn decides the same
  way.
- `reflection_decisions` records every finished `chat` or `eval` turn: its class, the rate that applied, and whether it
  was sampled. "Why was this turn not reflected on?" always has an answer.
- `reflection` conversations are never classified or reflected on.

### The reflector

- The `reflect-turn` task (on the `reflect` queue, idempotency key `reflect:<conversationId>:<seq>`) creates a
  conversation with `kind = 'reflection'` (ADR 0027). Its `reflects` column points at the source turn (conversation id
  and seq). The first user message holds the source turn:
  - its messages, trace, tool errors, guardrail blocks and outcome;
  - for an eval case, the case's checks with what was expected, what happened, and the semantic level and distribution.
- The reflection turn then runs through the ordinary `runTurn`. Its transcript, trace, streaming and Chats view are the
  same as any chat's.
- A reflection conversation gets:
  - the reflector's model and reasoning level;
  - a system prompt kept in git (`packages/experience/src/prompts/reflector.md`);
  - no tenant tools;
  - no experience injection;
  - no follow-up work.
- Its tools are built-ins of the reserved `kerby` server (ADR 0022):
  - `kerby/propose_lesson`: the mistake in the reflector's own words, why it happened, and a proposed cue, lesson, kind,
    component and scope. The reply is either `recorded` or a question.
  - `kerby/propose_tool`: a tool that would have made the turn easier, faster or cheaper, with its name, purpose, inputs,
    and the evidence from the turn. Proposals land in `tool_proposals` for a person to read. Kerby cannot build a tool
    (tools are MCP servers an admin registers), so a proposal stays a suggestion.
  - Ending the turn without a proposal is a normal outcome.
- At most one lesson is recorded per reflection. After `recorded`, `propose_lesson` answers that this reflection already
  recorded one.

### The curator

- `propose_lesson` runs the curator inside the tool call's Absurd step. A retried turn therefore gets the stored answer
  and does not ask twice. The curator is an `AgentRuntime` run with:
  - the curator's model and reasoning level;
  - a system prompt in git (`packages/experience/src/prompts/curator.md`);
  - no tools;
  - a JSON reply parsed at the boundary.
- It is given:
  - the proposal and the earlier rounds of this reflection;
  - the source turn's summary and any eval diff;
  - the deterministic lint (ADR 0026, now run on every proposal);
  - the nearest live and proposed lessons in scope, with their ids, text and `observations`;
  - **a firing measurement**: how many of the last 200 user messages in the proposal's scope the cue would have matched,
    with three examples. This uses the same retrieval and floor as a live turn.

  A cue that would only ever match its own turn is too specific. One that matches most turns is too generic. The
  curator's skepticism comes from these facts, not from being told to be skeptical.
- It replies with one of:
  - `ask`, with `question` and `direction`:
    - `why`: dig toward the cause, which usually generalizes.
    - `narrow`: when exactly does this apply, which makes the lesson more specific.

    The reflector receives the question as the tool result and may revise.
  - `accept`, with `action` and the final cue, lesson, kind, component and scope. The curator may tighten the wording.
    `action` is one of:
    - `new`.
    - `corroborate`, with a `lessonId`: the lesson is already known.
    - `refine`, with a `lessonId`: a better statement of a known lesson.
  - `decline`, with a reason: there is nothing learnable at any level. The reflector is told it was not recorded and why.
- Rounds are capped at five, counted per reflection. A sixth proposal is declined ("no agreement in five rounds") without
  calling the curator.
- The reflector sees `recorded` for every `accept`, whatever the action. The curator's actual decision, its rationale,
  and each round's lint and firing facts are stored in `curation_rounds` and shown to a person. Nothing the curator
  decides is hidden from the operator, only from the reflector.

### What an accepted lesson does

- `new` inserts a lesson. With `approval = auto` it is `live`; with `human` it is `proposed`.
- `corroborate` adds an evidence row and raises `observations` by one. It does not change the text.
- `refine` creates a new revision of the lesson:
  - with `auto`, the revision replaces the live text;
  - with `human`, the revision is pending and the live text stays until a person accepts it.
- The supersede pointer is removed (`superseded_by` and its index). A contradiction is a refinement with history, so no
  automated path can take a live lesson out of retrieval without a recorded event, and a rejected refinement leaves the
  lesson as it was.
- The lesson write, its evidence, its `lesson_events` rows, the curation round and the `reflections` row are one
  transaction. A crash between them cannot write a lesson twice.
- `approval` is `human` or `auto`, a tenant setting toggled in the console. A new tenant takes its default from the
  install's `EXPERIENCE_APPROVAL` (`human` unless set; the Compose dev stack sets `auto`).

### Weight and effect

- `verdict` and `confidence` are removed. They were a judgment of one turn and are replaced by:
  - `observations`: the number of separate reflections that arrived at this lesson. It is the lesson's weight and ranks
    retrieval after similarity.
  - `uses`: injections only.
  - `wins` and `losses` are removed. The effect is measured by evals (below).
- **The effect comes from evals.** When a lesson learned from a failed eval case goes live (new or refined), the worker
  re-runs that case against the same target and records `measured` on the lesson with the case outcome before and after.
  A person can re-run the whole suite from the case file to check for regressions. A run that included the lesson is
  linked from the lesson's timeline.

### Everything is viewable

- **`lesson_events`** is appended on every change:
  - created, revision proposed, refined, corroborated, accepted, rejected, edited, retired, measured, embedded;
  - with the actor (`reflection:<id>`, `curator`, `user:<id>`, `key:<id>`, `eval_run:<id>`), the source turn, and the
    before and after values.

  It is tenant content in the tenant database. The control audit still holds only ids.
- **`experience_turns`** gains the injected lesson ids, their revisions, and the exact block text.
  - It is written from one checkpointed `experience:block` step that returns `{ mode, lessons: [{ id, revision }] }`. A
    retry rebuilds the block from those revisions, so the record, the `uses` counter and what the model saw always
    agree.
  - The block is delimited: a fixed header and footer that count toward the budget, and nothing at all when no lesson
    matched.
- **`reflections`** records every attempt, including failures (`outcome` ∈ `recorded`, `declined`, `nothing_proposed`,
  `failed`, with the error), and links to the reflection conversation and its curation rounds.
- **The console:**
  - A chat turn shows the lessons it saw (each linked) and its reflection decision (class, rate, sampled), with a link to
    the reflection conversation.
  - A reflection conversation shows each `propose_lesson` round with the curator's private decision and facts inline.
  - A lesson's case file is a timeline of its events, evidence, measured effect, and the reflections that observed it.
  - A tool-proposals list.
  - Reflection settings: the on/off switch, rates and overrides, approval mode, and the reflector's and curator's model
    and reasoning.

### Retrieval fixes from the plan 0008 review

- Semantic matches need a similarity floor (`experience_settings.min_similarity`, default 0.35).
- Keyword matching uses an OR query over the message's terms, ranked by `ts_rank_cd`.
- A lesson with no embedding is matched by keyword in the same query.
- A lesson is embedded whenever its cue changes (created, refined, edited), so the 0.92 "already known" check and
  semantic retrieval always have a vector.

## Consequences

- **Cost.** Reflection is on by default, so a tenant pays for the reflector and up to five curator runs on every sampled
  turn. The default rates sample only failures and signals. Usage is recorded per run, and the effect view shows
  reflection cost per day, so the price is visible before anyone raises the `passed` rate.
- **Clean cutovers.** These replace ADR 0026's one-shot curator, which go in the same change as their replacements:
  - `CURATOR_SYSTEM_PROMPT` and `parseCuratorReply`;
  - `reflect-conversation` (replaced by `reflect-turn`);
  - `superseded_by`;
  - `verdict` and `confidence`;
  - `wins` and `losses`.

  Probe replay and ablation stay as ADR 0026 built them, to be reconsidered once evals measure effect.
- **The curator can be talked round.** A reflector and a curator on the same model may agree too easily. This is
  mitigated by separate model settings, deterministic facts in every round, and a person seeing every round.
- **Weight can be gamed by repetition**: the same failure reflected on many times raises `observations`. A reflection is
  keyed per turn, so only distinct turns count.
- **Development needs a real key.** A stack on the fake model runs no reflection, and that is deliberate.
- **Not built:**
  - building or registering a proposed tool;
  - reflecting across several turns at once;
  - merging two existing lessons into one;
  - automatic retirement of lessons with no measured effect.

## Amendment: what building the curator settled (2026-12-04)

- **A curator that fails is not a round.** A curator run that errors, or a reply that is not one of the three JSON
  shapes, answers the reflector with an error (`not recorded: the curator could not answer ...`) and records no round,
  since nothing was decided; the reflector's transcript shows it and the log names the reflection. Only decisions are
  rounds.
- **An accept the library refuses is still a round.** When the curator accepts and the write fails (the library is
  full, the cue's slot is taken, the named lesson is gone or retired), the round is `accept` with no `lesson_id` and the
  reason at the end of its rationale; the reflector reads `not recorded: <reason>`, and the reflection can propose again.
- **Firing is measured over the chat search index.** Only `search_chunks` holds message text and vectors in Postgres,
  so the window is the newest 200 indexed user messages of chats in the proposal's scope (eval and reflection
  conversations are never indexed). A message fires when any of its chunks does, by cosine at or above `min_similarity`
  where the chunk has the cue's model, else by any shared word. Before a chat is indexed, its message is not counted.
- **Usage.** Each curator answer is billed under `curator:<reflection>:<call>:<attempt>:<n>`, so a retried attempt's real
  spend counts. The reflector's turn is billed as any turn is, per persisted answer (`<conversation>:<seq>`): an answer is
  persisted once, and one that never was is not billed on any path.
- **The fake model runs reflection.** A development stack samples, opens the reflection conversation and runs the
  reflector, which echoes and proposes nothing (`nothing_proposed`). That proves the loop's plumbing on the stack;
  proposing and curating still need a real model.
- **A run that measures a lesson sees the library and is not reflected on.** An eval run linked to a lesson
  (`eval_runs.lesson_id`) injects live lessons as `inject`, whatever the tenant's injection switch and mode: measuring a
  lesson the model never sees would always read `failed → failed`. Its failures are not sampled for reflection, which
  would feed the lesson being measured round and round. The re-run of the case starts in the curator's accept
  transaction when the lesson goes live there (`auto`), and after a person's accept otherwise; `POST
  /v1/experience/lessons/:id/measure` runs the whole suite. The `measured` event is written once per run when it
  completes: the case's outcome before and after, or the suite's totals.
