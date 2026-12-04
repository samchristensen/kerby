// The experience library over HTTP (ADR 0026): the console's review loop (`GET|PATCH /v1/experience/lessons`, accept,
// reject and retire), reflection (`POST /v1/experience/reflect`, polled at `GET /v1/experience/reflections/:id`), and
// injection's switch and preview (Plan 0008 E4). Only a person's accept makes a proposal live; the worker injects live
// lessons alone, and a preview asks it for the exact block rather than guessing at it here.

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type AblationRequest,
  type ConversationExperienceResponse,
  type EvalRun,
  type ExperienceAblation,
  type ExperienceEffect,
  type ExperiencePreview,
  type ExperiencePreviewQuery,
  type ExperienceProbe,
  type ExperienceSettings,
  type LessonCounts as LessonCountsView,
  type LessonEvent,
  type LessonEvidence as LessonEvidenceView,
  type LessonReflection,
  type LessonSummary as LessonSummaryView,
  type Lesson as LessonView,
  ListCurationRoundsResponseSchema,
  type ListLessonsQuery,
  type ListLessonsResponse,
  type ProbeLessonRequest,
  type PutReflectionOverrideRequest,
  type ReflectionOverride as ReflectionOverrideView,
  type ReflectRequest,
  ReflectRequestSchema,
  type RejectLessonRequest,
  type ToolProposal,
  type UpdateExperienceSettingsRequest,
  type UpdateLessonRequest,
} from "@kerby/contracts";
import { audit, hintTenantWork, readUsageByDay } from "@kerby/control-plane";
import {
  ConversationBusyError,
  findConversation,
  isBusy,
  latestUserSeq,
  listMessageRows,
  listReflectionConversationIds,
} from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import { readTask, spawnInTx } from "@kerby/durable";
import { findCaseToMeasure, insertRunInTx, listLessonRuns } from "@kerby/evals";
import {
  acceptLesson,
  acceptRevision,
  countLessons,
  deleteReflectionOverride,
  findNearestLiveLessonTo,
  formatLessonLine,
  getLesson,
  type LessonEvidenceRecord,
  type LessonRecord,
  type LessonScope,
  LessonStateError,
  LessonValidationError,
  type LessonWithEvidence,
  type LintProblem,
  lintLesson,
  listCurationRounds,
  listEvidence,
  listLessonEvents,
  listLessonReflections,
  listLessonsPage,
  listReflectionOverrides,
  listToolProposals,
  type ReflectionRecord,
  readConversationExperience,
  readExperienceEffect,
  readExperienceSettings,
  readLessonRevisions,
  rejectLesson,
  rejectRevision,
  retireLesson,
  setReflectionOverride,
  type UpdateExperienceSettingsInput,
  type UpdateLessonInput,
  updateExperienceSettings,
  updateLesson,
} from "@kerby/experience";
import { errorFields, log } from "@kerby/observability";
import { getPrompt, saveDraft } from "@kerby/prompts";
import { z } from "zod";
import {
  type ApiDeps,
  ExperiencePreviewUnavailableError,
  InvalidReflectionTargetError,
  LessonEmbeddingUnavailableError,
  LessonLintError,
  NotFoundError,
  type Principal,
} from "../types/index.ts";

/** A worker's answer to `reflect-turn`: written by Kerby's own handler, still checked before its fields are read. */
const ReflectionResultSchema = z.object({
  outcome: z.enum(["recorded", "declined", "nothing_proposed", "failed", "error"]),
  lessonId: z.uuid().nullable(),
  reflectionConversationId: z.uuid().nullable(),
});

/** A worker's answer to `preview-experience`: the formatted block, its lines, and the settings it was built under. */
const PreviewResultSchema = z.object({
  seq: z.number().int().positive(),
  enabled: z.boolean(),
  mode: z.enum(["shadow", "inject"]),
  block: z.string(),
  lessons: z.array(z.object({ id: z.uuid(), line: z.string() })),
});

/** A worker's answer to `probe-lesson` (Plan 0008 E5). */
const ProbeResultSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("probed"),
    verdict: z.enum(["better", "same", "worse", "confounded"]),
    evidenceId: z.uuid(),
  }),
  z.object({ outcome: z.literal("skipped"), reason: z.string() }),
]);

