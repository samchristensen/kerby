// Probe replay and ablation (Plan 0008 E5): a finished turn is rebuilt as an AgentRun twice — base, then base with one
// lesson line — and a calibrated judgment compares the two answers. Only turns whose tools are all read-only are
// replayed: a replay must never repeat a side effect, and a write tool called during the replay itself answers an error
// instead of running. A probe stores what it found as a `contrast` evidence row; an ablation aggregates a sample.
import type { AgentMessage, AgentRun, ToolResult } from "@kerby/agent";
import { DEFAULT_JUDGMENT_MODEL, parseModelId } from "@kerby/contracts";
import { recordUsage } from "@kerby/control-plane";
import { findConversation, latestUserSeq, readHistory } from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import type { RunContext, TaskParams, TaskResults } from "@kerby/durable";
import {
  addEvidence,
  formatExperienceBlock,
  getLesson,
  type LessonRecord,
  MAX_ABLATION_CONVERSATIONS,
  PROBE_VERDICTS,
  type ProbeVerdict,
} from "@kerby/experience";
import { errorFields, log } from "@kerby/observability";
import type { WorkerDeps } from "../types/index.ts";
import { userText } from "./experience.ts";
import { runJudgment } from "./judgments.ts";
import { type TurnTools, turnTools } from "./tools.ts";
import { readTurn } from "./turn-read.ts";

/** The text the comparison is asked about, from the two model runs. */
type Replay = { text: string; toolErrors: string[] };

type Eligible = {
  conversation: NonNullable<Awaited<ReturnType<typeof findConversation>>>;
  tools: TurnTools;
  history: AgentMessage[];
  user: string;
  base: string;
};

/** A turn that cannot be replayed, and why (a write tool, a tool no longer offered, no finished turn). */
type Ineligible = { reason: string };

const skipped = (reason: string) => ({ outcome: "skipped" as const, reason });

