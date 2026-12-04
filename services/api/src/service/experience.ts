// Reflection over HTTP (ADR 0026): `POST /v1/experience/reflect` enqueues a `reflect-conversation` task on the `reflect`
// queue and answers 202; the console polls `GET /v1/experience/reflections/:id` for the lesson the curator proposed (or
// `no_entry`). The task is unique per turn, so a repeated request returns the same id and never writes a second lesson.

import { audit, hintTenantWork } from "@kerby/control-plane";
import {
  ConversationBusyError,
  findConversation,
  isBusy,
  listMessageRows,
} from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import { readTask, spawnInTx } from "@kerby/durable";
import { errorFields, log } from "@kerby/observability";
import { z } from "zod";
import {
  type ApiDeps,
  InvalidReflectionTargetError,
  NotFoundError,
  type Principal,
} from "../types/index.ts";

/** `POST /v1/experience/reflect`: the turn is named by its user message. */
export const ReflectRequestSchema = z.strictObject({
  conversationId: z.uuid(),
  seq: z.number().int().positive(),
});
type ReflectRequest = z.infer<typeof ReflectRequestSchema>;

/** A worker's answer to `reflect-conversation`: written by Kerby's own handler, still checked before its fields are read. */
const ReflectionResultSchema = z.object({
  outcome: z.enum(["entry", "no_entry"]),
  lessonId: z.uuid().nullable(),
});

type ReflectionIdentity = {
  id: string;
  conversationId: string;
  seq: number;
  createdAt: string;
};

type ReflectionView =
  | (ReflectionIdentity & { status: "pending" | "running" })
  | (ReflectionIdentity & {
      status: "completed";
      outcome: "entry" | "no_entry";
      lessonId: string | null;
    })
  | (ReflectionIdentity & { status: "failed"; error: string });

/**
 * Queue a reflection of one turn. Refused before anything is spawned when the turn is not a user message this caller
 * sees; a repeated request is the same task (`reflect:<conversation>:<seq>`) and writes once.
 */
export async function reflectOnTurn(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  body: ReflectRequest,
): Promise<{ id: string }> {
  const conversation = await findConversation(ctx.db, body.conversationId, principal.visibility);
  if (!conversation) throw new NotFoundError("conversation not found");
  const first = await listMessageRows(ctx.db, body.conversationId, {
    after: body.seq - 1,
    limit: 1,
  });
  const row = first[0];
  if (!row || row.seq !== body.seq || row.role !== "user") {
    throw new InvalidReflectionTargetError(
      `seq ${body.seq} is not a user message in this conversation`,
    );
  }
  if (await isBusy(ctx.db, body.conversationId)) {
    // Reflecting mid-turn would read a partial transcript: wait for the outcome (the api's 409, as for a new message).
    throw new ConversationBusyError(
      "this conversation is running a turn; reflect when it finishes",
    );
  }
  const { taskId } = await ctx.db.transaction((tx) =>
    spawnInTx(
      tx,
      "reflect-conversation",
      { conversationId: body.conversationId, seq: body.seq },
      { idempotencyKey: `reflect:${body.conversationId}:${body.seq}` },
    ),
  );
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.reflect",
    // Ids only: a cue or a lesson never reaches the audit log (ADR 0026).
    detail: { conversationId: body.conversationId, seq: body.seq, taskId },
  });
  // After the commit, so a worker that sees the hint can claim the task; if the hint is lost, the full sweep finds it.
  await hintTenantWork(deps.control, ctx.tenantId).catch((error: unknown) => {
    log(
      "warn",
      "could not hint workers; the full sweep will find the reflection",
      errorFields(error),
    );
  });
  return { id: taskId };
}

/** One reflection's state for the console's poll: the task's result once a worker has written it (ADR 0026). */
export async function getReflection(
  ctx: TenantContext,
  principal: Principal,
  id: string,
): Promise<ReflectionView> {
  const task = await readTask(ctx.db, "reflect-conversation", id);
  if (!task) throw new NotFoundError("reflection not found");
  const params = ReflectRequestSchema.safeParse(task.params);
  if (!params.success) {
    throw new Error(`reflection task ${task.id} has params this API did not write`);
  }
  const conversation = await findConversation(
    ctx.db,
    params.data.conversationId,
    principal.visibility,
  );
  if (!conversation) throw new NotFoundError("reflection not found");
  const identity: ReflectionIdentity = {
    id: task.id,
    conversationId: params.data.conversationId,
    seq: params.data.seq,
    createdAt: task.createdAt.toISOString(),
  };
  switch (task.state) {
    // A sleeping task is a failed attempt waiting out its retry delay.
    case "pending":
    case "sleeping":
      return { ...identity, status: "pending" };
    case "running":
      return { ...identity, status: "running" };
    case "completed": {
      const result = ReflectionResultSchema.safeParse(task.result);
      if (!result.success) {
        // Not written by this handler's shape: report the fact without inventing an outcome.
        return { ...identity, status: "failed", error: "the reflection has no result" };
      }
      return {
        ...identity,
        status: "completed",
        outcome: result.data.outcome,
        lessonId: result.data.lessonId,
      };
    }
    case "failed":
    case "cancelled":
      // Absurd keeps the last attempt's error, which may quote a provider's words: the console gets the fact, logs the rest.
      return {
        ...identity,
        status: "failed",
        error: "the reflection failed after several attempts; ask for it again",
      };
  }
}