/** A worker's answer to `ablate-lesson` (Plan 0008 E5). */
const AblationResultSchema = z.object({
  samples: z.number().int().nonnegative(),
  better: z.number().int().nonnegative(),
  same: z.number().int().nonnegative(),
  worse: z.number().int().nonnegative(),
  confounded: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  delta: z.number().min(-1).max(1).nullable(),
  turns: z.array(
    z.object({
      conversationId: z.uuid(),
      seq: z.number().int().positive().nullable(),
      verdict: z.enum(["better", "same", "worse", "confounded"]).nullable(),
      reason: z.string().nullable(),
    }),
  ),
});

/** A worker's answer to `embed-lesson` (ADR 0028). */
const EmbedResultSchema = z.object({ embedded: z.boolean(), reason: z.string().nullable() });

const ProbeParamsSchema = z.object({
  lessonId: z.uuid(),
  conversationId: z.uuid(),
  seq: z.number().int().positive(),
});

const AblationParamsSchema = z.object({
  lessonId: z.uuid(),
  conversationIds: z.array(z.uuid()),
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
      outcome: "recorded" | "declined" | "nothing_proposed" | "failed" | "error";
      lessonId: string | null;
      reflectionConversationId: string | null;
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

function lessonView(lesson: LessonWithEvidence, pending: LessonView["pending"] = null): LessonView {
  return {
    id: lesson.id,
    kind: lesson.kind,
    component: lesson.component,
    cue: lesson.cue,
    lesson: lesson.lesson,
    scope: lesson.scope,
    status: lesson.status,
    revision: lesson.revision,
    pendingRevision: lesson.pendingRevision,
    observations: lesson.observations,
    uses: lesson.uses,
    retiredReason: lesson.retiredReason,
    lastUsedAt: lesson.lastUsedAt?.toISOString() ?? null,
    createdAt: lesson.createdAt.toISOString(),
    updatedAt: lesson.updatedAt.toISOString(),
    evidence: lesson.evidence.map(evidenceView),
    pending,
  };
}

function summaryView(lesson: LessonRecord): LessonSummaryView {
  const { evidence, pending, ...rest } = lessonView({ ...lesson, evidence: [] });
  void evidence;
  void pending;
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

/**
 * `GET /v1/experience/effect`: admission, confounding, injection characters, stale lessons and undecided
 * contradictions — the view that ships before enablement (Plan 0008 E5).
 */
export async function getExperienceEffect(
  deps: ApiDeps,
  ctx: TenantContext,
): Promise<ExperienceEffect> {
  const effect = await readExperienceEffect(ctx.db);
  // Reflection's spend is billed under the curator's keys and each reflection conversation's: one query per day.
  const since = new Date(Date.now() - effect.injection.days * 24 * 60 * 60 * 1000);
  const reflections = await listReflectionConversationIds(ctx.db, since);
  const cost = await readUsageByDay(deps.control, ctx.tenantId, {
    since,
    heads: ["curator", ...reflections],
  });
  return {
    admission: effect.admission,
    injection: effect.injection,
    stale: effect.stale.map(summaryView),
    pendingRevisions: effect.pendingRevisions.map(summaryView),
    staleDays: effect.staleDays,
    reflection: { decisions: effect.decisions, cost },
  };
}

const reflectionRecordView = (record: Omit<ReflectionRecord, "conversationId" | "seq">) => ({
  outcome: record.outcome,
  lessonId: record.lessonId,
  reflectionConversationId: record.reflectionConversationId,
  error: record.error,
  createdAt: record.createdAt.toISOString(),
});

/**
 * `GET /v1/experience/conversations/:id/turns`: every turn of a conversation the caller sees, as the reflection loop
 * saw it (ADR 0028): its lessons, its sampling decision, and its reflection.
 */
export async function getConversationExperience(
  ctx: TenantContext,
  principal: Principal,
  conversationId: string,
): Promise<ConversationExperienceResponse> {
  if (!(await findConversation(ctx.db, conversationId, principal.visibility))) {
    throw new NotFoundError("conversation not found");
  }
  const turns = await readConversationExperience(ctx.db, conversationId);
  return {
    turns: turns.map((turn) => ({
      seq: turn.seq,
      injection: turn.injection,
      decision: turn.decision && {
        ...turn.decision,
        createdAt: turn.decision.createdAt.toISOString(),
      },
      reflection: turn.reflection && reflectionRecordView(turn.reflection),
    })),
  };
}

/** `GET /v1/experience/conversations/:id/rounds`: a reflection conversation's rounds with the curator (ADR 0028). */
export async function listConversationRounds(
  ctx: TenantContext,
  principal: Principal,
  conversationId: string,
): Promise<z.infer<typeof ListCurationRoundsResponseSchema>> {
  if (!(await findConversation(ctx.db, conversationId, principal.visibility))) {
    throw new NotFoundError("conversation not found");
  }
  const rounds = await listCurationRounds(ctx.db, conversationId);
  return ListCurationRoundsResponseSchema.parse({
    rounds: rounds.map((round) => ({
      round: round.round,
      callId: round.callId,
      proposal: round.proposal,
      lint: round.lint,
      nearest: round.nearest,
      firing: round.firing,
      decision: round.decision,
      direction: round.direction,
      question: round.question,
      action: round.action,
      lessonId: round.lessonId,
      accepted: round.accepted,
      rationale: round.rationale,
      createdAt: round.createdAt.toISOString(),
    })),
  });
}

/** `GET /v1/experience/lessons/:id/reflections`: the reflections that recorded this lesson, newest first. */
export async function listExperienceLessonReflections(
  ctx: TenantContext,
  id: string,
): Promise<{ reflections: LessonReflection[] }> {
  if (!(await getLesson(ctx.db, id))) throw new NotFoundError("lesson not found");
  const reflections = await listLessonReflections(ctx.db, id);
  return {
    reflections: reflections.map((record) => ({
      conversationId: record.conversationId,
      seq: record.seq,
      ...reflectionRecordView(record),
    })),
  };
}

/** `GET /v1/experience/lessons/:id/runs`: the eval runs that measured this lesson, newest first (ADR 0028). */
export async function listExperienceLessonRuns(
  ctx: TenantContext,
  id: string,
): Promise<{ runs: EvalRun[] }> {
  if (!(await getLesson(ctx.db, id))) throw new NotFoundError("lesson not found");
  return { runs: await listLessonRuns(ctx.db, id) };
}

/**
 * `POST /v1/experience/lessons/:id/revisions/:revision/accept`: the waiting refinement becomes the text (and is
 * embedded, and measured on the eval case it came from); `.../reject` drops it and the text stays.
 * Only the revision shown is decided: any other is a 409 (ADR 0028).
 */
export async function decideExperienceRevision(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  id: string,
  revision: number,
  accept: boolean,
): Promise<LessonView> {
  if (accept) {
    const lesson = await acceptRevision(ctx.db, id, revision, principal.actor);
    if (lesson.embeddingModel === null) {
      // The retrieval and "already known" checks need the new cue's vector; a slow worker leaves it to the next edit.
      await embedLesson(deps, ctx, lesson).catch((error: unknown) => {
        log("warn", "could not embed an accepted refinement", {
          lessonId: id,
          ...errorFields(error),
        });
      });
    }
    await measureLesson(deps, ctx, principal, id, "case").catch((error: unknown) => {
      log("warn", "could not start measuring an accepted refinement", {
        lessonId: id,
        ...errorFields(error),
      });
    });
  } else {
    await rejectRevision(ctx.db, id, revision, principal.actor);
  }
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: accept ? "experience.revision.accept" : "experience.revision.reject",
    detail: { lessonId: id, revision },
  });
  return getExperienceLesson(ctx, id);
}

/** `GET /v1/experience/tool-proposals`: what the reflector says would have helped, newest first. */
export async function listExperienceToolProposals(
  ctx: TenantContext,
): Promise<{ proposals: ToolProposal[] }> {
  const proposals = await listToolProposals(ctx.db);
  return {
    proposals: proposals.map((proposal) => ({
      ...proposal,
      createdAt: proposal.createdAt.toISOString(),
    })),
  };
}

/** `GET /v1/experience/reflection-overrides`: the chat prompts with rates of their own. */
export async function listExperienceOverrides(
  ctx: TenantContext,
): Promise<{ overrides: ReflectionOverrideView[] }> {
  return { overrides: await listReflectionOverrides(ctx.db) };
}

/** `PUT /v1/experience/reflection-overrides/:prompt`: a chat prompt's own rates (404 for no such chat prompt). */
export async function putExperienceOverride(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  promptName: string,
  rates: PutReflectionOverrideRequest,
): Promise<ReflectionOverrideView> {
  const prompt = await getPrompt(ctx.db, promptName);
  if (prompt?.prompt.kind !== "chat") throw new NotFoundError("chat prompt not found");
  await setReflectionOverride(ctx.db, promptName, rates);
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.override.set",
    detail: { prompt: promptName },
  });
  return { promptName, ...rates };
}

