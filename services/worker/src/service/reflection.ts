// The `reflect-conversation` task body (ADR 0026): read one finished turn, ask the curator for at most one lesson,
// calibrate its verdict with a judgment, and store the result as a proposal. A curator run that fails is a retry,
// never a partial lesson; the whole body is one Absurd step, so a retry resumes with what it already wrote.
import type { AgentRun } from "@kerby/agent";
import type { TraceEntry } from "@kerby/contracts";
import { DEFAULT_JUDGMENT_MODEL, parseModelId } from "@kerby/contracts";
import { recordUsage } from "@kerby/control-plane";
import {
  findConversation,
  listMessageRows,
  readMessages,
  readTraceBetween,
  readTurnOutcome,
  type StoredMessage,
} from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import type { RunContext, TaskParams, TaskResults } from "@kerby/durable";
import {
  CURATOR_SYSTEM_PROMPT,
  type CuratorEntry,
  findLessonByCue,
  getReflection as getTurnReflection,
  LESSON_VERDICTS,
  type LessonScope,
  type LessonVerdict,
  parseCuratorReply,
  readExperienceSettings,
  recordReflection,
  scopesForConversation,
  supersedeLesson,
  updateExperienceSettings,
  upsertLesson,
} from "@kerby/experience";
import { errorFields, log } from "@kerby/observability";
import { readSearchSettings } from "@kerby/search";
import type { WorkerDeps } from "../types/index.ts";
import { openEmbedder } from "./indexing.ts";
import { runJudgment } from "./judgments.ts";

/** How much of one turn the curator reads: enough for a tool-heavy turn, bounded so a giant one cannot be a model bill. */
const MAX_TRANSCRIPT_CHARS = 24_000;
/** Messages one body read holds at once (`READ_MESSAGES`'s page cap). */
const MESSAGE_PAGE = 500;

/**
 * The confidence levels the judgment answers on. A provider's `score` is the probability-weighted level, so divide by
 * the last index to get the 0..1 confidence a lesson stores.
 */
const CONFIDENCE_LEVELS = [
  "none: the turn says nothing about this lesson",
  "barely: a guess informed by nothing in the turn",
  "weak: one weak hint, easily explained another way",
  "slight: some support, but not enough to act on",
  "moderate: the turn is consistent with the lesson",
  "fair: the turn shows the lesson's effect, though another cause is possible",
  "good: the turn shows the effect, with only minor doubt",
  "strong: the turn shows the effect clearly",
  "very strong: the turn isolates the effect",
  "certain: the turn directly demonstrates the lesson",
] as const;

type Turn = {
  messages: StoredMessage[];
  trace: TraceEntry[];
  outcome: "completed" | "blocked" | "failed" | null;
};

type TurnRow = { seq: number; role: "user" | "assistant" | "tool"; createdAt: Date };

/** Cut a transcript in the middle, keeping its opening (the user's ask) and its close (the outcome and errors). */
function cutTranscript(text: string): string {
  if (text.length <= MAX_TRANSCRIPT_CHARS) return text;
  const marker = "\n\n[… the middle of this turn was left out …]\n\n";
  const head = Math.floor((MAX_TRANSCRIPT_CHARS - marker.length) * 0.4);
  const tail = MAX_TRANSCRIPT_CHARS - marker.length - head;
  return text.slice(0, head) + marker + text.slice(-tail);
}

function messageText(message: StoredMessage["message"]): string {
  return message.content
    .flatMap((part) => {
      if (part.type === "text") return [part.text];
      if (part.type === "blob") return [`[${part.mediaType} attachment]`];
      if ("type" in part && part.type === "tool_call") {
        return [`tool call ${part.name}: ${JSON.stringify(part.input)}`];
      }
      return [];
    })
    .join("\n");
}

