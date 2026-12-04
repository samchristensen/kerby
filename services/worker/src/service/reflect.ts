// The `reflect-turn` task body (ADR 0028): the reflector reflects on one finished turn in a conversation of its own
// (`kind = 'reflection'`), run here, inline, through the same `runTurn` as any chat, on the `reflect` lane. Its first
// message holds the turn: what was said, the tool calls and their errors, what the guardrails stopped, how it ended and,
// for an eval case, its checks. Its transcript, trace and stream are any chat's. The attempt is recorded once, failures
// included.
import {
  findConversation,
  findReflectionConversation,
  insertConversationInTx,
  persistMessage,
  readTurnEnd,
  type StoredMessage,
} from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import type { RunContext, TaskParams, TaskResults } from "@kerby/durable";
import { findEvalResultByConversation } from "@kerby/evals";
import { announceEvents } from "@kerby/events";
import {
  getReflection,
  listCurationRounds,
  REFLECTOR_PROMPT,
  readExperienceSettings,
  recordReflection,
} from "@kerby/experience";
import { errorFields, log } from "@kerby/observability";
import type { WorkerDeps } from "../types/index.ts";
import { describeEvalResult } from "./eval-checks.ts";
import { runTurn } from "./turn.ts";
import { readTurn, type Turn } from "./turn-read.ts";

/** How much of one turn the reflector reads: enough for a tool-heavy turn, bounded so a giant one cannot be a model bill. */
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

/** The turn as text the reflector reads: what was said, what the tools returned, what the guardrails stopped, how it ended. */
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

/**
 * How the reflection ended, from what it recorded: a lesson the curator accepted and the library took, else the last
 * round's decline, else a failed reflector turn, else nothing proposed.
 */
async function outcomeOf(
  ctx: TenantContext,
  reflectionId: string,
): Promise<Pick<TaskResults["reflect-turn"], "outcome" | "lessonId"> & { error: string | null }> {
  const rounds = await listCurationRounds(ctx.db, reflectionId);
  const recorded = rounds.find((round) => round.decision === "accept" && round.lessonId !== null);
  if (recorded) return { outcome: "recorded", lessonId: recorded.lessonId, error: null };
  const ended = await readTurnEnd(ctx.db, reflectionId, 1);
  if (rounds.length > 0 && ended?.type !== "failed") {
    return { outcome: "declined", lessonId: null, error: null };
  }
  if (ended?.type === "failed") {
    const conversation = await findConversation(ctx.db, reflectionId, "tenant");
    return {
      outcome: "failed",
      lessonId: null,
      error: conversation?.lastError ?? `the reflector's turn failed (${ended.reason})`,
    };
  }
  return { outcome: "nothing_proposed", lessonId: null, error: null };
}

/** Make the reflection conversation and its first message, once: a retry finds both. */
async function startReflection(
  deps: WorkerDeps,
  ctx: TenantContext,
  run: RunContext,
  source: { conversationId: string; seq: number },
): Promise<string | null> {
  const existing = await findReflectionConversation(ctx.db, source);
  let reflectionId = existing?.id;
  if (!reflectionId) {
    const conversation = await findConversation(ctx.db, source.conversationId, "tenant");
    if (!conversation) return null;
    const settings = await readExperienceSettings(ctx.db);
    const made = await ctx.db.transaction((tx) =>
      insertConversationInTx(tx, {
        integrationId: null,
        kind: "reflection",
        reflects: source,
        model: settings.reflectorModel ?? conversation.model,
        reasoning: settings.reflectorReasoning,
        system: REFLECTOR_PROMPT,
      }),
    );
    await announceEvents(ctx.db);
    reflectionId = made.id;
  }
  const turn = await readTurn(deps, ctx, source.conversationId, source.seq);
  const evalResult = await findEvalResultByConversation(ctx.db, source.conversationId);
  const text = [
    `The turn to reflect on (conversation ${source.conversationId}, message ${source.seq}):`,
    renderTurn(turn),
    ...(evalResult ? [describeEvalResult(evalResult)] : []),
  ].join("\n\n");
  // Stored as the reflection's first message, fenced by this task: a retry finds it there and writes nothing more.
  await persistMessage(ctx, deps.blobs, {
    conversationId: reflectionId,
    seq: 1,
    message: { role: "user", content: [{ type: "text", text }] },
    run,
  });
  return reflectionId;
}

/**
 * The `reflect-turn` task body. A turn reflected on once is answered from its record; a reflection conversation is
 * never reflected on. Usage is billed per reflector answer by `runTurn`, under the reflection conversation.
 */
export async function runReflectTurn(
  deps: WorkerDeps,
  ctx: TenantContext,
  params: TaskParams["reflect-turn"],
  run: RunContext,
): Promise<TaskResults["reflect-turn"]> {
  const started = performance.now();
  const { conversationId, seq } = params;
  // Answered from its record once the reflector's turn is over; an accept records the reflection before that, and a
  // retry still finishes the turn.
  const already = await getReflection(ctx.db, conversationId, seq);
  if (
    already &&
    (already.reflectionConversationId === null ||
      (await readTurnEnd(ctx.db, already.reflectionConversationId, 1)) !== null)
  ) {
    return {
      outcome: already.outcome,
      lessonId: already.lessonId,
      reflectionConversationId: already.reflectionConversationId,
    };
  }
  const source = await findConversation(ctx.db, conversationId, "tenant");
  if (!source || source.kind === "reflection") {
    return { outcome: "nothing_proposed", lessonId: null, reflectionConversationId: null };
  }
  try {
    const reflectionId = await run.step("conversation", () =>
      startReflection(deps, ctx, run, { conversationId, seq }),
    );
    if (reflectionId === null) {
      return { outcome: "nothing_proposed", lessonId: null, reflectionConversationId: null };
    }
    await runTurn(deps, ctx, { conversationId: reflectionId, seq: 1 }, run);
    const ended = await outcomeOf(ctx, reflectionId);
    const { reflection } = await recordReflection(ctx.db, {
      conversationId,
      seq,
      outcome: ended.outcome,
      lessonId: ended.lessonId,
      reflectionConversationId: reflectionId,
      error: ended.error,
    });
    log("info", "reflection finished", {
      outcome: reflection.outcome,
      durationMs: Math.round(performance.now() - started),
      attempt: run.attempt,
    });
    return {
      outcome: reflection.outcome,
      lessonId: reflection.lessonId,
      reflectionConversationId: reflection.reflectionConversationId,
    };
  } catch (error) {
    if (run.maxAttempts !== null && run.attempt >= run.maxAttempts) {
      // Every attempt is recorded, a failure too: "why did this turn teach nothing" always has an answer.
      const reflectionConversationId =
        (await findReflectionConversation(ctx.db, { conversationId, seq }).catch(() => undefined))
          ?.id ?? null;
      await recordReflection(ctx.db, {
        conversationId,
        seq,
        outcome: "error",
        reflectionConversationId,
        error: "the reflection failed after several attempts",
      }).catch((recordError: unknown) => {
        log("warn", "could not record a failed reflection", errorFields(recordError));
      });
    }
    throw error;
  }
}
