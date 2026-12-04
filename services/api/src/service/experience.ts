// The experience library over HTTP (ADR 0026): the console's review loop (`GET|PATCH /v1/experience/lessons`, accept,
// reject and retire), reflection (`POST /v1/experience/reflect`, polled at `GET /v1/experience/reflections/:id`), and
// injection's switch and preview (Plan 0008 E4). Only a person's accept makes a proposal live; the worker injects live
// lessons alone, and a preview asks it for the exact block rather than guessing at it here.

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type ExperiencePreview,
  type ExperiencePreviewQuery,
  type ExperienceSettings,
  type LessonCounts as LessonCountsView,
  type LessonEvidence as LessonEvidenceView,
  type LessonSummary as LessonSummaryView,
  type Lesson as LessonView,
  type ListLessonsQuery,
  type ListLessonsResponse,
  type ReflectRequest,
  ReflectRequestSchema,
  type RejectLessonRequest,
  type UpdateExperienceSettingsRequest,
  type UpdateLessonRequest,
} from "@kerby/contracts";
import { audit, hintTenantWork } from "@kerby/control-plane";
import {
  ConversationBusyError,
  findConversation,
  isBusy,
  latestUserSeq,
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
  readExperienceSettings,
  retireLesson,
  type UpdateLessonInput,
  updateExperienceSettings,
  updateLesson,
} from "@kerby/experience";
import { errorFields, log } from "@kerby/observability";
import { z } from "zod";
import {
  type ApiDeps,
  ExperiencePreviewUnavailableError,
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

/** A worker's answer to `preview-experience`: the formatted block, its lines, and the settings it was built under. */
const PreviewResultSchema = z.object({
  seq: z.number().int().positive(),
  enabled: z.boolean(),
  mode: z.enum(["shadow", "inject"]),
  block: z.string(),
  lessons: z.array(z.object({ id: z.uuid(), line: z.string() })),
});

const FIRST_PREVIEW_POLL_MS = 25;
const MAX_PREVIEW_POLL_MS = 200;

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

/** `GET /v1/experience/settings`: whether injection is on, and in which mode (Plan 0008 E4). */
export async function getExperienceSettings(ctx: TenantContext): Promise<ExperienceSettings> {
  return settingsView(await readExperienceSettings(ctx.db));
}

/**
 * `PUT /v1/experience/settings`: turn injection on or off and choose shadow or inject. Audited: the switch changes
 * what every later turn of the tenant sends to its model (Plan 0008 E4).
 */
export async function putExperienceSettings(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  patch: UpdateExperienceSettingsRequest,
): Promise<ExperienceSettings> {
  const updated = await updateExperienceSettings(ctx.db, {
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
    ...(patch.mode === undefined ? {} : { mode: patch.mode }),
  });
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.settings.put",
    detail: { enabled: updated.enabled, mode: updated.mode },
  });
  return settingsView(updated);
}

/**
 * `GET /v1/experience/preview?conversationId=...`: the exact block the conversation's next turn would receive, with
 * its character count. Only a worker can embed the user text with the tenant's key, so the api asks a
 * `preview-experience` task and waits briefly, as `POST /v1/search` does (Plan 0008 E4).
 */
export async function previewExperience(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  query: ExperiencePreviewQuery,
): Promise<ExperiencePreview> {
  const conversation = await findConversation(ctx.db, query.conversationId, principal.visibility);
  if (!conversation) throw new NotFoundError("conversation not found");
  if ((await latestUserSeq(ctx.db, query.conversationId)) === undefined) {
    throw new LessonValidationError("this conversation has no user message to preview");
  }
  // One attempt: the console asked for a preview now, not a background job that will be stale by its retry.
  const { taskId } = await ctx.db.transaction((tx) =>
    spawnInTx(
      tx,
      "preview-experience",
      { conversationId: query.conversationId },
      { idempotencyKey: `preview:${randomUUID()}`, maxAttempts: 1, retry: { kind: "none" } },
    ),
  );
  await hintTenantWork(deps.control, ctx.tenantId).catch((error: unknown) => {
    log("warn", "could not hint workers; the full sweep will find the preview", errorFields(error));
  });

  const deadline = Date.now() + deps.settings.searchWaitMs;
  let pause = FIRST_PREVIEW_POLL_MS;
  for (;;) {
    const task = await readTask(ctx.db, "preview-experience", taskId);
    if (task?.state === "completed") {
      const result = PreviewResultSchema.safeParse(task.result);
      if (!result.success) {
        log("error", "a preview task completed with a malformed result", { taskId });
        throw new ExperiencePreviewUnavailableError("the preview could not be built");
      }
      return {
        conversationId: query.conversationId,
        seq: result.data.seq,
        enabled: result.data.enabled,
        mode: result.data.mode,
        characters: result.data.block.length,
        block: result.data.block,
        lessons: result.data.lessons,
      };
    }
    if (task === undefined || task.state === "failed" || task.state === "cancelled") {
      throw new ExperiencePreviewUnavailableError("the preview could not be built");
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new ExperiencePreviewUnavailableError("the preview timed out; try again in a moment");
    }
    await sleep(Math.min(pause, left));
    pause = Math.min(pause * 2, MAX_PREVIEW_POLL_MS);
  }
}

function settingsView(
  settings: Awaited<ReturnType<typeof readExperienceSettings>>,
): ExperienceSettings {
  return {
    enabled: settings.enabled,
    mode: settings.mode,
    curatorModel: settings.curatorModel,
    embeddingModel: settings.embeddingModel,
    updatedAt: settings.updatedAt?.toISOString() ?? null,
  };
}
