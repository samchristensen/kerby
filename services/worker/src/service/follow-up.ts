// A finished turn's follow-up work (Plan 0008 E5): the chat search index, and — only when the tenant turned experience
// on — a background reflection of the turn. Both are spawned in one tenant transaction, each idempotent per turn, so a
// retried turn or a person's own reflection is the same task. Neither can fail the turn: they are logged and dropped.
import { hintTenantWork } from "@kerby/control-plane";
import type { ConversationRecord } from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import { spawnInTx } from "@kerby/durable";
import { MAX_REFLECTIONS_PER_TURN, readExperienceSettings } from "@kerby/experience";
import { errorFields, log } from "@kerby/observability";
import type { WorkerDeps } from "../types/index.ts";

/** Whether the tenant's experience library is on; an unmigrated tenant is off, never a failed turn. */
async function experienceEnabled(ctx: TenantContext): Promise<boolean> {
  try {
    // Until sampling (plan 0010 R2), a turn is reflected on only where injection is on, as before the switches split.
    return (await readExperienceSettings(ctx.db)).injectionEnabled;
  } catch (error) {
    log("warn", "could not read experience settings after a turn", errorFields(error));
    return false;
  }
}

/**
 * Queue what follows a turn: `index-conversation` through `lastSeq` for a chat (an eval case or a reflection is not
 * something to search, ADR 0027), and when experience is enabled one `reflect-conversation` for the turn that started at
 * `turnSeq`, never of a reflection. The task idempotency keys make repeats free.
 */
export async function enqueueAfterTurn(
  deps: WorkerDeps,
  ctx: TenantContext,
  conversation: Pick<ConversationRecord, "id" | "kind">,
  lastSeq: number,
  turnSeq: number,
): Promise<void> {
  const conversationId = conversation.id;
  try {
    const reflect = conversation.kind !== "reflection" && (await experienceEnabled(ctx));
    const index = conversation.kind === "chat";
    if (!reflect && !index) return;
    await ctx.db.transaction(async (tx) => {
      if (index) {
        await spawnInTx(
          tx,
          "index-conversation",
          { conversationId },
          { idempotencyKey: `index:${conversationId}:${lastSeq}` },
        );
      }
      // At most one reflection per turn: the cap the plan sets, and the turn's one idempotency key.
      if (reflect && MAX_REFLECTIONS_PER_TURN > 0) {
        await spawnInTx(
          tx,
          "reflect-conversation",
          { conversationId, seq: turnSeq },
          { idempotencyKey: `reflect:${conversationId}:${turnSeq}` },
        );
      }
    });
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