/** `DELETE /v1/experience/reflection-overrides/:prompt`: the tenant's rates apply again. */
export async function deleteExperienceOverride(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  promptName: string,
): Promise<void> {
  if (!(await deleteReflectionOverride(ctx.db, promptName))) {
    throw new NotFoundError("this prompt has no rates of its own");
  }
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.override.delete",
    detail: { prompt: promptName },
  });
}

/** `GET /v1/experience/lessons/:id`: the case file, with every observation that supports it (Plan 0008 E3). */
export async function getExperienceLesson(ctx: TenantContext, id: string): Promise<LessonView> {
  const lesson = await getLesson(ctx.db, id);
  if (!lesson) throw new NotFoundError("lesson not found");
  const [waiting] =
    lesson.pendingRevision === null
      ? []
      : await readLessonRevisions(ctx.db, [{ id, revision: lesson.pendingRevision }]);
  return lessonView(
    lesson,
    waiting
      ? {
          kind: waiting.kind,
          component: waiting.component,
          cue: waiting.cue,
          lesson: waiting.lesson,
          scope: waiting.scope,
        }
      : null,
  );
}

/**
 * Wait for a task a worker answers interactively (a preview, a cue's embedding), as `POST /v1/search` does: polled
 * with backoff until `searchWaitMs`; `failed` or `timeout` otherwise.
 */
