// The experience library over HTTP (ADR 0026): the console's review loop (`GET|PATCH /v1/experience/lessons`, accept,
// reject and retire) and reflection (`POST /v1/experience/reflect`, polled at `GET /v1/experience/reflections/:id`).
// Nothing here reaches a live turn: only a person's accept makes a proposal live, and injection waits for E4 (Plan 0008).

import {
  type LessonCounts as LessonCountsView,
  type LessonEvidence as LessonEvidenceView,
  type LessonSummary as LessonSummaryView,
  type Lesson as LessonView,
  type ListLessonsQuery,
  type ListLessonsResponse,
  type ReflectRequest,
  ReflectRequestSchema,
  type RejectLessonRequest,
  type UpdateLessonRequest,
} from "@kerby/contracts";
import { audit, hintTenantWork } from "@kerby/control-plane";
import {
  ConversationBusyError,
  findConversation,
  isBusy,
  listMessageRows,
} from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import { readTask, spawnInTx } from "@kerby/durable";
import {
  acceptLesson,
  countLessons,
  findNearestLiveLessonTo,
  getLesson,
  type LessonEvidenceRecord,
  type LessonRecord,
  type LessonScope,
  LessonValidationError,
  type LessonWithEvidence,
  type LintProblem,
  lintLesson,
  listLessonsPage,
  retireLesson,
  type UpdateLessonInput,
  updateLesson,
} from "@kerby/experience";
import { errorFields, log } from "@kerby/observability";
import { z } from "zod";
import {
  type ApiDeps,
  InvalidReflectionTargetError,
  LessonLintError,
  NotFoundError,
  type Principal,
} from "../types/index.ts";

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

function evidenceView(evidence: LessonEvidenceRecord): LessonEvidenceView {
  return {
    id: evidence.id,
    conversationId: evidence.conversationId,
    seq: evidence.seq,
    kind: evidence.kind,
    edit: evidence.edit,
    createdAt: evidence.createdAt.toISOString(),
  };
}

function lessonView(lesson: LessonWithEvidence): LessonView {
  return {
    id: lesson.id,
    kind: lesson.kind,
    component: lesson.component,
    cue: lesson.cue,
    lesson: lesson.lesson,
    scope: lesson.scope,
    status: lesson.status,
    verdict: lesson.verdict,
    confidence: lesson.confidence,
    uses: lesson.uses,
    wins: lesson.wins,
    losses: lesson.losses,
    supersededBy: lesson.supersededBy,
    retiredReason: lesson.retiredReason,
    lastUsedAt: lesson.lastUsedAt?.toISOString() ?? null,
    createdAt: lesson.createdAt.toISOString(),
    updatedAt: lesson.updatedAt.toISOString(),
    evidence: lesson.evidence.map(evidenceView),
  };
}

function summaryView(lesson: LessonRecord): LessonSummaryView {
  const { evidence, ...rest } = lessonView({ ...lesson, evidence: [] });
  void evidence;
  return rest;
}

function countsView(counts: Awaited<ReturnType<typeof countLessons>>): LessonCountsView {
  return { pending: counts.pending, live: counts.live, retired: counts.retired };
}

/**
 * `GET /v1/experience/lessons`: the review inbox, library or retired shelf, filtered by status, kind, component,
 * scope and words, one page at a time, with the badge counts the console's nav shows (Plan 0008 E3).
 */
export async function listExperienceLessons(
  ctx: TenantContext,
  query: ListLessonsQuery,
): Promise<ListLessonsResponse> {
  const page = await listLessonsPage(ctx.db, {
    ...(query.status === undefined ? {} : { status: query.status }),
    ...(query.kind === undefined ? {} : { kind: query.kind }),
    ...(query.component === undefined ? {} : { component: query.component }),
    ...(query.scope === undefined ? {} : { scope: query.scope as LessonScope }),
    ...(query.q === undefined ? {} : { q: query.q }),
    ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    limit: query.limit,
  });
  return {
    lessons: page.lessons.map(summaryView),
    nextCursor: page.nextCursor,
    counts: countsView(await countLessons(ctx.db)),
  };
}

