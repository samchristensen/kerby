// The `reflect-conversation` task body (ADR 0026): read one finished turn, ask the curator for at most one lesson, and
// store it (a proposal, or live under `auto` approval; ADR 0028). A curator run that fails is a retry, never a partial
// lesson; the whole body is one Absurd step, so a retry resumes with what it already wrote.
import type { AgentRun } from "@kerby/agent";
import { parseModelId } from "@kerby/contracts";
import { recordUsage } from "@kerby/control-plane";
import { findConversation, type StoredMessage } from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import type { RunContext, TaskParams, TaskResults } from "@kerby/durable";
import {
  CURATOR_SYSTEM_PROMPT,
  type CuratorEntry,
  findLessonByCue,
  getReflection as getTurnReflection,
  LessonLimitError,
  type LessonScope,
  parseCuratorReply,
  readExperienceSettings,
  recordReflection,
  refineLesson,
  scopesForConversation,
  upsertLesson,
} from "@kerby/experience";
import { log } from "@kerby/observability";
import type { WorkerDeps } from "../types/index.ts";
import { embedCue } from "./experience.ts";
import { readTurn, type Turn } from "./turn-read.ts";

/** How much of one turn the curator reads: enough for a tool-heavy turn, bounded so a giant one cannot be a model bill. */
const MAX_TRANSCRIPT_CHARS = 24_000;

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

/**
 * Store the entry: a new lesson, one more observation of the lesson its cue already names, or (a different operation
 * for that cue) a refinement of it, which waits for a person under `human` approval. Then the reflection, once.
 */
async function storeEntry(
  ctx: TenantContext,
  conversationId: string,
  seq: number,
  scope: LessonScope,
  entry: CuratorEntry,
  embedding: { model: string; vector: number[] } | null,
  actor: string,
): Promise<string> {
  const { approval } = await readExperienceSettings(ctx.db);
  const evidence = {
    conversationId,
    seq,
    kind: "contrast" as const,
    edit: { note: entry.evidence },
  };
  const text = {
    kind: entry.kind,
    component: entry.component,
    cue: entry.cue,
    lesson: entry.lesson,
    scope,
  };
  const existing = await findLessonByCue(ctx.db, {
    scope,
    component: entry.component,
    cue: entry.cue,
  });
  // Wording and case are not the operation: only a real change in the lesson text refines it.
  const sameLesson =
    existing !== undefined &&
    existing.lesson.trim().toLowerCase().replace(/\s+/g, " ") ===
      entry.lesson.trim().toLowerCase().replace(/\s+/g, " ");
  const lesson =
    existing && !sameLesson
      ? (await refineLesson(ctx.db, existing.id, text, { approval, actor, evidence })).lesson
      : (
          await upsertLesson(ctx.db, {
            ...text,
            status: approval === "auto" ? "live" : "proposed",
            ...(embedding === null ? {} : { embedding }),
            evidence,
            actor,
          })
        ).lesson;
  await recordReflection(ctx.db, {
    conversationId,
    seq,
    outcome: "recorded",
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
      await recordReflection(ctx.db, { conversationId, seq, outcome: "nothing_proposed" });
      return { outcome: "nothing_proposed" as const, lessonId: null };
    }
    // Embed before storing so the accept-time duplicate check has a neighbor to compare with.
    const embedded = await embedCue(
      deps,
      ctx,
      entry.cue,
      run.signal,
      `reflection:${run.taskId}:cue`,
    );
    const embedding = "embedding" in embedded ? embedded.embedding : null;
    let lessonId: string;
    try {
      lessonId = await storeEntry(
        ctx,
        conversationId,
        seq,
        scopeOf(conversation),
        entry,
        embedding,
        `reflection:${run.taskId}`,
      );
    } catch (error) {
      if (!(error instanceof LessonLimitError)) throw error;
      // A full library is an answer, not an outage: a retry would only pay the curator again to hit the same cap.
      log("warn", "reflection found the experience library full", { reason: "library_full" });
      await recordReflection(ctx.db, {
        conversationId,
        seq,
        outcome: "failed",
        error: "the experience library is full: retire stale lessons",
      });
      return { outcome: "failed" as const, lessonId: null };
    }
    return { outcome: "recorded" as const, lessonId };
  });
  log("info", "reflection completed", {
    outcome: result.outcome,
    durationMs: Math.round(performance.now() - started),
    attempt: run.attempt,
  });
  return result;
}