/** The turn as text the curator reads: what was said, what the tools returned, what the guardrails stopped, how it ended. */
function renderTurn(turn: Turn): string {
  const lines: string[] = [];
  for (const stored of turn.messages) {
    const label =
      stored.message.role === "user"
        ? `user (seq ${stored.seq})`
        : stored.message.role === "tool"
          ? `tool result${stored.message.isError ? " (error)" : ""}`
          : "assistant";
    const text = messageText(stored.message).trim();
    if (text !== "") lines.push(`${label}:\n${text}`);
    if (stored.blockedBy !== null && stored.blockedBy.length > 0) {
      lines.push(`guardrail block: ${stored.blockedBy.join(", ")}`);
    }
  }
  for (const entry of turn.trace) {
    const event = entry.event;
    if (event.type === "tool_end" && event.result.isError) {
      const text = event.result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .trim();
      lines.push(`tool error (${event.call.name}):\n${text}`);
    } else if (event.type === "run_error") {
      lines.push(`run error:\n${event.error}`);
    } else if (event.type === "run_end" && event.reason !== "done") {
      lines.push(
        `run ended: ${event.reason}${event.error === undefined ? "" : `\n${event.error}`}`,
      );
    }
  }
  lines.push(`outcome: ${turn.outcome ?? "not recorded"}`);
  return cutTranscript(lines.join("\n\n"));
}

async function readTurn(
  deps: WorkerDeps,
  ctx: TenantContext,
  conversationId: string,
  seq: number,
): Promise<Turn> {
  const rows: TurnRow[] = [];
  let after = seq - 1;
  let nextUserAt: Date | null = null;
  for (;;) {
    const page = await listMessageRows(ctx.db, conversationId, { after, limit: 200 });
    for (const row of page) {
      if (rows.length > 0 && row.role === "user") {
        nextUserAt = row.createdAt;
        break;
      }
      rows.push(row);
      after = row.seq;
    }
    if (nextUserAt !== null || page.length < 200) break;
  }
  const first = rows[0];
  if (!first || first.seq !== seq || first.role !== "user") {
    throw new Error(`conversation ${conversationId} has no user message at seq ${seq}`);
  }
  // Bodies come a page at a time; the index rows above already found the turn's end.
  const messages: StoredMessage[] = [];
  for (let start = 0; start < rows.length; start += MESSAGE_PAGE) {
    const from = rows[start];
    if (!from) break;
    const page = await readMessages(ctx, deps.blobs, conversationId, {
      after: from.seq - 1,
      limit: Math.min(MESSAGE_PAGE, rows.length - start),
    });
    messages.push(...page.messages);
  }
  const firstAt = messages[0]?.createdAt ?? first.createdAt;
  const trace = await readTraceBetween(ctx, deps.blobs, conversationId, {
    from: firstAt,
    to: nextUserAt ?? new Date(),
  });
  return {
    messages,
    trace,
    outcome: await readTurnOutcome(ctx.db, conversationId, seq),
  };
}

/** The scope a lesson learned in `conversation` belongs to: its prompt's domain, else its end user, else the workspace. */
function scopeOf(conversation: {
  prompt: { name: string } | null;
  externalUserId: string | null;
}): LessonScope {
  // A prompt names the domain the lesson is true in, which travels further than one end user; the user is next.
  const scopes = scopesForConversation({
    promptName: conversation.prompt?.name ?? null,
    externalUserId: conversation.externalUserId,
  });
  return scopes.find((scope) => scope.startsWith("prompt:")) ?? scopes[1] ?? "global";
}