/** `GET /v1/experience/lessons/:id`: the case file, with every observation that supports it (Plan 0008 E3). */
export async function getExperienceLesson(ctx: TenantContext, id: string): Promise<LessonView> {
  const lesson = await getLesson(ctx.db, id);
  if (!lesson) throw new NotFoundError("lesson not found");
  return lessonView(lesson);
}

/**
 * `PATCH /v1/experience/lessons/:id`: correct the cue, operation, kind, component or scope. A retired lesson is
 * read-only. Audited by id only: a cue or a lesson never reaches the audit log (Plan 0008 E3).
 */
export async function updateExperienceLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  id: string,
  patch: UpdateLessonRequest,
): Promise<LessonView> {
  const update: UpdateLessonInput = {
    ...(patch.kind === undefined ? {} : { kind: patch.kind }),
    ...(patch.component === undefined ? {} : { component: patch.component }),
    ...(patch.cue === undefined ? {} : { cue: patch.cue }),
    ...(patch.lesson === undefined ? {} : { lesson: patch.lesson }),
    ...(patch.scope === undefined ? {} : { scope: patch.scope as LessonScope }),
  };
  await updateLesson(ctx.db, id, update);
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.lesson.update",
    detail: { lessonId: id, fields: Object.keys(patch).join(",") },
  });
  return getExperienceLesson(ctx, id);
}

/**
 * `POST /v1/experience/lessons/:id/accept`: run the specificity lint again, including the nearest live neighbour
 * when the lesson carries an embedding, then make the proposal live. The console's edit form runs the same lint
 * first, but the server never trusts it (Plan 0008 E3).
 */
export async function acceptExperienceLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  id: string,
): Promise<LessonView> {
  const current = await getLesson(ctx.db, id);
  if (!current) throw new NotFoundError("lesson not found");
  // Accepting a live lesson again changes nothing; an already-accepted row need not pass the duplicate check.
  if (current.status === "live") return lessonView(current);
  const nearest = await findNearestLiveLessonTo(ctx.db, id);
  const problems: LintProblem[] = lintLesson({
    cue: current.cue,
    lesson: current.lesson,
    component: current.component,
    scope: current.scope,
    nearestLive: nearest ?? null,
  });
  if (problems.length > 0) throw new LessonLintError(problems);
  await acceptLesson(ctx.db, id);
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.lesson.accept",
    detail: { lessonId: id },
  });
  return getExperienceLesson(ctx, id);
}

/**
 * `POST /v1/experience/lessons/:id/reject`: only a proposal can be rejected; the reason is kept beside the retired
 * row so the review's outcome is measurable later (Plan 0008 E3).
 */
export async function rejectExperienceLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  id: string,
  body: RejectLessonRequest,
): Promise<LessonView> {
  const current = await getLesson(ctx.db, id);
  if (!current) throw new NotFoundError("lesson not found");
  if (current.status !== "proposed") {
    throw new LessonValidationError("only a proposed lesson can be rejected");
  }
  await retireLesson(ctx.db, id, body.reason);
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.lesson.reject",
    detail: { lessonId: id, reason: body.reason },
  });
  return getExperienceLesson(ctx, id);
}

/** `POST /v1/experience/lessons/:id/retire`: a live lesson leaves retrieval but the row and its evidence stay. */
export async function retireExperienceLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  id: string,
): Promise<LessonView> {
  const current = await getLesson(ctx.db, id);
  if (!current) throw new NotFoundError("lesson not found");
  if (current.status !== "retired") {
    await retireLesson(ctx.db, id);
    await audit(deps.control, {
      tenantId: principal.tenantId,
      actor: principal.actor,
      action: "experience.lesson.retire",
      detail: { lessonId: id },
    });
  }
  return getExperienceLesson(ctx, id);
}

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