async function waitForTask(
  deps: ApiDeps,
  ctx: TenantContext,
  name: "preview-experience" | "embed-lesson",
  taskId: string,
): Promise<{ state: "completed"; result: unknown } | { state: "failed" | "timeout" }> {
  const deadline = Date.now() + deps.settings.searchWaitMs;
  let pause = FIRST_PREVIEW_POLL_MS;
  for (;;) {
    const task = await readTask(ctx.db, name, taskId);
    if (task?.state === "completed") return { state: "completed", result: task.result };
    if (task === undefined || task.state === "failed" || task.state === "cancelled") {
      return { state: "failed" };
    }
    const left = deadline - Date.now();
    if (left <= 0) return { state: "timeout" };
    await sleep(Math.min(pause, left));
    pause = Math.min(pause * 2, MAX_PREVIEW_POLL_MS);
  }
}

/**
 * Embed a lesson's cue now (ADR 0028): only a worker can open the tenant's key, so this asks `embed-lesson` and waits
 * briefly. `embedded: false` with a reason when there is no model or the provider refused; undefined when the worker
 * did not answer in time.
 */
async function embedLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  lesson: { id: string; cueKey: string },
): Promise<z.infer<typeof EmbedResultSchema> | undefined> {
  // One attempt: the caller is waiting now, and the next accept or edit asks again.
  const { taskId } = await ctx.db.transaction((tx) =>
    spawnInTx(
      tx,
      "embed-lesson",
      { lessonId: lesson.id, cueKey: lesson.cueKey },
      { idempotencyKey: `embed:${randomUUID()}`, maxAttempts: 1, retry: { kind: "none" } },
    ),
  );
  await hintTenantWork(deps.control, ctx.tenantId).catch((error: unknown) => {
    log(
      "warn",
      "could not hint workers; the full sweep will find the embedding",
      errorFields(error),
    );
  });
  const waited = await waitForTask(deps, ctx, "embed-lesson", taskId);
  if (waited.state !== "completed") return undefined;
  const result = EmbedResultSchema.safeParse(waited.result);
  if (!result.success) {
    log("error", "an embed task completed with a malformed result", { taskId });
    return undefined;
  }
  return result.data;
}

