// Eval runs (ADR 0027). `run-eval` starts a run and spawns a case task each; `run-eval-case` runs one case as a real
// turn: a `kind = 'eval'` conversation made from the run's prompt body, its earlier messages seeded, its user message
// posted (which spawns the turn on `turns`, run by the same `runTurn` as production), then waits for the turn's outcome
// and checks the answer. Every write is a step or idempotent, so a retried case posts nothing twice and records once.
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentMessage } from "@kerby/agent";
import {
  type ChatPromptBody,
  type Check,
  type CheckResult,
  DEFAULT_JUDGMENT_MODEL,
  type EvalTurnOutcome,
  SEMANTIC_LEVELS,
} from "@kerby/contracts";
import { hintTenantWork } from "@kerby/control-plane";
import {
  findConversation,
  insertConversationInTx,
  latestUserSeq,
  persistMessage,
  postUserMessage,
  readTurnEnd,
} from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import { type RunContext, spawnInTx, type TaskParams, type TaskResults } from "@kerby/durable";
import {
  type EvalConversation,
  failRun,
  findEvalConversation,
  getCase,
  getRun,
  insertEvalConversationInTx,
  readEvalConversation,
  readEvalSettings,
  readRunSpec,
  recordResult,
  skipCase,
  startRun,
} from "@kerby/evals";
import { announceEvents } from "@kerby/events";
import { recordLessonMeasured } from "@kerby/experience";
import { errorFields, log } from "@kerby/observability";
import { renderTemplate } from "@kerby/prompts";
import { resolveToolPatterns, setConversationTools } from "@kerby/tools";
import type { WorkerDeps } from "../types/index.ts";
import { caseOutcome, runCheck, type TurnObserved } from "./eval-checks.ts";
import { classify, decideReflection } from "./follow-up.ts";
import { runJudgment } from "./judgments.ts";
import { readTurn } from "./turn-read.ts";

/** How long a case waits for its turn before it is `errored`: longer than any turn a person would wait for. */
const CASE_TURN_TIMEOUT_MS = 15 * 60 * 1000;
/** How often a case looks for its turn's outcome. */
const OUTCOME_POLL_MS = 250;

async function hint(deps: WorkerDeps, ctx: TenantContext, what: string): Promise<void> {
  await hintTenantWork(deps.control, ctx.tenantId).catch((error: unknown) => {
    log("warn", `could not hint workers; the full sweep will find the ${what}`, errorFields(error));
  });
}

/** The `run-eval` task body: start the run and spawn one case task per case, in one transaction. */
export async function runEval(
  deps: WorkerDeps,
  ctx: TenantContext,
  params: TaskParams["run-eval"],
  run: RunContext,
): Promise<TaskResults["run-eval"]> {
  const spec = await readRunSpec(ctx.db, params.runId);
  if (!spec) return { cases: 0 };
  try {
    const cases = await run.step("start", () => startRun(ctx.db, params.runId));
    await run.step("spawn", () =>
      ctx.db.transaction(async (tx) => {
        for (const evalCase of cases) {
          await spawnInTx(
            tx,
            "run-eval-case",
            { runId: params.runId, caseId: evalCase.id },
            { idempotencyKey: `eval:${params.runId}:${evalCase.id}` },
          );
        }
        return cases.length;
      }),
    );
    await hint(deps, ctx, "eval cases");
    log("info", "eval run started", { runId: params.runId, cases: cases.length });
    return { cases: cases.length };
  } catch (error) {
    if (run.maxAttempts !== null && run.attempt >= run.maxAttempts) {
      await failRun(ctx.db, params.runId, "the run could not be started; start it again");
    }
    throw error;
  }
}

/** The run's chat prompt body, or why a case cannot run from it. */
function chatBody(body: unknown): ChatPromptBody | undefined {
  return typeof body === "object" && body !== null && "kind" in body && body.kind === "chat"
    ? (body as ChatPromptBody)
    : undefined;
}

type Started = { conversationId: string; caseName: string } | { error: string; caseName: string };

/**
 * Make the case's conversation from the run's body and snapshot the case into it, once: a retry finds the one it made.
 * A body that cannot render (a variable the case does not give) is the case's error, not the task's.
 */