/** The text of an assistant message, which is what the judgment compares. */
function assistantText(message: AgentMessage): string {
  return message.role !== "assistant"
    ? ""
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/**
 * Read the turn and decide whether it may be replayed: every tool it called must still be offered and read-only. The
 * history is what the turn was given, ending on its user message.
 */
async function eligibleTurn(
  deps: WorkerDeps,
  ctx: TenantContext,
  conversationId: string,
  seq: number,
): Promise<Eligible | Ineligible> {
  const conversation = await findConversation(ctx.db, conversationId, "tenant");
  if (!conversation) return { reason: "the conversation no longer exists" };
  const turn = await readTurn(deps, ctx, conversationId, seq);
  if (turn.outcome === null) return { reason: "the turn has not finished" };
  if (turn.outcome === "blocked") return { reason: "the turn was blocked by a guardrail" };
  const called = new Set<string>();
  for (const stored of turn.messages) {
    if (stored.message.role !== "assistant") continue;
    for (const part of stored.message.content) {
      if (part.type === "tool_call") called.add(part.name);
    }
  }
  for (const entry of turn.trace) {
    if (entry.event.type === "tool_start") called.add(entry.event.call.name);
  }
  const tools = await turnTools(deps, ctx, conversationId);
  if ("refused" in tools) return { reason: tools.refused };
  for (const name of called) {
    const spec = tools.specs.find((candidate) => candidate.name === name);
    if (!spec) {
      await tools.close();
      return { reason: `the turn called ${name}, which the conversation no longer offers` };
    }
    if (!spec.readOnly) {
      await tools.close();
      return { reason: `the turn called ${name}, which is not read-only` };
    }
  }
  const history = await readHistory(
    ctx,
    deps.blobs,
    conversationId,
    deps.settings.historyBudgetBytes,
    seq,
  );
  const last = history.messages.at(-1)?.message;
  return {
    conversation,
    tools,
    history: history.messages.map((stored) => stored.message),
    user: last?.role === "user" ? userText(last) : "",
    base: conversation.system,
  };
}

/** One run of the rebuilt turn: the model's text and the tool errors it read, with usage billed once per answer. */
async function replay(
  deps: WorkerDeps,
  ctx: TenantContext,
  run: RunContext,
  eligible: Eligible,
  system: string,
  usagePrefix: string,
): Promise<Replay> {
  const { conversation, tools, history } = eligible;
  let apiKey: string | undefined;
  if (deps.modelKeys) {
    const provider = parseModelId(conversation.model)?.provider;
    if (!provider) {
      throw new Error(`model "${conversation.model}" must look like <provider>/<modelId>`);
    }
    apiKey = await deps.modelKeys(ctx.tenantId, provider);
    if (!apiKey) {
      throw new Error(
        `no model key for provider "${provider}": PUT /v1/model-keys/${provider} before probing`,
      );
    }
  }
  const scrub = (text: string): string =>
    apiKey === undefined ? text : text.replaceAll(apiKey, "[redacted]");
  const agentRun: AgentRun = {
    system,
    model: conversation.model,
    ...(apiKey === undefined ? {} : { apiKey }),
    history,
    tools: tools.specs,
    executeTool: async (call, signal): Promise<ToolResult> => {
      const spec = tools.specs.find((candidate) => candidate.name === call.name);
      // A replay never runs a write tool: the turn's own calls were read-only, and a new one is refused here.
      if (!spec?.readOnly) {
        return {
          content: [
            {
              type: "text",
              text: `probe: ${call.name} is not a read-only tool and was not run`,
            },
          ],
          isError: true,
        };
      }
      return tools.execute(call, signal, `${run.taskId}:${usagePrefix}:${call.id}`);
    },
    readBlob: async (blobId) => (await deps.blobs.get(ctx, blobId)).body,
    signal: run.signal,
  };
  let text = "";
  let answered = 0;
  const toolErrors: string[] = [];
  try {
    for await (const event of deps.runtime.run(agentRun)) {
      if (event.type === "run_end") {
        if (event.reason !== "done") {
          throw new Error(
            `the replay ended ${event.reason}${event.error === undefined ? "" : `: ${scrub(event.error)}`}`,
          );
        }
        break;
      }
      if (event.type === "tool_end" && event.result.isError) {
        toolErrors.push(
          event.result.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n"),
        );
      }
      if (event.type !== "message_end" || event.message.role !== "assistant") continue;
      answered++;
      text += assistantText(event.message);
      const usage = event.message.usage;
      if (usage) {
        await recordUsage(deps.control, {
          tenantId: ctx.tenantId,
          dedupeKey: `probe:${run.taskId}:${usagePrefix}:${answered}`,
          model: event.message.model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          ...(usage.cacheReadTokens === undefined
            ? {}
            : { cacheReadTokens: usage.cacheReadTokens }),
          ...(usage.cacheWriteTokens === undefined
            ? {}
            : { cacheWriteTokens: usage.cacheWriteTokens }),
          ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
        });
      }
    }
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    throw new Error(scrub(message), { cause: caught });
  }
  return { text: text.trim(), toolErrors };
}

/** Ask the calibrated judgment which answer is better; a refusal or an unexpected choice is a failed comparison. */
async function compare(
  deps: WorkerDeps,
  ctx: TenantContext,
  run: RunContext,
  usageKey: string,
  lesson: LessonRecord,
  user: string,
  without: Replay,
  withLesson: Replay,
): Promise<ProbeVerdict> {
  const outcome = await runJudgment(
    deps,
    ctx.tenantId,
    usageKey,
    {
      model: DEFAULT_JUDGMENT_MODEL,
      state: {
        turn: user,
        lesson: {
          kind: lesson.kind,
          component: lesson.component,
          cue: lesson.cue,
          lesson: lesson.lesson,
        },
        without: { answer: without.text, toolErrors: without.toolErrors },
        with: { answer: withLesson.text, toolErrors: withLesson.toolErrors },
      },
      questions: {
        comparison: {
          type: "choice",
          instructions:
            "The two answers are from the same turn replayed without (`without`) and with (`with`) one lesson. Did applying the lesson make the answer better, leave it the same, make it worse, or is the comparison confounded? Replies differ from run to run without the lesson, so prefer `confounded` unless the difference is attributable.",
          criteria: {
            better: "The `with` answer is more likely to satisfy the turn's request.",
            same: "The answers are equivalent for the turn's request.",
            worse: "The `with` answer is more likely to fail the turn's request.",
            confounded:
              "The difference may come from the model's ordinary variance, another cause in the turn, or neither answer resolves it.",
          },
        },
      },
    },
    run.signal,
  );
  if (outcome.type === "refused") {
    throw new Error(`the comparison judgment was refused: ${outcome.error}`);
  }
  const answer = outcome.answers.comparison;
  if (answer?.type !== "choice") {
    throw new Error("the comparison judgment did not answer the comparison choice");
  }
  const verdict = PROBE_VERDICTS.find((candidate) => candidate === answer.choice);
  if (!verdict) throw new Error(`the comparison judgment chose "${answer.choice}"`);
  return verdict;
}

/** The system prompt with one lesson line appended, exactly as a live turn would inject it. */
function withLessonLine(system: string, line: string): string {
  return system === "" ? line : `${system}\n\n${line}`;
}

/** The `probe-lesson` task body: two replays, one judgment, one contrast evidence row. */
export async function runProbeLesson(
  deps: WorkerDeps,
  ctx: TenantContext,
  params: TaskParams["probe-lesson"],
  run: RunContext,
): Promise<TaskResults["probe-lesson"]> {
  const started = performance.now();
  const result = await run.step("probe", async () => {
    const lesson = await getLesson(ctx.db, params.lessonId);
    if (!lesson) throw new Error(`lesson ${params.lessonId} does not exist`);
    if (lesson.status === "retired") return skipped("the lesson is retired");
    const eligible = await eligibleTurn(deps, ctx, params.conversationId, params.seq);
    if ("reason" in eligible) return skipped(eligible.reason);
    try {
      const line = formatExperienceBlock([lesson]);
      const without = await replay(deps, ctx, run, eligible, eligible.base, "without");
      const withLesson = await replay(
        deps,
        ctx,
        run,
        eligible,
        withLessonLine(eligible.base, line),
        "with",
      );
      const verdict = await compare(
        deps,
        ctx,
        run,
        `probe:${run.taskId}:comparison`,
        lesson,
        eligible.user,
        without,
        withLesson,
      );
      const evidence = await addEvidence(ctx.db, lesson.id, {
        conversationId: params.conversationId,
        seq: params.seq,
        kind: "contrast",
        // Ids and sizes only: the replay's answer text is never stored as a lesson's evidence.
        edit: {
          probe: {
            verdict,
            taskId: run.taskId,
            characters: line.length,
            withoutChars: without.text.length,
            withChars: withLesson.text.length,
          },
        },
      });
      return { outcome: "probed" as const, verdict, evidenceId: evidence.id };
    } finally {
      await eligible.tools.close();
    }
  });
  if (result.outcome === "skipped") {
    log("info", "probe skipped", {
      reason: result.reason,
      durationMs: performance.now() - started,
    });
  } else {
    log("info", "probe completed", {
      verdict: result.verdict,
      durationMs: Math.round(performance.now() - started),
      attempt: run.attempt,
    });
  }
  return result;
}

/**
 * The `ablate-lesson` task body: each conversation's newest user turn replayed without and with the lesson, one
 * comparison per conversation, and the delta over the sample. A turn with a write tool, or no finished turn, is skipped
 * and counted as skipped, never as evidence for the lesson.
 */
export async function runAblateLesson(
  deps: WorkerDeps,
  ctx: TenantContext,
  params: TaskParams["ablate-lesson"],
  run: RunContext,
): Promise<TaskResults["ablate-lesson"]> {
  const started = performance.now();
  const result = await run.step("ablate", async () => {
    const lesson = await getLesson(ctx.db, params.lessonId);
    if (!lesson) throw new Error(`lesson ${params.lessonId} does not exist`);
    if (lesson.status !== "live") {
      throw new Error("only a live lesson can be ablated: accept it first");
    }
    const conversationIds = [...new Set(params.conversationIds)];
    if (conversationIds.length === 0 || conversationIds.length > MAX_ABLATION_CONVERSATIONS) {
      throw new Error(
        `an ablation replays between 1 and ${MAX_ABLATION_CONVERSATIONS} conversations`,
      );
    }
    const line = formatExperienceBlock([lesson]);
    const turns: TaskResults["ablate-lesson"]["turns"] = [];
    let better = 0;
    let same = 0;
    let worse = 0;
    let confounded = 0;
    for (const conversationId of conversationIds) {
      const seq = await latestUserSeq(ctx.db, conversationId);
      if (seq === undefined) {
        turns.push({
          conversationId,
          seq: null,
          verdict: null,
          reason: "the conversation has no turn",
        });
        continue;
      }
      const eligible = await eligibleTurn(deps, ctx, conversationId, seq);
      if ("reason" in eligible) {
        turns.push({ conversationId, seq, verdict: null, reason: eligible.reason });
        continue;
      }
      try {
        const without = await replay(
          deps,
          ctx,
          run,
          eligible,
          eligible.base,
          `${conversationId}:without`,
        );
        const withLesson = await replay(
          deps,
          ctx,
          run,
          eligible,
          withLessonLine(eligible.base, line),
          `${conversationId}:with`,
        );
        const verdict = await compare(
          deps,
          ctx,
          run,
          `ablate:${run.taskId}:${conversationId}`,
          lesson,
          eligible.user,
          without,
          withLesson,
        );
        if (verdict === "better") better++;
        else if (verdict === "same") same++;
        else if (verdict === "worse") worse++;
        else confounded++;
        turns.push({ conversationId, seq, verdict, reason: null });
      } catch (error) {
        log("warn", "an ablation turn could not be replayed", {
          conversationId,
          ...errorFields(error),
        });
        turns.push({ conversationId, seq, verdict: null, reason: "the replay failed" });
      } finally {
        await eligible.tools.close();
      }
    }
    const samples = better + same + worse + confounded;
    return {
      samples,
      better,
      same,
      worse,
      confounded,
      skipped: turns.filter((turn) => turn.verdict === null).length,
      delta: samples === 0 ? null : (better - worse) / samples,
      turns,
    };
  });
  log("info", "ablation completed", {
    samples: result.samples,
    delta: result.delta,
    durationMs: Math.round(performance.now() - started),
    attempt: run.attempt,
  });
  return result;
}