/** The curator's one run. It has no tools and reads no blobs; anything but a complete answer throws, for a retry. */
async function curate(
  deps: WorkerDeps,
  ctx: TenantContext,
  run: RunContext,
  model: string,
  transcript: string,
): Promise<string> {
  let apiKey: string | undefined;
  if (deps.modelKeys) {
    const provider = parseModelId(model)?.provider;
    if (!provider) throw new Error(`curator model "${model}" must look like <provider>/<modelId>`);
    apiKey = await deps.modelKeys(ctx.tenantId, provider);
    if (!apiKey) {
      throw new Error(
        `no model key for provider "${provider}": PUT /v1/model-keys/${provider} before reflecting`,
      );
    }
  }
  const scrub = (text: string): string =>
    apiKey === undefined ? text : text.replaceAll(apiKey, "[redacted]");
  const agentRun: AgentRun = {
    system: CURATOR_SYSTEM_PROMPT,
    model,
    ...(apiKey === undefined ? {} : { apiKey }),
    history: [{ role: "user", content: [{ type: "text", text: transcript }] }],
    tools: [],
    executeTool: async (call) => {
      throw new Error(`the curator has no tools but asked to run ${call.name}`);
    },
    readBlob: async () => {
      throw new Error("the curator reads no blobs");
    },
    signal: run.signal,
  };
  let reply = "";
  let answered = 0;
  try {
    for await (const event of deps.runtime.run(agentRun)) {
      if (event.type === "run_end") {
        if (event.reason !== "done") {
          throw new Error(
            `the curator ended ${event.reason}${event.error === undefined ? "" : `: ${scrub(event.error)}`}`,
          );
        }
        break;
      }
      if (event.type !== "message_end" || event.message.role !== "assistant") continue;
      answered++;
      for (const part of event.message.content) {
        if (part.type === "text") reply += part.text;
      }
      const usage = event.message.usage;
      if (usage) {
        await recordUsage(deps.control, {
          tenantId: ctx.tenantId,
          dedupeKey: `reflection:${run.taskId}:curator:${answered}`,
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
  if (reply.trim() === "") throw new Error("the curator returned no text");
  return reply;
}

/** A `choice` verdict and a `score` confidence for one proposed lesson, from the calibrated judgment port (ADR 0015). */
async function judgeLesson(
  deps: WorkerDeps,
  ctx: TenantContext,
  run: RunContext,
  transcript: string,
  entry: CuratorEntry,
): Promise<{ verdict: LessonVerdict; confidence: number }> {
  const outcome = await runJudgment(
    deps,
    ctx.tenantId,
    `reflection:${run.taskId}:verdict`,
    {
      model: DEFAULT_JUDGMENT_MODEL,
      state: {
        turn: transcript,
        lesson: {
          kind: entry.kind,
          component: entry.component,
          cue: entry.cue,
          lesson: entry.lesson,
          evidence: entry.evidence,
        },
      },
      questions: {
        verdict: {
          type: "choice",
          instructions:
            "Did applying `lesson` to `turn` help, hurt, have no observed effect, or is the comparison confounded? One turn without a control is usually confounded; use the turn's evidence, not the author's confidence.",
          criteria: {
            helped: "The turn shows the lesson's operation was the right move.",
            hurt: "The turn shows the lesson's operation made the outcome worse.",
            no_observed_effect: "The turn shows no difference either way.",
            confounded:
              "Something else in the turn (the model, the tools, the context) could explain the outcome.",
          },
        },
        confidence: {
          type: "score",
          instructions:
            "How strongly does `turn` support `lesson`? Judge the evidence in this turn only, not how plausible the lesson sounds.",
          criteria: [...CONFIDENCE_LEVELS],
        },
      },
    },
    run.signal,
  );
  if (outcome.type === "refused") {
    throw new Error(`the verdict judgment was refused: ${outcome.error}`);
  }
  const choice = outcome.answers.verdict;
  if (choice?.type !== "choice") {
    throw new Error("the verdict judgment did not answer the verdict choice");
  }
  const verdict = LESSON_VERDICTS.find((candidate) => candidate === choice.choice);
  if (!verdict) throw new Error(`the verdict judgment chose "${choice.choice}"`);
  const score = outcome.answers.confidence;
  if (score?.type !== "score") {
    throw new Error("the verdict judgment did not answer the confidence score");
  }
  const confidence = Math.min(1, Math.max(0, score.score / (CONFIDENCE_LEVELS.length - 1)));
  return { verdict, confidence };
}

/**
 * The tenant's embedding model for lesson cues: the experience setting, else the search setting (and remember it).
 * A provider refusal or outage leaves the lesson unembedded rather than failing the reflection (Plan 0008 E3).
 */
async function embedCue(
  deps: WorkerDeps,
  ctx: TenantContext,
  cue: string,
  signal: AbortSignal,
  usageKey: string,
): Promise<{ model: string; vector: number[] } | null> {
  const settings = await readExperienceSettings(ctx.db);
  let model = settings.embeddingModel;
  if (model === null) {
    const search = await readSearchSettings(ctx.db);
    model = search.embeddingModel;
    if (model !== null) await updateExperienceSettings(ctx.db, { embeddingModel: model });
  }
  if (model === null) return null;
  const embedder = await openEmbedder(deps, ctx.tenantId, model);
  if (embedder.type === "refused") {
    log("warn", "a lesson cue was not embedded", { reason: embedder.error });
    return null;
  }
  try {
    const outcome = await embedder.embed([cue], signal, usageKey);
    if (outcome.type === "refused") {
      log("warn", "a lesson cue was not embedded", { reason: outcome.error });
      return null;
    }
    const vector = outcome.vectors[0];
    if (!vector) {
      log("warn", "a lesson cue was not embedded", { reason: "the provider returned no vector" });
      return null;
    }
    return { model, vector };
  } catch (error) {
    log("warn", "a lesson cue was not embedded", errorFields(error));
    return null;
  }
}

/** Store the entry (or corroborate/supersede its cue slot) and record the reflection, once. */
async function storeEntry(
  ctx: TenantContext,
  conversationId: string,
  seq: number,
  scope: LessonScope,
  entry: CuratorEntry,
  verdict: LessonVerdict,
  confidence: number,
  embedding: { model: string; vector: number[] } | null,
): Promise<string> {
  const input = {
    kind: entry.kind,
    component: entry.component,
    cue: entry.cue,
    lesson: entry.lesson,
    scope,
    status: "proposed" as const,
    verdict,
    confidence,
    ...(embedding === null ? {} : { embedding }),
    evidence: {
      conversationId,
      seq,
      kind: "contrast" as const,
      edit: { note: entry.evidence },
    },
  };
  const existing = await findLessonByCue(ctx.db, {
    scope,
    component: entry.component,
    cue: entry.cue,
  });
  // The cue names the slot; a different operation for it is a contradiction, so the old row is kept and superseded.
  // Wording and case are not the operation: only a real change in the lesson text replaces it.
  const sameLesson =
    existing !== undefined &&
    existing.lesson.trim().toLowerCase().replace(/\s+/g, " ") ===
      entry.lesson.trim().toLowerCase().replace(/\s+/g, " ");
  const lesson =
    existing && !sameLesson
      ? (await supersedeLesson(ctx.db, existing.id, input)).lesson
      : (await upsertLesson(ctx.db, input)).lesson;
  await recordReflection(ctx.db, {
    conversationId,
    seq,
    outcome: "entry",
    lessonId: lesson.id,
  });
  return lesson.id;
}

/**
 * The `reflect-conversation` task body. The whole body is one step: a retry gets the stored result instead of paying
 * for the curator again or writing a second lesson for the same turn.
 */
export async function runReflection(
  deps: WorkerDeps,
  ctx: TenantContext,
  params: TaskParams["reflect-conversation"],
  run: RunContext,
): Promise<TaskResults["reflect-conversation"]> {
  const started = performance.now();
  const { conversationId, seq } = params;
  const result = await run.step("reflect", async () => {
    const already = await getTurnReflection(ctx.db, conversationId, seq);
    if (already) {
      return { outcome: already.outcome, lessonId: already.lessonId };
    }
    const conversation = await findConversation(ctx.db, conversationId, "tenant");
    if (!conversation) throw new Error(`conversation ${conversationId} does not exist`);
    const turn = await readTurn(deps, ctx, conversationId, seq);
    const transcript = renderTurn(turn);
    const settings = await readExperienceSettings(ctx.db);
    // The tenant may name a curator; without one, the conversation's own model is the curator.
    const curatorModel = settings.curatorModel ?? conversation.model;
    const reply = await curate(deps, ctx, run, curatorModel, transcript);
    const entry = parseCuratorReply(reply);
    if (entry === null) {
      await recordReflection(ctx.db, { conversationId, seq, outcome: "no_entry" });
      return { outcome: "no_entry" as const, lessonId: null };
    }
    const { verdict, confidence } = await judgeLesson(deps, ctx, run, transcript, entry);
    // Embed before storing so the accept-time duplicate check has a neighbor to compare with.
    const embedding = await embedCue(
      deps,
      ctx,
      entry.cue,
      run.signal,
      `reflection:${run.taskId}:cue`,
    );
    const lessonId = await storeEntry(
      ctx,
      conversationId,
      seq,
      scopeOf(conversation),
      entry,
      verdict,
      confidence,
      embedding,
    );
    return { outcome: "entry" as const, lessonId };
  });
  log("info", "reflection completed", {
    outcome: result.outcome,
    durationMs: Math.round(performance.now() - started),
    attempt: run.attempt,
  });
  return result;
}