/**
 * `GET /v1/experience/lessons/:id/events`: the lesson's timeline, every change with who made it and its before and
 * after, oldest first (ADR 0028). Tenant content: it quotes the lesson.
 */
export async function listExperienceLessonEvents(
  ctx: TenantContext,
  id: string,
): Promise<{ events: LessonEvent[] }> {
  if (!(await getLesson(ctx.db, id))) throw new NotFoundError("lesson not found");
  const events = await listLessonEvents(ctx.db, id);
  return {
    events: events.map((event) => ({
      id: event.id,
      type: event.type,
      actor: event.actor,
      conversationId: event.conversationId,
      seq: event.seq,
      revision: event.revision,
      before: event.before,
      after: event.after,
      createdAt: event.createdAt.toISOString(),
    })),
  };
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
  const before = await getLesson(ctx.db, id);
  if (!before) throw new NotFoundError("lesson not found");
  // The same lint the console's form runs, on the lesson as it would read after the edit: the server never trusts the
  // form. The duplicate check waits for the accept, which has the new cue's vector.
  const problems = lintLesson({
    cue: update.cue ?? before.cue,
    lesson: update.lesson ?? before.lesson,
    component: update.component ?? before.component,
    scope: update.scope ?? before.scope,
  });
  if (problems.length > 0) throw new LessonLintError(problems);
  const updated = await updateLesson(ctx.db, id, update, principal.actor);
  if (updated.cueKey !== before.cueKey) {
    // The edit cleared the old cue's vector; embed the new one now. The edit stands either way: an accept embeds again.
    const embedded = await embedLesson(deps, ctx, updated);
    if (embedded === undefined)
      log("warn", "an edited lesson's cue was not embedded in time", { lessonId: id });
  }
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.lesson.update",
    detail: { lessonId: id, fields: Object.keys(patch).join(",") },
  });
  return getExperienceLesson(ctx, id);
}

/**
 * The Studio bridge (ADR 0026, Plan 0008 E5): accepting a `component: system` lesson scoped to a chat prompt appends its
 * line to that prompt's draft, never a publish. A person tries it in the existing draft bar and playground. The accept
 * already happened, so a missing prompt, a decision model or a full quota is logged and never undoes it.
 */
async function draftForAcceptedLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  lesson: LessonWithEvidence,
): Promise<void> {
  if (lesson.component !== "system" || !lesson.scope.startsWith("prompt:")) return;
  const name = lesson.scope.slice("prompt:".length);
  try {
    const stored = await getPrompt(ctx.db, name);
    if (stored?.prompt.draft.kind !== "chat") return;
    const line = formatLessonLine(lesson);
    const text = stored.prompt.draft.text;
    if (text.includes(line)) return;
    await saveDraft(
      ctx.db,
      name,
      {
        revision: stored.prompt.draftRevision,
        draft: { ...stored.prompt.draft, text: text === "" ? line : `${text}\n\n${line}` },
        actor: principal.actor,
      },
      { storageBytes: principal.limits.storageBytes ?? deps.settings.defaultStorageBytes },
    );
  } catch (error) {
    // The lesson is live whatever happens to the draft; the person can add the line in Studio by hand.
    log("warn", "could not draft a prompt from an accepted lesson", {
      lessonId: lesson.id,
      ...errorFields(error),
    });
  }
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
  // The duplicate check compares vectors, so a lesson without one (its cue was never embedded, or was edited) is
  // embedded first. No model or a refusal leaves the check to the text; a worker that did not answer is a retry.
  if (current.embeddingModel === null) {
    const embedded = await embedLesson(deps, ctx, current);
    if (embedded === undefined) {
      throw new LessonEmbeddingUnavailableError(
        "the lesson's cue could not be embedded in time to check it against the library; try again in a moment",
      );
    }
  }
  const nearest = await findNearestLiveLessonTo(ctx.db, id);
  const problems: LintProblem[] = lintLesson({
    cue: current.cue,
    lesson: current.lesson,
    component: current.component,
    scope: current.scope,
    nearestLive: nearest ?? null,
  });
  if (problems.length > 0) throw new LessonLintError(problems);
  // Only the revision that was checked goes live: an edit in between is a 409, and so is a second reviewer.
  await acceptLesson(ctx.db, id, { actor: principal.actor, revision: current.revision });
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.lesson.accept",
    detail: { lessonId: id },
  });
  await draftForAcceptedLesson(deps, ctx, principal, current);
  // A lesson learned from a failed eval case is measured on that case now that it is live (ADR 0028).
  await measureLesson(deps, ctx, principal, current.id, "case").catch((error: unknown) => {
    log("warn", "could not start measuring an accepted lesson", {
      lessonId: id,
      ...errorFields(error),
    });
  });
  return getExperienceLesson(ctx, id);
}