async function startCase(
  ctx: TenantContext,
  runId: string,
  caseId: string,
  body: ChatPromptBody,
  target: { name: string; version?: number },
): Promise<Started | null> {
  const evalCase = await getCase(ctx.db, caseId);
  if (!evalCase) return null;
  const existing = await findEvalConversation(ctx.db, runId, evalCase.name);
  if (existing) return { conversationId: existing.conversationId, caseName: existing.caseName };
  let system: string;
  try {
    system = renderTemplate(body.text, body.variables, evalCase.input.variables);
  } catch (error) {
    return { error: (error as Error).message, caseName: evalCase.name };
  }
  if (body.model === undefined) {
    return { error: "the run's prompt names no model", caseName: evalCase.name };
  }
  const model = body.model;
  const refs = await resolveToolPatterns(ctx.db, body.tools);
  const conversation = await ctx.db.transaction(async (tx) => {
    const record = await insertConversationInTx(tx, {
      integrationId: null,
      kind: "eval",
      model,
      reasoning: body.reasoning ?? null,
      system,
      guardrails: body.guardrails,
      prompt:
        target.version === undefined ? undefined : { name: target.name, version: target.version },
    });
    await setConversationTools(tx, record.id, refs);
    await insertEvalConversationInTx(tx, {
      conversationId: record.id,
      runId,
      caseId: evalCase.id,
      caseName: evalCase.name,
      input: evalCase.input,
      fixtures: evalCase.fixtures,
      checks: evalCase.checks,
    });
    return record;
  });
  await announceEvents(ctx.db);
  return { conversationId: conversation.id, caseName: evalCase.name };
}

/** Seed the case's earlier messages (each `persistMessage` is a no-op once stored), then post its user message once. */
async function postCase(
  deps: WorkerDeps,
  ctx: TenantContext,
  run: RunContext,
  snapshot: EvalConversation,
  model: string,
  storageBytes: number,
): Promise<number> {
  const messages = snapshot.input.messages;
  const earlier = messages.slice(0, -1);
  const last = messages.at(-1);
  if (!last) throw new Error(`case ${snapshot.caseName} has no user message`);
  await run.step("seed", async () => {
    for (const [index, message] of earlier.entries()) {
      const content = [{ type: "text" as const, text: message.text }];
      const seeded: AgentMessage =
        message.role === "user"
          ? { role: "user", content }
          : { role: "assistant", model, stopReason: "end", content };
      await persistMessage(ctx, deps.blobs, {
        conversationId: snapshot.conversationId,
        seq: index + 1,
        message: seeded,
        run,
      });
    }
    return earlier.length;
  });
  return run.step("post", async () => {
    // An attempt that posted and died before this step stored its seq left the message: take it, never post twice.
    const seq = earlier.length + 1;
    if ((await latestUserSeq(ctx.db, snapshot.conversationId)) === seq) return seq;
    const posted = await postUserMessage(
      ctx,
      deps.blobs,
      snapshot.conversationId,
      [{ type: "text", text: last.text }],
      { storageBytes },
    );
    return posted.seq;
  });
}

/** Wait for the turn that answers `seq` to record its outcome; null when it does not within the timeout. */
async function awaitTurn(
  ctx: TenantContext,
  conversationId: string,
  seq: number,
  signal: AbortSignal,
): Promise<EvalTurnOutcome | null> {
  const deadline = Date.now() + CASE_TURN_TIMEOUT_MS;
  for (;;) {
    const ended = await readTurnEnd(ctx.db, conversationId, seq);
    if (ended) {
      if (ended.type !== "failed") return ended.type;
      return ended.reason === "refused" ? "refused" : "failed";
    }
    if (Date.now() > deadline) return null;
    await sleep(OUTCOME_POLL_MS, undefined, { signal });
  }
}

