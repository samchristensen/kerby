// A finished turn's follow-up work (ADR 0021, 0028): the chat search index for a completed chat, and the reflection
// decision for every finished `chat` turn (an eval case's turn is decided by its case task, once its checks are known;
// a reflection's never). The decision is sampled per class of turn, recorded whether or not it samples, and spawns
// `reflect-turn` when it does, in one tenant transaction. Nothing here can fail the turn: it is logged and dropped.

import { hintTenantWork } from "@kerby/control-plane";
import type { ConversationRecord } from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import { spawnInTx } from "@kerby/durable";
import {
  type ReflectionClass,
  readExperienceSettings,
  readReflectionOverride,
  recordReflectionDecision,
  reflectionDraw,
} from "@kerby/experience";
import { errorFields, log } from "@kerby/observability";
import type { WorkerDeps } from "../types/index.ts";

/** How a turn ended, as its class reads it. */
export type TurnEnd = {
  outcome: "completed" | "failed" | "refused" | "blocked";
  /** A tool call returned an error, or a guardrail stopped one. */
  toolTrouble: boolean;
};

/**
 * A finished turn's class (ADR 0028): an eval case that failed is `failed_check`; a turn that failed or was refused, or
 * whose tool call errored or was stopped, is a `signal`; anything else (a blocked user message too: not the agent's
 * mistake) `passed`.
 */
export function classify(end: TurnEnd, failedCheck = false): ReflectionClass {
  if (failedCheck) return "failed_check";
  if (end.outcome === "failed" || end.outcome === "refused" || end.toolTrouble) return "signal";
  return "passed";
}

/**
 * Decide whether to reflect on the turn that started at `seq`, record the decision and, when sampled, spawn its
 * `reflect-turn` (idempotency `reflect:<conversation>:<seq>`), in one transaction. The rate is the prompt's own when
 * it has one, else the tenant's; 0 while reflection is off. Never for a reflection. Returns whether it was sampled.
 */
export async function decideReflection(
  ctx: TenantContext,
  conversation: Pick<ConversationRecord, "id" | "kind" | "prompt">,
  seq: number,
  kind: ReflectionClass,
): Promise<boolean> {
  if (conversation.kind === "reflection") return false;
  const settings = await readExperienceSettings(ctx.db);
  const promptName = conversation.prompt?.name ?? null;
  const rates =
    (promptName ? await readReflectionOverride(ctx.db, promptName) : undefined) ?? settings;
  const rate = !settings.reflectionEnabled
    ? 0
    : kind === "failed_check"
      ? rates.failedCheckRate
      : kind === "signal"
        ? rates.signalRate
        : rates.passedRate;
  const draw = reflectionDraw(conversation.id, seq);
  const sampled = draw < rate;
  await ctx.db.transaction(async (tx) => {
    await recordReflectionDecision(tx, {
      conversationId: conversation.id,
      seq,
      class: kind,
      rate,
      draw,
      sampled,
      promptName,
    });
    if (sampled) {
      await spawnInTx(
        tx,
        "reflect-turn",
        { conversationId: conversation.id, seq },
        { idempotencyKey: `reflect:${conversation.id}:${seq}` },
      );
    }
  });
  return sampled;
}

/**
 * Queue what follows a finished turn: `index-conversation` through `lastSeq` for a completed chat (an eval case or a
 * reflection is not something to search, ADR 0027), and the reflection decision for a chat. Repeats are free: the index
 * task's key is its position, the decision is recorded once.
 */
export async function enqueueAfterTurn(
  deps: WorkerDeps,
  ctx: TenantContext,
  conversation: Pick<ConversationRecord, "id" | "kind" | "prompt">,
  turn: { seq: number; lastSeq: number | null; end: TurnEnd },
): Promise<void> {
  if (conversation.kind !== "chat") return;
  const conversationId = conversation.id;
  try {
    if (turn.lastSeq !== null) {
      const lastSeq = turn.lastSeq;
      await ctx.db.transaction((tx) =>
        spawnInTx(
          tx,
          "index-conversation",
          { conversationId },
          { idempotencyKey: `index:${conversationId}:${lastSeq}` },
        ),
      );
    }
    await decideReflection(ctx, conversation, turn.seq, classify(turn.end));
    // Mark the tenant due, so the due sweep finds the tasks even if the doorbell's NOTIFY is lost.
    await hintTenantWork(deps.control, ctx.tenantId).catch((error: unknown) => {
      log(
        "warn",
        "could not hint workers; the full sweep will find the turn's follow-up work",
        errorFields(error),
      );
    });
  } catch (error) {
    log("warn", "could not enqueue a turn's follow-up work", {
      conversationId,
      ...errorFields(error),
    });
  }
}