/**
 * Start an eval run that measures a live lesson (ADR 0028): `case` re-runs the failed case it was learned from (the
 * newest such evidence) against that run's target, with the outcome it had as the baseline; `suite` runs that case's
 * whole suite. The run is linked to the lesson, whose timeline records what it measured. Undefined when no evidence of
 * the lesson is a failed case that still exists.
 */
async function measureLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  lessonId: string,
  scope: "case" | "suite",
): Promise<EvalRun | undefined> {
  const evidence = await listEvidence(ctx.db, lessonId);
  for (const seen of evidence.toReversed()) {
    const found = await findCaseToMeasure(ctx.db, seen.conversationId);
    if (!found) continue;
    const run = await ctx.db.transaction(async (tx) => {
      const made = await insertRunInTx(tx, {
        suiteId: found.suiteId,
        target: found.target,
        body: found.body,
        createdBy: principal.actor,
        storageBytes: principal.limits.storageBytes ?? deps.settings.defaultStorageBytes,
        lessonId,
        ...(scope === "case" ? { caseIds: [found.caseId], baseline: found.baseline } : {}),
      });
      await spawnInTx(tx, "run-eval", { runId: made.id }, { idempotencyKey: `eval:${made.id}` });
      return made;
    });
    await audit(deps.control, {
      tenantId: principal.tenantId,
      actor: principal.actor,
      action: "experience.lesson.measure",
      detail: { lessonId, runId: run.id, scope },
    });
    await hintTenantWork(deps.control, ctx.tenantId).catch((error: unknown) => {
      log("warn", "could not hint workers; the full sweep will find the run", errorFields(error));
    });
    return run;
  }
  return undefined;
}

/**
 * `POST /v1/experience/lessons/:id/measure`: run the whole suite of the eval case a live lesson was learned from, with
 * the lesson live (ADR 0028). 409 when the lesson is not live or was not learned from a failed eval case.
 */
export async function measureExperienceLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  id: string,
): Promise<EvalRun> {
  const lesson = await getLesson(ctx.db, id);
  if (!lesson) throw new NotFoundError("lesson not found");
  if (lesson.status !== "live") {
    throw new LessonStateError("only a live lesson can be measured: accept it first");
  }
  const run = await measureLesson(deps, ctx, principal, id, "suite");
  if (!run) {
    throw new LessonStateError(
      "this lesson was not learned from a failed eval case that still exists: there is no suite to measure it on",
    );
  }
  return run;
}

/**
 * `POST /v1/experience/lessons/:id/reject`: only a proposal can be rejected (else 409); the reason is kept beside the
 * retired row so the review's outcome is measurable later (Plan 0008 E3, ADR 0028).
 */
export async function rejectExperienceLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  id: string,
  body: RejectLessonRequest,
): Promise<LessonView> {
  await rejectLesson(ctx.db, id, { actor: principal.actor, reason: body.reason });
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.lesson.reject",
    detail: { lessonId: id, reason: body.reason },
  });
  return getExperienceLesson(ctx, id);
}

/**
 * `POST /v1/experience/lessons/:id/retire`: a live lesson leaves retrieval but the row and its evidence stay. Anything
 * else is a 409: a proposal is rejected, a retired lesson already is (ADR 0028).
 */