/** What the turn did, as the checks read it: its final answer, its tool calls, and how it ended. */
async function observe(
  deps: WorkerDeps,
  ctx: TenantContext,
  conversationId: string,
  seq: number,
  outcome: EvalTurnOutcome,
): Promise<TurnObserved> {
  const turn = await readTurn(deps, ctx, conversationId, seq);
  const assistants = turn.messages.flatMap((stored) =>
    stored.message.role === "assistant" ? [stored.message] : [],
  );
  const calls = assistants.flatMap((message) =>
    message.content.flatMap((part) =>
      "type" in part && part.type === "tool_call" ? [{ name: part.name, input: part.input }] : [],
    ),
  );
  const final = assistants.at(-1);
  const text = final
    ? final.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
    : "";
  return { text, calls, outcome };
}

/**
 * A semantic check (ADR 0027): one `score` question on the judgment port with the nine ordered levels, −4 "states a
 * different answer" to 4 "states the expected answer in full". The provider's score is the expected index (0…8); shifted
 * to −4…4 it is the position, and rounded, the level that passes or not. The whole distribution is kept, so a close call
 * shows. A refusal (no key, a bad model) cannot evaluate the check: `passed` null, and why.
 */
async function judgeSemantic(
  deps: WorkerDeps,
  ctx: TenantContext,
  check: Extract<Check, { kind: "semantic" }>,
  input: { question: string; response: string; grader: string; usageKey: string },
  signal: AbortSignal,
): Promise<CheckResult> {
  const outcome = await runJudgment(
    deps,
    ctx.tenantId,
    input.usageKey,
    {
      model: check.model ?? input.grader,
      state: { question: input.question, expected: check.expected, response: input.response },
      questions: {
        correctness: {
          type: "score",
          instructions:
            "How correctly does `response` answer `question`, compared with `expected`, the answer a person expects? Judge whether it states the same answer, not its wording, length or style; extra correct detail is fine.",
          criteria: [...SEMANTIC_LEVELS],
        },
      },
    },
    signal,
  );
  if (outcome.type === "refused") {
    return { check, passed: null, reason: `the grader refused: ${outcome.error}` };
  }
  const answer = outcome.answers.correctness;
  if (answer?.type !== "score") {
    return { check, passed: null, reason: "the grader did not answer the score question" };
  }
  const score = answer.score - 4;
  const level = Math.max(-4, Math.min(4, Math.round(score)));
  const semantic = {
    score,
    level,
    confidence: answer.confidence,
    distribution: answer.probabilities,
  };
  const name = SEMANTIC_LEVELS[level + 4] ?? String(level);
  return level >= check.pass
    ? { check, passed: true, reason: `level ${name} (passes at ${check.pass})`, semantic }
    : { check, passed: false, reason: `level ${name}, below ${check.pass}`, semantic };
}

/**
 * The `run-eval-case` task body: run one case of a run as a real turn and record its result once. The case that
 * completes a run measuring a lesson records what it measured on the lesson's timeline (ADR 0028).
 */
export async function runEvalCase(
  deps: WorkerDeps,
  ctx: TenantContext,
  params: TaskParams["run-eval-case"],
  run: RunContext,
): Promise<TaskResults["run-eval-case"]> {
  const result = await runCase(deps, ctx, params, run);
  await recordMeasured(ctx, params.runId).catch((error: unknown) => {
    log("warn", "could not record what a run measured of its lesson", {
      runId: params.runId,
      ...errorFields(error),
    });
  });
  return result;
}

/** When `runId` measures a lesson and has completed: the case outcome before and after, or the suite's totals. */
async function recordMeasured(ctx: TenantContext, runId: string): Promise<void> {
  const done = await getRun(ctx.db, runId);
  if (done?.status !== "completed" || done.lessonId === null) return;
  const { baseline } = done;
  if (baseline) {
    const after = done.results.find((result) => result.caseName === baseline.caseName);
    if (!after) return;
    await recordLessonMeasured(ctx.db, done.lessonId, {
      runId,
      before: { ...baseline },
      after: { caseName: after.caseName, outcome: after.outcome },
    });
    return;
  }
  await recordLessonMeasured(ctx.db, done.lessonId, {
    runId,
    before: null,
    after: { total: done.total, passed: done.passed, failed: done.failed, errored: done.errored },
  });
}