export async function retireExperienceLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  id: string,
): Promise<LessonView> {
  await retireLesson(ctx.db, id, { actor: principal.actor });
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.lesson.retire",
    detail: { lessonId: id },
  });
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
      "reflect-turn",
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

/**
 * `POST /v1/experience/lessons/:id/probe`: replay one finished turn without and with the lesson, compare the answers,
 * and add a `contrast` evidence row. Refused when the lesson is retired or the turn is not a finished user message;
 * whether its tools are all read-only is the worker's decision, since only it knows what the conversation offers now.
 */
export async function probeExperienceLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  id: string,
  body: ProbeLessonRequest,
): Promise<{ id: string }> {
  const lesson = await getLesson(ctx.db, id);
  if (!lesson) throw new NotFoundError("lesson not found");
  if (lesson.status === "retired") {
    throw new LessonValidationError("a retired lesson cannot be probed");
  }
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
    throw new ConversationBusyError(
      "this conversation is running a turn; probe it when it finishes",
    );
  }
  const { taskId } = await ctx.db.transaction((tx) =>
    spawnInTx(
      tx,
      "probe-lesson",
      { lessonId: id, conversationId: body.conversationId, seq: body.seq },
      { idempotencyKey: `probe:${id}:${body.conversationId}:${body.seq}` },
    ),
  );
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.probe",
    detail: { lessonId: id, conversationId: body.conversationId, seq: body.seq, taskId },
  });
  await hintTenantWork(deps.control, ctx.tenantId).catch((error: unknown) => {
    log("warn", "could not hint workers; the full sweep will find the probe", errorFields(error));
  });
  return { id: taskId };
}

/** `GET /v1/experience/probes/:id`: a probe's state and, once done, its comparison (Plan 0008 E5). */
export async function getExperienceProbe(
  ctx: TenantContext,
  principal: Principal,
  id: string,
): Promise<ExperienceProbe> {
  const task = await readTask(ctx.db, "probe-lesson", id);
  if (!task) throw new NotFoundError("probe not found");
  const params = ProbeParamsSchema.safeParse(task.params);
  if (!params.success) throw new Error(`probe task ${task.id} has params this API did not write`);
  const conversation = await findConversation(
    ctx.db,
    params.data.conversationId,
    principal.visibility,
  );
  if (!conversation) throw new NotFoundError("probe not found");
  const identity = {
    id: task.id,
    lessonId: params.data.lessonId,
    conversationId: params.data.conversationId,
    seq: params.data.seq,
    createdAt: task.createdAt.toISOString(),
  };
  switch (task.state) {
    case "pending":
    case "sleeping":
      return { ...identity, status: "pending" };
    case "running":
      return { ...identity, status: "running" };
    case "completed": {
      const result = ProbeResultSchema.safeParse(task.result);
      if (!result.success) {
        return { ...identity, status: "failed", error: "the probe has no result" };
      }
      return result.data.outcome === "probed"
        ? {
            ...identity,
            status: "completed",
            outcome: "probed",
            verdict: result.data.verdict,
            evidenceId: result.data.evidenceId,
            reason: null,
          }
        : {
            ...identity,
            status: "completed",
            outcome: "skipped",
            verdict: null,
            evidenceId: null,
            reason: result.data.reason,
          };
    }
    case "failed":
    case "cancelled":
      return {
        ...identity,
        status: "failed",
        error: "the probe failed after several attempts; ask for it again",
      };
  }
}

/**
 * `POST /v1/experience/lessons/:id/ablation`: replay a set of past conversations without and with a live lesson and
 * aggregate the comparisons. Each call is its own sample: a probe is stochastic, so a repeated set is not the same task.
 */