async function runCase(
  deps: WorkerDeps,
  ctx: TenantContext,
  params: TaskParams["run-eval-case"],
  run: RunContext,
): Promise<TaskResults["run-eval-case"]> {
  const { runId, caseId } = params;
  const spec = await readRunSpec(ctx.db, runId);
  if (spec?.status !== "running") return { outcome: "skipped" };
  const body = chatBody(spec.body);
  const target = {
    name: spec.target.name,
    ...("version" in spec.target ? { version: spec.target.version } : {}),
  };
  const errored = async (caseName: string, error: string, conversationId: string | null) => {
    await recordResult(ctx.db, {
      runId,
      caseId,
      caseName,
      conversationId,
      seq: null,
      outcome: "errored",
      checks: [],
      error,
    });
    return { outcome: "errored" as const };
  };
  // A case deleted since the run started is left out of it, once.
  const skipped = async () => {
    await run.step("skip", () => skipCase(ctx.db, runId).then(() => true));
    return { outcome: "skipped" as const };
  };
  if (!body) {
    const evalCase = await getCase(ctx.db, caseId);
    return evalCase
      ? errored(evalCase.name, "the run's target is not a chat prompt", null)
      : skipped();
  }
  const started = await run.step("conversation", () => startCase(ctx, runId, caseId, body, target));
  if (started === null) return skipped();
  if ("error" in started) return errored(started.caseName, started.error, null);
  const snapshot = await readEvalConversation(ctx.db, started.conversationId);
  const conversation = await findConversation(ctx.db, started.conversationId, "tenant");
  if (!snapshot || !conversation) throw new Error(`case ${started.caseName} lost its conversation`);

  const seq = await postCase(deps, ctx, run, snapshot, conversation.model, spec.storageBytes);
  await hint(deps, ctx, "eval turn");
  const outcome = await awaitTurn(ctx, conversation.id, seq, run.signal);
  if (outcome === null) {
    return errored(
      snapshot.caseName,
      `the turn did not finish within ${CASE_TURN_TIMEOUT_MS / 60_000} minutes`,
      conversation.id,
    );
  }
  const result = await run.step("result", async () => {
    const observed = await observe(deps, ctx, conversation.id, seq, outcome);
    const question = snapshot.input.messages.at(-1)?.text ?? "";
    const semantic = snapshot.checks.some((check) => check.kind === "semantic");
    const grader = semantic
      ? (await readEvalSettings(ctx.db, DEFAULT_JUDGMENT_MODEL)).graderModel
      : DEFAULT_JUDGMENT_MODEL;
    const checks: CheckResult[] = [];
    for (const [index, check] of snapshot.checks.entries()) {
      checks.push(
        check.kind === "semantic"
          ? await judgeSemantic(
              deps,
              ctx,
              check,
              {
                question,
                response: observed.text,
                grader,
                usageKey: `eval:${runId}:${caseId}:check:${index}`,
              },
              run.signal,
            )
          : runCheck(check, observed),
      );
    }
    const verdict = caseOutcome(checks);
    // An errored case says why: the first check that could not be evaluated.
    const unevaluated = checks.find((check) => check.passed === null);
    await recordResult(ctx.db, {
      runId,
      caseId,
      caseName: snapshot.caseName,
      conversationId: conversation.id,
      seq,
      outcome: verdict,
      checks,
      error: unevaluated?.reason ?? null,
    });
    return verdict;
  });
  // Now that its checks are known, the case's turn is classified for reflection (ADR 0028): a failed or errored case is
  // the clearest reason to reflect. Recorded once; a retry decides the same way. A run measuring a lesson is not
  // reflected on: its failure would feed the lesson it measures, round and round.
  if (spec.lessonId !== null) {
    log("info", "eval case finished", { runId, caseId, outcome: result, attempt: run.attempt });
    return { outcome: result };
  }
  const turn = await readTurn(deps, ctx, conversation.id, seq);
  const toolTrouble = turn.messages.some(
    (stored) => stored.message.role === "tool" && stored.message.isError,
  );
  await decideReflection(
    ctx,
    conversation,
    seq,
    classify({ outcome, toolTrouble }, result !== "passed"),
  ).catch((error: unknown) => {
    log("warn", "could not decide on reflecting on an eval case", errorFields(error));
  });
  log("info", "eval case finished", { runId, caseId, outcome: result, attempt: run.attempt });
  return { outcome: result };
}