export async function ablateExperienceLesson(
  deps: ApiDeps,
  ctx: TenantContext,
  principal: Principal,
  id: string,
  body: AblationRequest,
): Promise<{ id: string }> {
  const lesson = await getLesson(ctx.db, id);
  if (!lesson) throw new NotFoundError("lesson not found");
  if (lesson.status !== "live") {
    throw new LessonValidationError("only a live lesson can be ablated: accept it first");
  }
  for (const conversationId of body.conversationIds) {
    const conversation = await findConversation(ctx.db, conversationId, principal.visibility);
    if (!conversation) throw new NotFoundError(`conversation ${conversationId} not found`);
  }
  const { taskId } = await ctx.db.transaction((tx) =>
    spawnInTx(
      tx,
      "ablate-lesson",
      { lessonId: id, conversationIds: body.conversationIds },
      { idempotencyKey: `ablate:${randomUUID()}` },
    ),
  );
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.ablation",
    detail: { lessonId: id, conversations: body.conversationIds.length, taskId },
  });
  await hintTenantWork(deps.control, ctx.tenantId).catch((error: unknown) => {
    log(
      "warn",
      "could not hint workers; the full sweep will find the ablation",
      errorFields(error),
    );
  });
  return { id: taskId };
}

/** `GET /v1/experience/ablations/:id`: state, sample counts and the delta once a worker has written them (Plan 0008 E5). */
export async function getExperienceAblation(
  ctx: TenantContext,
  id: string,
): Promise<ExperienceAblation> {
  const task = await readTask(ctx.db, "ablate-lesson", id);
  if (!task) throw new NotFoundError("ablation not found");
  const params = AblationParamsSchema.safeParse(task.params);
  if (!params.success)
    throw new Error(`ablation task ${task.id} has params this API did not write`);
  const identity = {
    id: task.id,
    lessonId: params.data.lessonId,
    createdAt: task.createdAt.toISOString(),
  };
  switch (task.state) {
    case "pending":
    case "sleeping":
      return { ...identity, status: "pending" };
    case "running":
      return { ...identity, status: "running" };
    case "completed": {
      const result = AblationResultSchema.safeParse(task.result);
      if (!result.success) {
        return { ...identity, status: "failed", error: "the ablation has no result" };
      }
      return { ...identity, status: "completed", ...result.data };
    }
    case "failed":
    case "cancelled":
      return {
        ...identity,
        status: "failed",
        error: "the ablation failed after several attempts; ask for it again",
      };
  }
}

/** One reflection's state for the console's poll: the task's result once a worker has written it (ADR 0026). */
export async function getReflection(
  ctx: TenantContext,
  principal: Principal,
  id: string,
): Promise<ReflectionView> {
  const task = await readTask(ctx.db, "reflect-turn", id);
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
        reflectionConversationId: result.data.reflectionConversationId,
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
  // The request was parsed at the boundary: only the fields it named are here, and only those change.
  const changed = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as UpdateExperienceSettingsInput;
  const updated = await updateExperienceSettings(ctx.db, changed);
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action: "experience.settings.put",
    // Names and switches only: models and rates are the tenant's settings, not its content, but the log needs no more.
    detail: {
      fields: Object.keys(changed).sort().join(","),
      reflectionEnabled: updated.reflectionEnabled,
      injectionEnabled: updated.injectionEnabled,
      mode: updated.mode,
      approval: updated.approval,
    },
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

  const waited = await waitForTask(deps, ctx, "preview-experience", taskId);
  if (waited.state !== "completed") {
    throw new ExperiencePreviewUnavailableError(
      waited.state === "timeout"
        ? "the preview timed out; try again in a moment"
        : "the preview could not be built",
    );
  }
  const result = PreviewResultSchema.safeParse(waited.result);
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

function settingsView(
  settings: Awaited<ReturnType<typeof readExperienceSettings>>,
): ExperienceSettings {
  return {
    reflectionEnabled: settings.reflectionEnabled,
    injectionEnabled: settings.injectionEnabled,
    mode: settings.mode,
    approval: settings.approval,
    reflectorModel: settings.reflectorModel,
    reflectorReasoning: settings.reflectorReasoning,
    curatorModel: settings.curatorModel,
    curatorReasoning: settings.curatorReasoning,
    embeddingModel: settings.embeddingModel,
    minSimilarity: settings.minSimilarity,
    failedCheckRate: settings.failedCheckRate,
    signalRate: settings.signalRate,
    passedRate: settings.passedRate,
    updatedAt: settings.updatedAt?.toISOString() ?? null,
  };
}
