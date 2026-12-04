// Repository for the experience library tables (ADR 0026, 0028).
// A lesson is created with evidence or not at all; its text is versioned (`lesson_revisions`); every change to it writes
// a `lesson_events` row in the same transaction, with the actor and the before and after. Retiring keeps the row and
// frees its `(scope, component, cue_key)` slot; nothing takes a live lesson out of retrieval without an event.
import { isUuid, type TenantDb, type TenantQueryable, type TenantTx } from "@kerby/db";
import { errorCode } from "@kerby/observability";
import {
  EvidenceRequiredError,
  LessonLimitError,
  LessonNotFoundError,
  LessonStateError,
  LessonValidationError,
} from "./errors.ts";
import {
  APPROVALS,
  type Approval,
  cueKey,
  EVIDENCE_KINDS,
  type EvidenceKind,
  EXPERIENCE_BUDGET_CHARS,
  EXPERIENCE_MODES,
  type ExperienceMode,
  type ExperienceSettingsRecord,
  INJECTION_WINDOW_DAYS,
  isLessonScope,
  LESSON_COMPONENTS,
  LESSON_KINDS,
  type LessonComponent,
  type LessonEventRecord,
  type LessonEventType,
  type LessonEvidenceRecord,
  type LessonKind,
  type LessonRecord,
  type LessonScope,
  type LessonStatus,
  type LessonText,
  type LessonWithEvidence,
  MAX_CUE_TEXT,
  MAX_LESSON_TEXT,
  MAX_LESSONS,
  REASONING_LEVELS,
  REFLECTION_OUTCOMES,
  type ReasoningLevel,
  type ReflectionOutcome,
  type ReflectionRecord,
  STALE_LESSON_DAYS,
  vectorLiteral,
} from "./types.ts";

/** @public One supporting observation to attach to a lesson (ADR 0026). */
export type EvidenceInput = {
  conversationId: string;
  seq: number;
  kind: EvidenceKind;
  edit?: Record<string, unknown> | null;
};

/** @public Input for creating a lesson, or corroborating the one in its cue's slot (ADR 0026, 0028). */
export type UpsertLessonInput = LessonText & {
  /** Defaults to `"proposed"`; retired lessons cannot be created directly. */
  status?: Exclude<LessonStatus, "retired">;
  embedding?: { model: string; vector: readonly number[] } | null;
  /** Required: a lesson without an evidence row is refused by the repo (ADR 0026). */
  evidence: EvidenceInput;
  /** Who made it: `reflection:<id>`, `curator`, `user:<id>`, `key:<id>`, ... (ADR 0028). */
  actor: string;
};

/** @public Filter options for `listLessons` (Plan 0008 E1, E3). */
export type ListLessonsFilter = {
  status?: LessonStatus;
  kind?: LessonKind;
  component?: LessonComponent;
  scope?: LessonScope;
  limit?: number;
};

/** @public One page of the console's review inbox, library or retired shelf (Plan 0008 E3). */
export type ListLessonsPageFilter = ListLessonsFilter & {
  /** Words to find in the cue or the lesson. */
  q?: string;
  /** A previous page's `nextCursor`. */
  cursor?: string;
};

/** @public A page of lessons plus the cursor for the next, as `GET /v1/experience/lessons` answers (Plan 0008 E3). */
export type LessonsPage = {
  lessons: LessonRecord[];
  nextCursor: string | null;
};

/** @public The badge counts: proposals waiting, live lessons, retired ones (Plan 0008 E3). */
export type LessonCounts = {
  pending: number;
  live: number;
  retired: number;
};

/** @public What one finished turn's injection was: the lessons by id and revision, and the exact block (ADR 0028). */
export type TurnExperienceInput = {
  conversationId: string;
  seq: number;
  mode: ExperienceMode;
  lessons: readonly { id: string; revision: number }[];
  /** The block the turn saw (or, in shadow, would have seen); empty when no lesson matched. */
  block: string;
};

/** @public Reflections that recorded a lesson, over every attempt (Plan 0008 E5, ADR 0028). */
export type ExperienceAdmission = {
  total: number;
  recorded: number;
  declined: number;
  nothingProposed: number;
  failed: number;
  /** Recorded divided by attempts; null before the first reflection. */
  rate: number | null;
};

/** @public What injection cost over the window: characters per turn, and turns with something injected (Plan 0008 E5). */
export type ExperienceInjection = {
  turns: number;
  injectedTurns: number;
  characters: number;
  /** Characters divided by turns, over turns that had injection on; null with no turn. */
  averagePerTurn: number | null;
  /** The per-turn block budget the average is read against. */
  budget: number;
  /** The window's length in days. */
  days: number;
};

/** @public `GET /v1/experience/effect`: the library's measured effect at a glance (Plan 0008 E5, ADR 0028). */
export type ExperienceEffect = {
  admission: ExperienceAdmission;
  injection: ExperienceInjection;
  /** Live lessons with no application in `STALE_LESSON_DAYS` (never used, or last used before that). */
  stale: LessonRecord[];
  /** Lessons with a refinement waiting for a person. */
  pendingRevisions: LessonRecord[];
  staleDays: number;
  /** Turns decided on per class over the injection window, and how many were sampled (ADR 0028). */
  decisions: { class: ReflectionClass; decided: number; sampled: number }[];
};

/** @public The fields a person may correct on a lesson; status changes go through accept, reject or retire (Plan 0008 E3). */
export type UpdateLessonInput = {
  kind?: LessonKind | undefined;
  component?: LessonComponent | undefined;
  cue?: string | undefined;
  lesson?: string | undefined;
  scope?: LessonScope | undefined;
};

/** @public Partial update for `experience_settings` (Plan 0008 E4, ADR 0028). */
export type UpdateExperienceSettingsInput = {
  reflectionEnabled?: boolean;
  injectionEnabled?: boolean;
  mode?: ExperienceMode;
  approval?: Approval;
  reflectorModel?: string | null;
  reflectorReasoning?: ReasoningLevel | null;
  curatorModel?: string | null;
  curatorReasoning?: ReasoningLevel | null;
  embeddingModel?: string | null;
  minSimilarity?: number;
  failedCheckRate?: number;
  signalRate?: number;
  passedRate?: number;
};

type LessonRow = {
  id: string;
  kind: LessonKind;
  component: LessonComponent;
  cue: string;
  lesson: string;
  scope: LessonScope;
  status: LessonStatus;
  revision: number;
  pending_revision: number | null;
  observations: number;
  uses: number;
  embedding_model: string | null;
  cue_key: string;
  retired_reason: string | null;
  last_used_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

type EvidenceRow = {
  id: string;
  lesson_id: string;
  conversation_id: string;
  seq: number;
  kind: EvidenceKind;
  edit: Record<string, unknown> | null;
  created_at: Date;
};

type ReflectionRow = {
  id: string;
  conversation_id: string;
  seq: number;
  outcome: ReflectionOutcome;
  lesson_id: string | null;
  reflection_conversation_id: string | null;
  error: string | null;
  created_at: Date;
};

type SettingsRow = {
  reflection_enabled: boolean;
  injection_enabled: boolean;
  mode: ExperienceMode;
  approval: Approval;
  reflector_model: string | null;
  reflector_reasoning: ReasoningLevel | null;
  curator_model: string | null;
  curator_reasoning: ReasoningLevel | null;
  embedding_model: string | null;
  min_similarity: number;
  failed_check_rate: number;
  signal_rate: number;
  passed_rate: number;
  updated_at: Date | null;
};

type EventRow = {
  id: string;
  lesson_id: string;
  type: LessonEventType;
  actor: string;
  conversation_id: string | null;
  seq: number | null;
  revision: number | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  created_at: Date;
};

export const LESSON_COLUMNS = `id, kind, component, cue, lesson, scope, status, revision, pending_revision, observations,
  uses, embedding_model, cue_key, retired_reason, last_used_at, created_at, updated_at`;

const EVIDENCE_COLUMNS = "id, lesson_id, conversation_id, seq, kind, edit, created_at";
const REFLECTION_COLUMNS =
  "id, conversation_id, seq, outcome, lesson_id, reflection_conversation_id, error, created_at";
const SETTINGS_COLUMNS = `reflection_enabled, injection_enabled, mode, approval, reflector_model, reflector_reasoning,
  curator_model, curator_reasoning, embedding_model, min_similarity, failed_check_rate, signal_rate, passed_rate,
  updated_at`;
const EVENT_COLUMNS =
  "id, lesson_id, type, actor, conversation_id, seq, revision, before, after, created_at";

export function lessonFromRow(row: LessonRow): LessonRecord {
  return {
    id: row.id,
    kind: row.kind,
    component: row.component,
    cue: row.cue,
    lesson: row.lesson,
    scope: row.scope,
    status: row.status,
    revision: row.revision,
    pendingRevision: row.pending_revision,
    observations: row.observations,
    uses: row.uses,
    embeddingModel: row.embedding_model,
    cueKey: row.cue_key,
    retiredReason: row.retired_reason,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function evidenceFromRow(row: EvidenceRow): LessonEvidenceRecord {
  return {
    id: row.id,
    lessonId: row.lesson_id,
    conversationId: row.conversation_id,
    seq: row.seq,
    kind: row.kind,
    edit: row.edit,
    createdAt: row.created_at,
  };
}

function reflectionFromRow(row: ReflectionRow): ReflectionRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    seq: row.seq,
    outcome: row.outcome,
    lessonId: row.lesson_id,
    reflectionConversationId: row.reflection_conversation_id,
    error: row.error,
    createdAt: row.created_at,
  };
}

function settingsFromRow(row: SettingsRow): ExperienceSettingsRecord {
  return {
    reflectionEnabled: row.reflection_enabled,
    injectionEnabled: row.injection_enabled,
    mode: row.mode,
    approval: row.approval,
    reflectorModel: row.reflector_model,
    reflectorReasoning: row.reflector_reasoning,
    curatorModel: row.curator_model,
    curatorReasoning: row.curator_reasoning,
    embeddingModel: row.embedding_model,
    minSimilarity: row.min_similarity,
    failedCheckRate: row.failed_check_rate,
    signalRate: row.signal_rate,
    passedRate: row.passed_rate,
    updatedAt: row.updated_at,
  };
}

function eventFromRow(row: EventRow): LessonEventRecord {
  return {
    id: Number(row.id),
    lessonId: row.lesson_id,
    type: row.type,
    actor: row.actor,
    conversationId: row.conversation_id,
    seq: row.seq,
    revision: row.revision,
    before: row.before,
    after: row.after,
    createdAt: row.created_at,
  };
}

/** A lesson's text and state, as an event's before and after quote it. */
const snapshot = (row: Pick<LessonRow, keyof LessonText | "status">) => ({
  kind: row.kind,
  component: row.component,
  cue: row.cue,
  lesson: row.lesson,
  scope: row.scope,
  status: row.status,
});

function validateActor(actor: string): string {
  const trimmed = actor.trim();
  if (trimmed.length === 0 || trimmed.length > 200) {
    throw new LessonValidationError("an actor names who made the change, in 1 to 200 characters");
  }
  return trimmed;
}

/** Append one event to a lesson's timeline, in the caller's transaction (ADR 0028). */
async function insertEvent(
  tx: TenantQueryable,
  input: {
    lessonId: string;
    type: LessonEventType;
    actor: string;
    source?: { conversationId: string; seq: number } | undefined;
    revision?: number | null;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
  },
): Promise<void> {
  await tx.query(
    `insert into lesson_events (lesson_id, type, actor, conversation_id, seq, revision, before, after)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
    [
      input.lessonId,
      input.type,
      input.actor,
      input.source?.conversationId ?? null,
      input.source?.seq ?? null,
      input.revision ?? null,
      input.before == null ? null : JSON.stringify(input.before),
      input.after == null ? null : JSON.stringify(input.after),
    ],
  );
}

function validateEvidence(evidence: EvidenceInput | null | undefined): EvidenceInput {
  if (!evidence) {
    throw new EvidenceRequiredError("a lesson requires at least one supporting evidence reference");
  }
  if (!isUuid(evidence.conversationId)) {
    throw new EvidenceRequiredError("evidence conversationId must be a valid UUID");
  }
  if (!Number.isInteger(evidence.seq) || evidence.seq <= 0) {
    throw new EvidenceRequiredError(`evidence seq must be a positive integer, not ${evidence.seq}`);
  }
  if (!EVIDENCE_KINDS.includes(evidence.kind)) {
    throw new EvidenceRequiredError(`unknown evidence kind "${String(evidence.kind)}"`);
  }
  return evidence;
}

/** A lesson's text, checked at the boundary: known kind and component, cue and lesson within their caps, a scope. */
function validateText(input: LessonText): LessonText {
  if (!LESSON_KINDS.includes(input.kind)) {
    throw new LessonValidationError(`unknown lesson kind "${String(input.kind)}"`);
  }
  if (!LESSON_COMPONENTS.includes(input.component)) {
    throw new LessonValidationError(`unknown lesson component "${String(input.component)}"`);
  }
  const cue = input.cue.trim();
  if (cue.length === 0 || cue.length > MAX_CUE_TEXT) {
    throw new LessonValidationError(
      `cue must be between 1 and ${MAX_CUE_TEXT} characters, got ${cue.length}`,
    );
  }
  const lesson = input.lesson.trim();
  if (lesson.length === 0 || lesson.length > MAX_LESSON_TEXT) {
    throw new LessonValidationError(
      `lesson must be between 1 and ${MAX_LESSON_TEXT} characters, got ${lesson.length}`,
    );
  }
  if (!isLessonScope(input.scope)) {
    throw new LessonValidationError(
      'scope must be "global", "prompt:<name>", or "user:<externalUserId>"',
    );
  }
  return { kind: input.kind, component: input.component, cue, lesson, scope: input.scope };
}

type ValidatedLesson = LessonText & {
  status: Exclude<LessonStatus, "retired">;
  embeddingLiteral: string | null;
  embeddingModel: string | null;
  key: string;
  evidence: EvidenceInput;
  actor: string;
};

function validateLessonInput(input: UpsertLessonInput): ValidatedLesson {
  const evidence = validateEvidence(input.evidence);
  const text = validateText(input);
  const status = input.status ?? "proposed";
  if (status !== "proposed" && status !== "live") {
    throw new LessonValidationError(`initial lesson status must be "proposed" or "live"`);
  }
  let embeddingLiteral: string | null = null;
  let embeddingModel: string | null = null;
  if (input.embedding != null) {
    const model = input.embedding.model.trim();
    if (model.length === 0) {
      throw new LessonValidationError("embedding model must be non-empty when embedding is set");
    }
    try {
      embeddingLiteral = vectorLiteral(input.embedding.vector);
    } catch (error) {
      throw new LessonValidationError((error as Error).message, { cause: error });
    }
    embeddingModel = model;
  }
  return {
    ...text,
    status,
    embeddingLiteral,
    embeddingModel,
    key: cueKey(text.cue),
    evidence,
    actor: validateActor(input.actor),
  };
}

/** Record a lesson's text as revision `revision`; a repeat of the same revision changes nothing. */
async function insertRevisionRow(
  db: TenantQueryable,
  lessonId: string,
  revision: number,
  text: LessonText,
): Promise<void> {
  await db.query(
    `insert into lesson_revisions (lesson_id, revision, kind, component, cue, lesson, scope)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (lesson_id, revision) do nothing`,
    [lessonId, revision, text.kind, text.component, text.cue, text.lesson, text.scope],
  );
}

async function insertEvidenceRow(
  db: TenantQueryable,
  lessonId: string,
  evidence: EvidenceInput,
): Promise<LessonEvidenceRecord> {
  const { rows } = await db.query<EvidenceRow>(
    `insert into lesson_evidence (lesson_id, conversation_id, seq, kind, edit)
     values ($1, $2, $3, $4, $5::jsonb)
     returning ${EVIDENCE_COLUMNS}`,
    [
      lessonId,
      evidence.conversationId,
      evidence.seq,
      evidence.kind,
      evidence.edit == null ? null : JSON.stringify(evidence.edit),
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("inserting lesson_evidence returned no row");
  return evidenceFromRow(row);
}

/** Lock a lesson for a change; not found (or not a UUID) is `LessonNotFoundError`. */
async function lockLesson(tx: TenantQueryable, lessonId: string): Promise<LessonRow> {
  if (!isUuid(lessonId)) throw new LessonNotFoundError("lesson not found");
  const { rows } = await tx.query<LessonRow>(
    `select ${LESSON_COLUMNS} from lessons where id = $1 for update`,
    [lessonId],
  );
  const row = rows[0];
  if (!row) throw new LessonNotFoundError("lesson not found");
  return row;
}

/**
 * @public Create a lesson, or corroborate the active one already in its `(scope, component, cue)` slot: one more
 * observation and an evidence row, its text unchanged. Refused without valid evidence, or when a new lesson would pass
 * `MAX_LESSONS` (counted under a tenant-wide lock). Each writes its event in the same transaction (ADR 0028).
 */
export async function upsertLesson(
  db: TenantDb,
  input: UpsertLessonInput,
): Promise<{ lesson: LessonRecord; evidence: LessonEvidenceRecord; created: boolean }> {
  return db.transaction((tx) => upsertLessonInTx(tx, input));
}

/** @public `upsertLesson` inside the caller's transaction, so a curator's accept writes its round with it (ADR 0028). */
export async function upsertLessonInTx(
  tx: TenantTx,
  input: UpsertLessonInput,
): Promise<{ lesson: LessonRecord; evidence: LessonEvidenceRecord; created: boolean }> {
  const data = validateLessonInput(input);
  // Tenant-wide: two reflections finishing at once would otherwise both count 499 and both insert.
  await tx.query("select pg_advisory_xact_lock(hashtext('kerby.lessons.create'))");
  const existing = await tx.query<LessonRow>(
    `select ${LESSON_COLUMNS} from lessons
      where scope = $1 and component = $2 and cue_key = $3 and status <> 'retired'
      for update`,
    [data.scope, data.component, data.key],
  );
  const found = existing.rows[0];
  if (found) {
    const corroborated = await corroborate(tx, found, data.evidence, data.actor);
    return { ...corroborated, created: false };
  }
  const { rows: counted } = await tx.query<{ count: number }>(
    "select count(*)::int as count from lessons where status <> 'retired'",
  );
  if ((counted[0]?.count ?? 0) >= MAX_LESSONS) {
    throw new LessonLimitError(
      `tenant already holds ${MAX_LESSONS} active lessons; retire stale lessons before adding more`,
    );
  }
  const { rows } = await tx.query<LessonRow>(
    `insert into lessons (kind, component, cue, lesson, scope, status, embedding, embedding_model, cue_key)
     values ($1, $2, $3, $4, $5, $6, $7::halfvec, $8, $9)
     returning ${LESSON_COLUMNS}`,
    [
      data.kind,
      data.component,
      data.cue,
      data.lesson,
      data.scope,
      data.status,
      data.embeddingLiteral,
      data.embeddingModel,
      data.key,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("inserting a lesson returned no row");
  await insertRevisionRow(tx, row.id, 1, data);
  const evidence = await insertEvidenceRow(tx, row.id, data.evidence);
  await insertEvent(tx, {
    lessonId: row.id,
    type: "created",
    actor: data.actor,
    source: data.evidence,
    revision: 1,
    after: snapshot(row),
  });
  return { lesson: lessonFromRow(row), evidence, created: true };
}

async function corroborate(
  tx: TenantQueryable,
  current: LessonRow,
  evidence: EvidenceInput,
  actor: string,
): Promise<{ lesson: LessonRecord; evidence: LessonEvidenceRecord }> {
  const { rows } = await tx.query<LessonRow>(
    `update lessons set observations = observations + 1, updated_at = now()
      where id = $1
     returning ${LESSON_COLUMNS}`,
    [current.id],
  );
  const row = rows[0];
  if (!row) throw new LessonNotFoundError("lesson not found");
  const stored = await insertEvidenceRow(tx, row.id, evidence);
  await insertEvent(tx, {
    lessonId: row.id,
    type: "corroborated",
    actor,
    source: evidence,
    revision: row.revision,
    before: { observations: current.observations },
    after: { observations: row.observations },
  });
  return { lesson: lessonFromRow(row), evidence: stored };
}

/**
 * @public Another reflection arrived at a known lesson (the curator's `corroborate`, ADR 0028): one more observation and
 * an evidence row; its text and `uses` are unchanged. A retired lesson cannot be corroborated.
 */
export async function corroborateLesson(
  db: TenantDb,
  lessonId: string,
  input: { evidence: EvidenceInput; actor: string },
): Promise<{ lesson: LessonRecord; evidence: LessonEvidenceRecord }> {
  return db.transaction((tx) => corroborateLessonInTx(tx, lessonId, input));
}

/** @public `corroborateLesson` inside the caller's transaction (ADR 0028). */
export async function corroborateLessonInTx(
  tx: TenantTx,
  lessonId: string,
  input: { evidence: EvidenceInput; actor: string },
): Promise<{ lesson: LessonRecord; evidence: LessonEvidenceRecord }> {
  const evidence = validateEvidence(input.evidence);
  const actor = validateActor(input.actor);
  const current = await lockLesson(tx, lessonId);
  if (current.status === "retired") {
    throw new LessonStateError("a retired lesson cannot be corroborated");
  }
  return corroborate(tx, current, evidence, actor);
}

/**
 * @public A better statement of a known lesson (the curator's `refine`, ADR 0028). With `auto` approval the new revision
 * replaces the text at once (its cue's embedding is dropped when the cue changed); with `human` it waits as the pending
 * revision and the live text stays until a person accepts it. The reflection's evidence is attached either way, and one
 * more observation counted.
 */
export async function refineLesson(
  db: TenantDb,
  lessonId: string,
  text: LessonText,
  input: { approval: Approval; actor: string; evidence: EvidenceInput },
): Promise<{ lesson: LessonRecord; pending: boolean }> {
  return db.transaction((tx) => refineLessonInTx(tx, lessonId, text, input));
}

/** @public `refineLesson` inside the caller's transaction (ADR 0028). */
export async function refineLessonInTx(
  tx: TenantTx,
  lessonId: string,
  text: LessonText,
  input: { approval: Approval; actor: string; evidence: EvidenceInput },
): Promise<{ lesson: LessonRecord; pending: boolean }> {
  const next = validateText(text);
  const actor = validateActor(input.actor);
  const evidence = validateEvidence(input.evidence);
  if (!APPROVALS.includes(input.approval)) {
    throw new LessonValidationError(`unknown approval "${String(input.approval)}"`);
  }
  const current = await lockLesson(tx, lessonId);
  if (current.status === "retired")
    throw new LessonStateError("a retired lesson cannot be refined");
  await insertEvidenceRow(tx, current.id, evidence);
  if (input.approval === "human") {
    // One pending revision at a time: a newer refinement replaces the one waiting.
    const revision = current.revision + 1;
    await tx.query("delete from lesson_revisions where lesson_id = $1 and revision >= $2", [
      current.id,
      revision,
    ]);
    await insertRevisionRow(tx, current.id, revision, next);
    const { rows } = await tx.query<LessonRow>(
      `update lessons set pending_revision = $2, observations = observations + 1, updated_at = now()
        where id = $1
       returning ${LESSON_COLUMNS}`,
      [current.id, revision],
    );
    const row = rows[0];
    if (!row) throw new LessonNotFoundError("lesson not found");
    await insertEvent(tx, {
      lessonId: current.id,
      type: "revision_proposed",
      actor,
      source: evidence,
      revision,
      before: snapshot(current),
      after: { ...next, status: current.status },
    });
    return { lesson: lessonFromRow(row), pending: true };
  }
  const row = await applyRevision(tx, current, current.revision + 1, next);
  await tx.query("update lessons set observations = observations + 1 where id = $1", [current.id]);
  await insertEvent(tx, {
    lessonId: current.id,
    type: "refined",
    actor,
    source: evidence,
    revision: row.revision,
    before: snapshot(current),
    after: snapshot(row),
  });
  return {
    lesson: lessonFromRow({ ...row, observations: row.observations + 1 }),
    pending: false,
  };
}

/** Make `text` the lesson's text as revision `revision`, clearing a pending one and a stale embedding. */
async function applyRevision(
  tx: TenantQueryable,
  current: LessonRow,
  revision: number,
  text: LessonText,
): Promise<LessonRow> {
  const key = cueKey(text.cue);
  const keyChanged = key !== current.cue_key;
  await insertRevisionRow(tx, current.id, revision, text);
  try {
    const { rows } = await tx.query<LessonRow>(
      `update lessons
          set kind = $2, component = $3, cue = $4, lesson = $5, scope = $6, cue_key = $7, revision = $8,
              pending_revision = null,
              embedding = case when $9 then null else embedding end,
              embedding_model = case when $9 then null else embedding_model end,
              updated_at = now()
        where id = $1
       returning ${LESSON_COLUMNS}`,
      [
        current.id,
        text.kind,
        text.component,
        text.cue,
        text.lesson,
        text.scope,
        key,
        revision,
        keyChanged,
      ],
    );
    const row = rows[0];
    if (!row) throw new LessonNotFoundError("lesson not found");
    return row;
  } catch (error) {
    if (errorCode(error) === "23505") {
      throw new LessonValidationError(
        "another active lesson already occupies this cue's (scope, component) slot",
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * @public A person accepts the pending revision: it becomes the text, and retrieval sees it from the next turn. Only the
 * revision that was shown (`revision`) is accepted; any other is a state conflict.
 */
export async function acceptRevision(
  db: TenantDb,
  lessonId: string,
  revision: number,
  actor: string,
): Promise<LessonRecord> {
  const who = validateActor(actor);
  return db.transaction(async (tx) => {
    const current = await lockLesson(tx, lessonId);
    if (current.pending_revision === null || current.pending_revision !== revision) {
      throw new LessonStateError(
        current.pending_revision === null
          ? "no refinement of this lesson is waiting"
          : `the waiting refinement is revision ${current.pending_revision}, not ${revision}; read it again`,
      );
    }
    const { rows: texts } = await tx.query<LessonText>(
      `select kind, component, cue, lesson, scope from lesson_revisions where lesson_id = $1 and revision = $2`,
      [lessonId, revision],
    );
    const text = texts[0];
    if (!text) throw new Error(`lesson ${lessonId} has no revision ${revision} row`);
    const row = await applyRevision(tx, current, revision, text);
    await insertEvent(tx, {
      lessonId,
      type: "accepted",
      actor: who,
      revision,
      before: snapshot(current),
      after: snapshot(row),
    });
    return lessonFromRow(row);
  });
}

/** @public A person rejects the pending revision: the text stays as it was, and so does retrieval. */
export async function rejectRevision(
  db: TenantDb,
  lessonId: string,
  revision: number,
  actor: string,
): Promise<LessonRecord> {
  const who = validateActor(actor);
  return db.transaction(async (tx) => {
    const current = await lockLesson(tx, lessonId);
    if (current.pending_revision === null || current.pending_revision !== revision) {
      throw new LessonStateError(
        current.pending_revision === null
          ? "no refinement of this lesson is waiting"
          : `the waiting refinement is revision ${current.pending_revision}, not ${revision}; read it again`,
      );
    }
    const { rows: texts } = await tx.query<LessonText>(
      `select kind, component, cue, lesson, scope from lesson_revisions where lesson_id = $1 and revision = $2`,
      [lessonId, revision],
    );
    await tx.query("delete from lesson_revisions where lesson_id = $1 and revision = $2", [
      lessonId,
      revision,
    ]);
    const { rows } = await tx.query<LessonRow>(
      `update lessons set pending_revision = null, updated_at = now() where id = $1 returning ${LESSON_COLUMNS}`,
      [lessonId],
    );
    const row = rows[0];
    if (!row) throw new LessonNotFoundError("lesson not found");
    await insertEvent(tx, {
      lessonId,
      type: "rejected",
      actor: who,
      revision,
      before: texts[0] ? { ...texts[0] } : null,
      after: snapshot(row),
    });
    return lessonFromRow(row);
  });
}

/** @public Attach an additional supporting observation to an existing lesson (ADR 0026). */
export async function addEvidence(
  db: TenantQueryable,
  lessonId: string,
  evidence: EvidenceInput,
): Promise<LessonEvidenceRecord> {
  if (!isUuid(lessonId)) throw new LessonNotFoundError("lesson not found");
  const valid = validateEvidence(evidence);
  const exists = await db.query<{ id: string }>("select id from lessons where id = $1", [lessonId]);
  if (exists.rows.length === 0) throw new LessonNotFoundError("lesson not found");
  return insertEvidenceRow(db, lessonId, valid);
}

/** Why a conditional status change matched no row: not found, or the state it needed. */
async function stateConflict(
  db: TenantQueryable,
  lessonId: string,
  action: "accept" | "reject" | "retire",
  revision: number | undefined,
): Promise<never> {
  const { rows } = await db.query<{ status: LessonStatus; revision: number }>(
    "select status, revision from lessons where id = $1",
    [lessonId],
  );
  const row = rows[0];
  if (!row) throw new LessonNotFoundError("lesson not found");
  if (revision !== undefined && row.revision !== revision) {
    throw new LessonStateError(
      `the lesson changed since it was read (revision ${row.revision}, not ${revision}); read it again`,
    );
  }
  const needed = action === "retire" ? "live" : "proposed";
  const done = { accept: "accepted", reject: "rejected", retire: "retired" }[action];
  throw new LessonStateError(`only a ${needed} lesson can be ${done}; this one is ${row.status}`);
}

/**
 * Change a lesson's status in one conditional update and record the event, in one transaction: so two reviewers never
 * both act, and the timeline holds every change.
 */
async function changeStatus(
  db: TenantDb,
  lessonId: string,
  change: {
    action: "accept" | "reject" | "retire";
    from: LessonStatus;
    to: LessonStatus;
    reason?: string | null;
    revision?: number;
    event: LessonEventType;
    actor: string;
  },
): Promise<LessonRecord> {
  if (!isUuid(lessonId)) throw new LessonNotFoundError("lesson not found");
  const actor = validateActor(change.actor);
  return db.transaction(async (tx) => {
    const { rows } = await tx.query<LessonRow>(
      `update lessons
          set status = $3, retired_reason = coalesce($4, retired_reason), updated_at = now()
        where id = $1 and status = $2 and ($5::int is null or revision = $5)
       returning ${LESSON_COLUMNS}`,
      [lessonId, change.from, change.to, change.reason ?? null, change.revision ?? null],
    );
    const row = rows[0];
    if (!row) return stateConflict(tx, lessonId, change.action, change.revision);
    await insertEvent(tx, {
      lessonId,
      type: change.event,
      actor,
      revision: row.revision,
      before: { status: change.from },
      after: { status: change.to, ...(change.reason ? { reason: change.reason } : {}) },
    });
    return lessonFromRow(row);
  });
}

/**
 * @public Make a proposal `live` so retrieval can return it (ADR 0026): it must still be proposed and, when `revision` is
 * given, still the text that was checked (ADR 0028).
 */
export function acceptLesson(
  db: TenantDb,
  lessonId: string,
  input: { actor: string; revision?: number },
): Promise<LessonRecord> {
  return changeStatus(db, lessonId, {
    action: "accept",
    from: "proposed",
    to: "live",
    event: "accepted",
    actor: input.actor,
    ...(input.revision === undefined ? {} : { revision: input.revision }),
  });
}

/** @public Turn a proposal down: it is retired with the reason (ADR 0028). */
export function rejectLesson(
  db: TenantDb,
  lessonId: string,
  input: { actor: string; reason: string },
): Promise<LessonRecord> {
  return changeStatus(db, lessonId, {
    action: "reject",
    from: "proposed",
    to: "retired",
    reason: input.reason,
    event: "rejected",
    actor: input.actor,
  });
}

/**
 * @public Retire a live lesson: it leaves the active slot and retrieval, while the row, its evidence and its timeline
 * stay (ADR 0026). A proposal is rejected instead (ADR 0028).
 */
export function retireLesson(
  db: TenantDb,
  lessonId: string,
  input: { actor: string; reason?: string | null },
): Promise<LessonRecord> {
  return changeStatus(db, lessonId, {
    action: "retire",
    from: "live",
    to: "retired",
    reason: input.reason ?? null,
    event: "retired",
    actor: input.actor,
  });
}

/**
 * @public The active lesson (proposed or live) that occupies one `(scope, component, cue)` slot, if any (ADR 0026).
 */
export async function findLessonByCue(
  db: TenantQueryable,
  input: { scope: LessonScope; component: LessonComponent; cue: string },
): Promise<LessonRecord | undefined> {
  if (!isLessonScope(input.scope)) {
    throw new LessonValidationError(
      'scope must be "global", "prompt:<name>", or "user:<externalUserId>"',
    );
  }
  if (!LESSON_COMPONENTS.includes(input.component)) {
    throw new LessonValidationError(`unknown lesson component "${String(input.component)}"`);
  }
  const cue = input.cue.trim();
  if (cue.length === 0 || cue.length > MAX_CUE_TEXT) {
    throw new LessonValidationError(
      `cue must be between 1 and ${MAX_CUE_TEXT} characters, got ${cue.length}`,
    );
  }
  const { rows } = await db.query<LessonRow>(
    `select ${LESSON_COLUMNS} from lessons
      where scope = $1 and component = $2 and cue_key = $3 and status <> 'retired'`,
    [input.scope, input.component, cueKey(cue)],
  );
  const row = rows[0];
  return row ? lessonFromRow(row) : undefined;
}

/** @public Read the reflection recorded for a turn, if one has been written (Plan 0008 E2). */
export async function getReflection(
  db: TenantQueryable,
  conversationId: string,
  seq: number,
): Promise<ReflectionRecord | undefined> {
  if (!isUuid(conversationId)) return undefined;
  const { rows } = await db.query<ReflectionRow>(
    `select ${REFLECTION_COLUMNS} from reflections where conversation_id = $1 and seq = $2`,
    [conversationId, seq],
  );
  const row = rows[0];
  return row ? reflectionFromRow(row) : undefined;
}

/** @public Read one lesson and its evidence references; returns undefined if not found or not a UUID. */
export async function getLesson(
  db: TenantQueryable,
  lessonId: string,
): Promise<LessonWithEvidence | undefined> {
  if (!isUuid(lessonId)) return undefined;
  const { rows } = await db.query<LessonRow>(
    `select ${LESSON_COLUMNS} from lessons where id = $1`,
    [lessonId],
  );
  const row = rows[0];
  if (!row) return undefined;
  const evidence = await listEvidence(db, lessonId);
  return { ...lessonFromRow(row), evidence };
}

/** @public A lesson's timeline: every change, oldest first (ADR 0028). */
export async function listLessonEvents(
  db: TenantQueryable,
  lessonId: string,
): Promise<LessonEventRecord[]> {
  if (!isUuid(lessonId)) return [];
  const { rows } = await db.query<EventRow>(
    `select ${EVENT_COLUMNS} from lesson_events where lesson_id = $1 order by id`,
    [lessonId],
  );
  return rows.map(eventFromRow);
}

/** @public List evidence observations for one lesson, oldest first. */
export async function listEvidence(
  db: TenantQueryable,
  lessonId: string,
): Promise<LessonEvidenceRecord[]> {
  if (!isUuid(lessonId)) return [];
  const { rows } = await db.query<EvidenceRow>(
    `select ${EVIDENCE_COLUMNS} from lesson_evidence
      where lesson_id = $1
      order by created_at asc, id asc`,
    [lessonId],
  );
  return rows.map(evidenceFromRow);
}

/** @public List lessons matching optional status, kind, component, and scope filters, newest first. */
export async function listLessons(
  db: TenantQueryable,
  filter: ListLessonsFilter = {},
): Promise<LessonRecord[]> {
  if (filter.scope !== undefined && !isLessonScope(filter.scope)) {
    throw new LessonValidationError(
      'scope must be "global", "prompt:<name>", or "user:<externalUserId>"',
    );
  }
  const limit = filter.limit ?? MAX_LESSONS;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`listLessons limit must be a positive integer, not ${limit}`);
  }
  const { rows } = await db.query<LessonRow>(
    `select ${LESSON_COLUMNS} from lessons
      where ($1::text is null or status = $1)
        and ($2::text is null or kind = $2)
        and ($3::text is null or component = $3)
        and ($4::text is null or scope = $4)
      order by created_at desc, id desc
      limit $5`,
    [
      filter.status ?? null,
      filter.kind ?? null,
      filter.component ?? null,
      filter.scope ?? null,
      limit,
    ],
  );
  return rows.map(lessonFromRow);
}

/**
 * A page cursor: the last row's `created_at` to the microsecond and its id. Creation order never moves, so a review or a
 * counter while a person pages never makes a lesson jump past the cursor (ADR 0028).
 */
const CURSOR =
  /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * @public One page of lessons for the console, newest first, with an optional word filter over the cue and the lesson.
 * A page's `nextCursor` goes back in as `cursor`; invalid input is a validation error (Plan 0008 E3).
 */
export async function listLessonsPage(
  db: TenantQueryable,
  filter: ListLessonsPageFilter = {},
): Promise<LessonsPage> {
  const { q, cursor, ...rest } = filter;
  if (rest.scope !== undefined && !isLessonScope(rest.scope)) {
    throw new LessonValidationError(
      'scope must be "global", "prompt:<name>", or "user:<externalUserId>"',
    );
  }
  const limit = rest.limit ?? MAX_LESSONS;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`listLessonsPage limit must be a positive integer, not ${limit}`);
  }
  let after: RegExpExecArray | null = null;
  if (cursor !== undefined) {
    after = CURSOR.exec(cursor);
    if (!after) throw new LessonValidationError("cursor is not one this API returned");
  }
  const search = q?.trim() ? q.trim() : null;
  const { rows } = await db.query<LessonRow & { cursor_at: string }>(
    `select ${LESSON_COLUMNS},
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
       from lessons
      where ($1::text is null or status = $1)
        and ($2::text is null or kind = $2)
        and ($3::text is null or component = $3)
        and ($4::text is null or scope = $4)
        and ($5::text is null
             or cue_tsv @@ websearch_to_tsquery('english', $5)
             or to_tsvector('english', lesson) @@ websearch_to_tsquery('english', $5))
        and ($6::timestamptz is null or (created_at, id) < ($6::timestamptz, $7::uuid))
      order by created_at desc, id desc
      limit $8`,
    [
      rest.status ?? null,
      rest.kind ?? null,
      rest.component ?? null,
      rest.scope ?? null,
      search,
      after?.[1] ?? null,
      after?.[2] ?? null,
      limit + 1,
    ],
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    lessons: page.map(lessonFromRow),
    nextCursor: rows.length > limit && last ? `${last.cursor_at}_${last.id}` : null,
  };
}

/** @public Count proposals waiting, live lessons, and retired ones for the console's badges (Plan 0008 E3). */
export async function countLessons(db: TenantQueryable): Promise<LessonCounts> {
  const { rows } = await db.query<LessonCounts>(
    `select count(*) filter (where status = 'proposed')::int as pending,
            count(*) filter (where status = 'live')::int as live,
            count(*) filter (where status = 'retired')::int as retired
       from lessons`,
  );
  return rows[0] ?? { pending: 0, live: 0, retired: 0 };
}

/**
 * @public A person corrects a lesson's cue, operation, kind, component or scope (an `edited` event). A retired lesson is
 * read-only. A changed text is the next revision; a changed cue drops its embedding, which the caller embeds again
 * (`embed-lesson`, ADR 0028).
 */
export async function updateLesson(
  db: TenantDb,
  lessonId: string,
  patch: UpdateLessonInput,
  actor: string,
): Promise<LessonRecord> {
  if (!isUuid(lessonId)) throw new LessonNotFoundError("lesson not found");
  if (Object.keys(patch).length === 0) {
    throw new LessonValidationError("name at least one field to change");
  }
  const who = validateActor(actor);
  return db.transaction(async (tx) => {
    const current = await lockLesson(tx, lessonId);
    if (current.status === "retired") {
      throw new LessonStateError("a retired lesson cannot be edited");
    }
    const next = validateText({
      kind: patch.kind ?? current.kind,
      component: patch.component ?? current.component,
      cue: patch.cue ?? current.cue,
      lesson: patch.lesson ?? current.lesson,
      scope: patch.scope ?? current.scope,
    });
    const changed =
      next.kind !== current.kind ||
      next.component !== current.component ||
      next.cue !== current.cue ||
      next.lesson !== current.lesson ||
      next.scope !== current.scope;
    if (!changed) return lessonFromRow(current);
    const row = await applyRevision(tx, current, current.revision + 1, next);
    await insertEvent(tx, {
      lessonId,
      type: "edited",
      actor: who,
      revision: row.revision,
      before: snapshot(current),
      after: snapshot(row),
    });
    return lessonFromRow(row);
  });
}

/**
 * @public Store the embedding of a lesson's cue, only while its cue is still the one embedded (`cueKey`): an edit in
 * between wins, and its own embed task writes the newer vector. True when it was stored, with an `embedded` event.
 */
export async function setLessonEmbedding(
  db: TenantDb,
  lessonId: string,
  key: string,
  embedding: { model: string; vector: readonly number[] },
): Promise<boolean> {
  if (!isUuid(lessonId)) return false;
  const model = embedding.model.trim();
  if (model.length === 0) {
    throw new LessonValidationError("embedding model must be non-empty when embedding is set");
  }
  const literal = vectorLiteral(embedding.vector);
  return db.transaction(async (tx) => {
    const { rows } = await tx.query<{ revision: number }>(
      `update lessons set embedding = $3::halfvec, embedding_model = $4
        where id = $1 and cue_key = $2
       returning revision`,
      [lessonId, key, literal, model],
    );
    const row = rows[0];
    if (!row) return false;
    await insertEvent(tx, {
      lessonId,
      type: "embedded",
      actor: "system",
      revision: row.revision,
      after: { model, dimensions: embedding.vector.length },
    });
    return true;
  });
}

/** @public One lesson as a turn saw it: its id, the revision, and that revision's text (ADR 0028). */
export type LessonAtRevision = {
  id: string;
  revision: number;
  kind: LessonKind;
  component: LessonComponent;
  cue: string;
  lesson: string;
  scope: LessonScope;
};

/**
 * @public The text of each `(id, revision)`, in the order given, whatever the lesson's status or text is now: a retried
 * turn rebuilds the block it already decided on from this. A pair with no revision row is left out (ADR 0028).
 */
export async function readLessonRevisions(
  db: TenantQueryable,
  refs: readonly { id: string; revision: number }[],
): Promise<LessonAtRevision[]> {
  const valid = refs.filter((ref) => isUuid(ref.id) && Number.isInteger(ref.revision));
  if (valid.length === 0) return [];
  const { rows } = await db.query<{
    lesson_id: string;
    revision: number;
    kind: LessonKind;
    component: LessonComponent;
    cue: string;
    lesson: string;
    scope: LessonScope;
  }>(
    `select r.lesson_id, r.revision, r.kind, r.component, r.cue, r.lesson, r.scope
       from unnest($1::uuid[], $2::int[]) as wanted (lesson_id, revision)
       join lesson_revisions r using (lesson_id, revision)`,
    [valid.map((ref) => ref.id), valid.map((ref) => ref.revision)],
  );
  const byKey = new Map(rows.map((row) => [`${row.lesson_id}:${row.revision}`, row]));
  return valid.flatMap((ref) => {
    const row = byKey.get(`${ref.id}:${ref.revision}`);
    return row
      ? [
          {
            id: row.lesson_id,
            revision: row.revision,
            kind: row.kind,
            component: row.component,
            cue: row.cue,
            lesson: row.lesson,
            scope: row.scope,
          },
        ]
      : [];
  });
}

/**
 * @public Count one turn's use of each lesson: `uses + 1`, `last_used_at` now. Only a lesson actually injected into a
 * turn is passed here (never a preview or a shadow block), so the count measures application (Plan 0008 E4).
 */
export async function recordLessonUses(
  db: TenantQueryable,
  lessonIds: readonly string[],
): Promise<number> {
  const ids = [...new Set(lessonIds.filter((id) => isUuid(id)))];
  if (ids.length === 0) return 0;
  const { rowCount } = await db.query(
    `update lessons
        set uses = uses + 1, last_used_at = now()
      where id = any($1::uuid[])`,
    [ids],
  );
  return rowCount ?? 0;
}

/**
 * @public Record one finished turn's injection: the lessons by id and revision and the exact block, in shadow or inject
 * mode. One row per `(conversation_id, seq)`, so a retried turn overwrites what it already wrote (ADR 0028).
 */
export async function recordTurnExperience(
  db: TenantQueryable,
  input: TurnExperienceInput,
): Promise<void> {
  if (!isUuid(input.conversationId)) {
    throw new LessonValidationError("experience turn conversationId must be a valid UUID");
  }
  if (!Number.isInteger(input.seq) || input.seq <= 0) {
    throw new LessonValidationError(
      `experience turn seq must be a positive integer, not ${input.seq}`,
    );
  }
  if (!EXPERIENCE_MODES.includes(input.mode)) {
    throw new LessonValidationError(`unknown experience mode "${String(input.mode)}"`);
  }
  await db.query(
    `insert into experience_turns (conversation_id, seq, mode, lesson_count, characters, lessons, block)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7)
     on conflict (conversation_id, seq) do update
       set mode = excluded.mode,
           lesson_count = excluded.lesson_count,
           characters = excluded.characters,
           lessons = excluded.lessons,
           block = excluded.block,
           created_at = now()`,
    [
      input.conversationId,
      input.seq,
      input.mode,
      input.lessons.length,
      input.block.length,
      JSON.stringify(input.lessons.map(({ id, revision }) => ({ id, revision }))),
      input.block === "" ? null : input.block,
    ],
  );
}

/** @public What a turn saw (ADR 0028): its lessons by id and revision and the exact block, if injection was on. */
export async function readTurnExperience(
  db: TenantQueryable,
  conversationId: string,
  seq: number,
): Promise<
  | {
      mode: ExperienceMode;
      lessons: { id: string; revision: number }[];
      block: string | null;
    }
  | undefined
> {
  if (!isUuid(conversationId)) return undefined;
  const { rows } = await db.query<{
    mode: ExperienceMode;
    lessons: { id: string; revision: number }[];
    block: string | null;
  }>("select mode, lessons, block from experience_turns where conversation_id = $1 and seq = $2", [
    conversationId,
    seq,
  ]);
  return rows[0];
}

/**
 * @public The library's measured effect for `/dashboard/memory/effect` (Plan 0008 E5, ADR 0028): how reflections ended,
 * the characters injection cost each turn, live lessons with no application in `STALE_LESSON_DAYS`, and refinements
 * waiting for a person.
 */
export async function readExperienceEffect(db: TenantQueryable): Promise<ExperienceEffect> {
  const admissionRows = await db.query<{
    total: number;
    recorded: number;
    declined: number;
    nothing_proposed: number;
    failed: number;
  }>(
    `select count(*)::int as total,
            count(*) filter (where outcome = 'recorded')::int as recorded,
            count(*) filter (where outcome = 'declined')::int as declined,
            count(*) filter (where outcome = 'nothing_proposed')::int as nothing_proposed,
            count(*) filter (where outcome in ('failed', 'error'))::int as failed
       from reflections`,
  );
  const admission = admissionRows.rows[0] ?? {
    total: 0,
    recorded: 0,
    declined: 0,
    nothing_proposed: 0,
    failed: 0,
  };

  const injectionRows = await db.query<{
    turns: number;
    injected_turns: number;
    characters: number;
  }>(
    `select count(*)::int as turns,
            count(*) filter (where characters > 0)::int as injected_turns,
            coalesce(sum(characters), 0)::int as characters
       from experience_turns
      where mode = 'inject'
        and created_at >= now() - make_interval(days => $1)`,
    [INJECTION_WINDOW_DAYS],
  );
  const injection = injectionRows.rows[0] ?? { turns: 0, injected_turns: 0, characters: 0 };

  const staleRows = await db.query<LessonRow>(
    `select ${LESSON_COLUMNS} from lessons
      where status = 'live'
        and coalesce(last_used_at, created_at) < now() - make_interval(days => $1)
      order by coalesce(last_used_at, created_at) asc, id asc`,
    [STALE_LESSON_DAYS],
  );
  const pendingRows = await db.query<LessonRow>(
    `select ${LESSON_COLUMNS} from lessons
      where pending_revision is not null and status <> 'retired'
      order by updated_at desc, id desc
      limit 100`,
  );
  const decisionRows = await db.query<{ class: ReflectionClass; decided: number; sampled: number }>(
    `select class, count(*)::int as decided, count(*) filter (where sampled)::int as sampled
       from reflection_decisions
      where created_at >= now() - make_interval(days => $1)
      group by class
      order by class`,
    [INJECTION_WINDOW_DAYS],
  );

  return {
    admission: {
      total: admission.total,
      recorded: admission.recorded,
      declined: admission.declined,
      nothingProposed: admission.nothing_proposed,
      failed: admission.failed,
      rate: admission.total === 0 ? null : admission.recorded / admission.total,
    },
    injection: {
      turns: injection.turns,
      injectedTurns: injection.injected_turns,
      characters: injection.characters,
      averagePerTurn:
        injection.turns === 0 ? null : Math.round(injection.characters / injection.turns),
      budget: EXPERIENCE_BUDGET_CHARS,
      days: INJECTION_WINDOW_DAYS,
    },
    stale: staleRows.rows.map(lessonFromRow),
    pendingRevisions: pendingRows.rows.map(lessonFromRow),
    staleDays: STALE_LESSON_DAYS,
    decisions: decisionRows.rows,
  };
}

/**
 * @public The nearest other live lesson to this one's stored cue embedding, used by the accept-time `already_known`
 * check. Undefined when the lesson has no embedding or no live neighbour (Plan 0008 E3).
 */
export async function findNearestLiveLessonTo(
  db: TenantQueryable,
  lessonId: string,
): Promise<{ id: string; cue: string; similarity: number } | undefined> {
  if (!isUuid(lessonId)) return undefined;
  const { rows } = await db.query<{ id: string; cue: string; similarity: number }>(
    `with source as (
       select scope, component, embedding, embedding_model from lessons where id = $1
     )
     select l.id,
            l.cue,
            (1.0 - (l.embedding <=> s.embedding))::float8 as similarity
       from lessons l, source s
      where l.id <> $1
        and l.status = 'live'
        and l.scope = s.scope
        and l.component = s.component
        and s.embedding is not null
        and l.embedding_model = s.embedding_model
        and l.embedding is not null
        and vector_dims(l.embedding) = vector_dims(s.embedding)
      order by l.embedding <=> s.embedding asc, l.id asc
      limit 1`,
    [lessonId],
  );
  return rows[0];
}

/**
 * @public Record one reflection attempt for `(conversationId, seq)`. Idempotent on `(conversation_id, seq)`: a duplicate
 * write returns `{ recorded: false, reflection }` with the original row (Plan 0008 E2, ADR 0028).
 */
export async function recordReflection(
  db: TenantQueryable,
  input: {
    conversationId: string;
    seq: number;
    outcome: ReflectionOutcome;
    lessonId?: string | null;
    reflectionConversationId?: string | null;
    error?: string | null;
  },
): Promise<{ recorded: boolean; reflection: ReflectionRecord }> {
  if (!isUuid(input.conversationId)) {
    throw new LessonValidationError("reflection conversationId must be a valid UUID");
  }
  if (!Number.isInteger(input.seq) || input.seq <= 0) {
    throw new LessonValidationError(`reflection seq must be a positive integer, not ${input.seq}`);
  }
  if (!REFLECTION_OUTCOMES.includes(input.outcome)) {
    throw new LessonValidationError(`unknown reflection outcome "${String(input.outcome)}"`);
  }
  const lessonId = input.lessonId ?? null;
  if (input.outcome !== "recorded" && lessonId !== null) {
    throw new LessonValidationError("only a recorded reflection references a lesson");
  }
  if (input.outcome === "recorded" && (lessonId === null || !isUuid(lessonId))) {
    throw new LessonValidationError("a recorded reflection requires a valid lessonId UUID");
  }
  const inserted = await db.query<ReflectionRow>(
    `insert into reflections (conversation_id, seq, outcome, lesson_id, reflection_conversation_id, error)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (conversation_id, seq) do nothing
     returning ${REFLECTION_COLUMNS}`,
    [
      input.conversationId,
      input.seq,
      input.outcome,
      lessonId,
      input.reflectionConversationId ?? null,
      input.error ?? null,
    ],
  );
  if (inserted.rows[0]) {
    return { recorded: true, reflection: reflectionFromRow(inserted.rows[0]) };
  }
  const existing = await db.query<ReflectionRow>(
    `select ${REFLECTION_COLUMNS} from reflections where conversation_id = $1 and seq = $2`,
    [input.conversationId, input.seq],
  );
  const row = existing.rows[0];
  if (!row) throw new Error("reflection conflict without an existing row");
  return { recorded: false, reflection: reflectionFromRow(row) };
}

function onlySettings(rows: SettingsRow[]): ExperienceSettingsRecord {
  const row = rows[0];
  if (!row) {
    throw new Error(
      "experience_settings has no row: the experience migration inserts it. Fix: migrate the tenant database",
    );
  }
  return settingsFromRow(row);
}

/** @public Read the tenant's single `experience_settings` row (ADR 0026, 0028). */
export async function readExperienceSettings(
  db: TenantQueryable,
): Promise<ExperienceSettingsRecord> {
  const { rows } = await db.query<SettingsRow>(
    `select ${SETTINGS_COLUMNS} from experience_settings`,
  );
  return onlySettings(rows);
}

const rate = (name: string, value: number | undefined): void => {
  if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 1)) {
    throw new LessonValidationError(`${name} must be between 0 and 1, not ${String(value)}`);
  }
};

/** @public Update the tenant's single `experience_settings` row: only the fields given change (ADR 0028). */
export async function updateExperienceSettings(
  db: TenantQueryable,
  patch: UpdateExperienceSettingsInput,
): Promise<ExperienceSettingsRecord> {
  if (patch.mode !== undefined && !EXPERIENCE_MODES.includes(patch.mode)) {
    throw new LessonValidationError(`unknown experience mode "${String(patch.mode)}"`);
  }
  if (patch.approval !== undefined && !APPROVALS.includes(patch.approval)) {
    throw new LessonValidationError(`unknown approval "${String(patch.approval)}"`);
  }
  for (const level of [patch.reflectorReasoning, patch.curatorReasoning]) {
    if (level != null && !REASONING_LEVELS.includes(level)) {
      throw new LessonValidationError(`unknown reasoning level "${String(level)}"`);
    }
  }
  if (
    patch.minSimilarity !== undefined &&
    (!Number.isFinite(patch.minSimilarity) || patch.minSimilarity < -1 || patch.minSimilarity > 1)
  ) {
    throw new LessonValidationError(
      `minSimilarity must be between -1 and 1, not ${String(patch.minSimilarity)}`,
    );
  }
  rate("failedCheckRate", patch.failedCheckRate);
  rate("signalRate", patch.signalRate);
  rate("passedRate", patch.passedRate);
  const columns: [string, unknown][] = [
    ["reflection_enabled", patch.reflectionEnabled],
    ["injection_enabled", patch.injectionEnabled],
    ["mode", patch.mode],
    ["approval", patch.approval],
    ["reflector_model", patch.reflectorModel],
    ["reflector_reasoning", patch.reflectorReasoning],
    ["curator_model", patch.curatorModel],
    ["curator_reasoning", patch.curatorReasoning],
    ["embedding_model", patch.embeddingModel],
    ["min_similarity", patch.minSimilarity],
    ["failed_check_rate", patch.failedCheckRate],
    ["signal_rate", patch.signalRate],
    ["passed_rate", patch.passedRate],
  ];
  const given = columns.filter(([, value]) => value !== undefined);
  if (given.length === 0) return readExperienceSettings(db);
  // The column names are this function's own, never the caller's.
  const assignments = given.map(([column], index) => `${column} = $${index + 1}`).join(", ");
  const { rows } = await db.query<SettingsRow>(
    `update experience_settings set ${assignments}, updated_at = now() returning ${SETTINGS_COLUMNS}`,
    given.map(([, value]) => value),
  );
  return onlySettings(rows);
}

/** @public The class of a finished turn, for sampling (ADR 0028). */
export type ReflectionClass = "failed_check" | "signal" | "passed";

/** @public Why a finished turn was or was not reflected on (ADR 0028). */
export type ReflectionDecisionRecord = {
  conversationId: string;
  seq: number;
  class: ReflectionClass;
  rate: number;
  draw: number;
  sampled: boolean;
  promptName: string | null;
  createdAt: Date;
};

type DecisionRow = {
  conversation_id: string;
  seq: number;
  class: ReflectionClass;
  rate: number;
  draw: number;
  sampled: boolean;
  prompt_name: string | null;
  created_at: Date;
};

const decisionFromRow = (row: DecisionRow): ReflectionDecisionRecord => ({
  conversationId: row.conversation_id,
  seq: row.seq,
  class: row.class,
  rate: row.rate,
  draw: row.draw,
  sampled: row.sampled,
  promptName: row.prompt_name,
  createdAt: row.created_at,
});

/**
 * @public Record why a finished turn was or was not reflected on, once: a retried turn's repeat keeps the first decision
 * (whose draw is the same anyway). True when this call recorded it.
 */
export async function recordReflectionDecision(
  db: TenantQueryable,
  input: Omit<ReflectionDecisionRecord, "createdAt">,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `insert into reflection_decisions (conversation_id, seq, class, rate, draw, sampled, prompt_name)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (conversation_id, seq) do nothing`,
    [
      input.conversationId,
      input.seq,
      input.class,
      input.rate,
      input.draw,
      input.sampled,
      input.promptName,
    ],
  );
  return rowCount > 0;
}

/** @public The decision recorded for a turn, if it finished (ADR 0028). */
export async function getReflectionDecision(
  db: TenantQueryable,
  conversationId: string,
  seq: number,
): Promise<ReflectionDecisionRecord | undefined> {
  if (!isUuid(conversationId)) return undefined;
  const { rows } = await db.query<DecisionRow>(
    `select conversation_id, seq, class, rate, draw, sampled, prompt_name, created_at
       from reflection_decisions where conversation_id = $1 and seq = $2`,
    [conversationId, seq],
  );
  return rows[0] ? decisionFromRow(rows[0]) : undefined;
}

/** @public A chat prompt's own sampling rates (ADR 0028). */
export type ReflectionOverride = {
  promptName: string;
  failedCheckRate: number;
  signalRate: number;
  passedRate: number;
};

/** @public The prompt's own rates, if it has any; else the tenant's apply. */
export async function readReflectionOverride(
  db: TenantQueryable,
  promptName: string,
): Promise<ReflectionOverride | undefined> {
  const { rows } = await db.query<{
    prompt_name: string;
    failed_check_rate: number;
    signal_rate: number;
    passed_rate: number;
  }>(
    "select prompt_name, failed_check_rate, signal_rate, passed_rate from reflection_overrides where prompt_name = $1",
    [promptName],
  );
  const row = rows[0];
  return row
    ? {
        promptName: row.prompt_name,
        failedCheckRate: row.failed_check_rate,
        signalRate: row.signal_rate,
        passedRate: row.passed_rate,
      }
    : undefined;
}

/** @public Every prompt's own rates, by name. */
export async function listReflectionOverrides(db: TenantQueryable): Promise<ReflectionOverride[]> {
  const { rows } = await db.query<{
    prompt_name: string;
    failed_check_rate: number;
    signal_rate: number;
    passed_rate: number;
  }>(
    "select prompt_name, failed_check_rate, signal_rate, passed_rate from reflection_overrides order by prompt_name",
  );
  return rows.map((row) => ({
    promptName: row.prompt_name,
    failedCheckRate: row.failed_check_rate,
    signalRate: row.signal_rate,
    passedRate: row.passed_rate,
  }));
}

/** @public Set a prompt's own rates (a person developing it wants every turn), or remove them (`null`). */
export async function setReflectionOverride(
  db: TenantQueryable,
  promptName: string,
  rates: Omit<ReflectionOverride, "promptName"> | null,
): Promise<void> {
  if (rates === null) {
    await db.query("delete from reflection_overrides where prompt_name = $1", [promptName]);
    return;
  }
  rate("failedCheckRate", rates.failedCheckRate);
  rate("signalRate", rates.signalRate);
  rate("passedRate", rates.passedRate);
  await db.query(
    `insert into reflection_overrides (prompt_name, failed_check_rate, signal_rate, passed_rate)
     values ($1, $2, $3, $4)
     on conflict (prompt_name) do update
       set failed_check_rate = excluded.failed_check_rate, signal_rate = excluded.signal_rate,
           passed_rate = excluded.passed_rate, updated_at = now()`,
    [promptName, rates.failedCheckRate, rates.signalRate, rates.passedRate],
  );
}

/** @public A tool the reflector says would have helped (ADR 0028): a suggestion for a person, never built by Kerby. */
export type ToolProposalRecord = {
  id: string;
  reflectionConversationId: string;
  name: string;
  purpose: string;
  inputs: Record<string, unknown>;
  evidence: string;
  createdAt: Date;
};

/** @public Record a tool proposal once per tool call (a retried step writes nothing more). */
export async function recordToolProposal(
  db: TenantQueryable,
  input: Omit<ToolProposalRecord, "id" | "createdAt"> & { callId: string },
): Promise<ToolProposalRecord> {
  const { rows } = await db.query<{ id: string; created_at: Date }>(
    `insert into tool_proposals (reflection_conversation_id, call_id, name, purpose, inputs, evidence)
     values ($1, $2, $3, $4, $5::jsonb, $6)
     on conflict (reflection_conversation_id, call_id) do update set name = tool_proposals.name
     returning id, created_at`,
    [
      input.reflectionConversationId,
      input.callId,
      input.name,
      input.purpose,
      JSON.stringify(input.inputs),
      input.evidence,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("recording a tool proposal returned no row");
  return {
    id: row.id,
    reflectionConversationId: input.reflectionConversationId,
    name: input.name,
    purpose: input.purpose,
    inputs: input.inputs,
    evidence: input.evidence,
    createdAt: row.created_at,
  };
}

/** @public Tool proposals, newest first. */
export async function listToolProposals(
  db: TenantQueryable,
  limit = 100,
): Promise<ToolProposalRecord[]> {
  const { rows } = await db.query<{
    id: string;
    reflection_conversation_id: string;
    name: string;
    purpose: string;
    inputs: Record<string, unknown>;
    evidence: string;
    created_at: Date;
  }>(
    `select id, reflection_conversation_id, name, purpose, inputs, evidence, created_at
       from tool_proposals order by created_at desc, id desc limit $1`,
    [limit],
  );
  return rows.map((row) => ({
    id: row.id,
    reflectionConversationId: row.reflection_conversation_id,
    name: row.name,
    purpose: row.purpose,
    inputs: row.inputs,
    evidence: row.evidence,
    createdAt: row.created_at,
  }));
}

/** @public The curator's decisions (ADR 0028). */
export const CURATOR_DECISIONS = ["ask", "accept", "decline"] as const;
/** @public How an accepted lesson lands (ADR 0028). */
export const CURATOR_ACTIONS = ["new", "corroborate", "refine"] as const;

/**
 * @public One round of a reflection's talk with the curator (ADR 0028): the reflector's proposal, the facts the curator
 * was given (lint, nearest lessons, firing), and what it decided, with the rationale the reflector never sees.
 */
export type CurationRoundRecord = {
  id: string;
  reflectionConversationId: string;
  round: number;
  callId: string;
  proposal: Record<string, unknown>;
  lint: unknown[];
  nearest: unknown[];
  firing: Record<string, unknown> | null;
  decision: (typeof CURATOR_DECISIONS)[number];
  direction: "why" | "narrow" | null;
  question: string | null;
  action: (typeof CURATOR_ACTIONS)[number] | null;
  lessonId: string | null;
  /** The lesson as the curator accepted it (it may tighten the wording). */
  accepted: Record<string, unknown> | null;
  rationale: string | null;
  createdAt: Date;
};

type CurationRoundRow = {
  id: string;
  reflection_conversation_id: string;
  round: number;
  call_id: string;
  proposal: Record<string, unknown>;
  lint: unknown[];
  nearest: unknown[];
  firing: Record<string, unknown> | null;
  decision: CurationRoundRecord["decision"];
  direction: CurationRoundRecord["direction"];
  question: string | null;
  action: CurationRoundRecord["action"];
  lesson_id: string | null;
  accepted: Record<string, unknown> | null;
  rationale: string | null;
  created_at: Date;
};

const ROUND_COLUMNS =
  "id, reflection_conversation_id, round, call_id, proposal, lint, nearest, firing, decision, direction, question, action, lesson_id, accepted, rationale, created_at";

function roundFromRow(row: CurationRoundRow): CurationRoundRecord {
  return {
    id: row.id,
    reflectionConversationId: row.reflection_conversation_id,
    round: row.round,
    callId: row.call_id,
    proposal: row.proposal,
    lint: row.lint,
    nearest: row.nearest,
    firing: row.firing,
    decision: row.decision,
    direction: row.direction,
    question: row.question,
    action: row.action,
    lessonId: row.lesson_id,
    accepted: row.accepted,
    rationale: row.rationale,
    createdAt: row.created_at,
  };
}

/** @public Record one curation round; on an accept, in the transaction that writes the lesson (ADR 0028). */
export async function recordCurationRound(
  db: TenantQueryable,
  input: Omit<CurationRoundRecord, "id" | "createdAt">,
): Promise<CurationRoundRecord> {
  if (!CURATOR_DECISIONS.includes(input.decision)) {
    throw new LessonValidationError(`unknown curator decision "${String(input.decision)}"`);
  }
  const { rows } = await db.query<CurationRoundRow>(
    `insert into curation_rounds
       (reflection_conversation_id, round, call_id, proposal, lint, nearest, firing, decision, direction, question,
        action, lesson_id, accepted, rationale)
     values ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12, $13::jsonb, $14)
     returning ${ROUND_COLUMNS}`,
    [
      input.reflectionConversationId,
      input.round,
      input.callId,
      JSON.stringify(input.proposal),
      JSON.stringify(input.lint),
      JSON.stringify(input.nearest),
      input.firing === null ? null : JSON.stringify(input.firing),
      input.decision,
      input.direction,
      input.question,
      input.action,
      input.lessonId,
      input.accepted === null ? null : JSON.stringify(input.accepted),
      input.rationale,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("recording a curation round returned no row");
  return roundFromRow(row);
}

/** @public A reflection's curation rounds, first to last. */
export async function listCurationRounds(
  db: TenantQueryable,
  reflectionConversationId: string,
): Promise<CurationRoundRecord[]> {
  if (!isUuid(reflectionConversationId)) return [];
  const { rows } = await db.query<CurationRoundRow>(
    `select ${ROUND_COLUMNS} from curation_rounds where reflection_conversation_id = $1 order by round`,
    [reflectionConversationId],
  );
  return rows.map(roundFromRow);
}

/**
 * @public Record what an eval run measured of a lesson (ADR 0028), once per run: for a re-run of the case it was learned
 * from, that case's outcome before and after; for a suite run with it live, the run's totals. A lesson that is gone
 * records nothing. The actor is the run.
 */
export async function recordLessonMeasured(
  db: TenantDb,
  lessonId: string,
  measured: {
    runId: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown>;
  },
): Promise<boolean> {
  if (!isUuid(lessonId) || !isUuid(measured.runId)) return false;
  return db.transaction(async (tx) => {
    const { rows } = await tx.query<{ revision: number }>(
      "select revision from lessons where id = $1 for update",
      [lessonId],
    );
    const lesson = rows[0];
    if (!lesson) return false;
    const { rows: seen } = await tx.query(
      "select 1 from lesson_events where lesson_id = $1 and type = 'measured' and after ->> 'runId' = $2",
      [lessonId, measured.runId],
    );
    if (seen.length > 0) return false;
    await insertEvent(tx, {
      lessonId,
      type: "measured",
      actor: `eval_run:${measured.runId}`,
      revision: lesson.revision,
      before: measured.before,
      after: { ...measured.after, runId: measured.runId },
    });
    return true;
  });
}

/** @public Forget a prompt's own reflection rates: the tenant's apply again. True when it had some. */
export async function deleteReflectionOverride(
  db: TenantQueryable,
  promptName: string,
): Promise<boolean> {
  const { rowCount } = await db.query("delete from reflection_overrides where prompt_name = $1", [
    promptName,
  ]);
  return (rowCount ?? 0) > 0;
}

/** @public One turn of a conversation as the reflection loop saw it (ADR 0028): what it was shown, decided, learned. */
export type TurnExperienceView = {
  seq: number;
  injection: {
    mode: ExperienceMode;
    /** The lessons the block held, at the revision it held, with that revision's cue. */
    lessons: { id: string; revision: number; cue: string }[];
  } | null;
  decision: {
    class: ReflectionClass;
    rate: number;
    draw: number;
    sampled: boolean;
    createdAt: Date;
  } | null;
  reflection: Omit<ReflectionRecord, "conversationId" | "seq"> | null;
};

/**
 * @public Every turn of `conversationId` that experience touched, by the seq of its user message: the lessons it saw,
 * its reflection decision, and the reflection's record. The console's chat view reads this, never its own state.
 */
export async function readConversationExperience(
  db: TenantQueryable,
  conversationId: string,
): Promise<TurnExperienceView[]> {
  if (!isUuid(conversationId)) return [];
  const turns = new Map<number, TurnExperienceView>();
  const at = (seq: number): TurnExperienceView => {
    let turn = turns.get(seq);
    if (!turn) {
      turn = { seq, injection: null, decision: null, reflection: null };
      turns.set(seq, turn);
    }
    return turn;
  };
  const injected = await db.query<{
    seq: number;
    mode: ExperienceMode;
    lessons: { id: string; revision: number; cue: string }[];
  }>(
    `select t.seq, t.mode,
            coalesce((
              select json_agg(json_build_object(
                       'id', (l.value ->> 'id')::uuid,
                       'revision', (l.value ->> 'revision')::int,
                       'cue', coalesce(r.cue, '')
                     ) order by l.ord)
                from jsonb_array_elements(t.lessons) with ordinality as l(value, ord)
                left join lesson_revisions r
                  on r.lesson_id = (l.value ->> 'id')::uuid and r.revision = (l.value ->> 'revision')::int
            ), '[]'::json) as lessons
       from experience_turns t
      where t.conversation_id = $1`,
    [conversationId],
  );
  for (const row of injected.rows) at(row.seq).injection = { mode: row.mode, lessons: row.lessons };
  const decided = await db.query<{
    seq: number;
    class: ReflectionClass;
    rate: number;
    draw: number;
    sampled: boolean;
    created_at: Date;
  }>(
    "select seq, class, rate, draw, sampled, created_at from reflection_decisions where conversation_id = $1",
    [conversationId],
  );
  for (const row of decided.rows) {
    at(row.seq).decision = {
      class: row.class,
      rate: row.rate,
      draw: row.draw,
      sampled: row.sampled,
      createdAt: row.created_at,
    };
  }
  const reflected = await db.query<ReflectionRow>(
    `select ${REFLECTION_COLUMNS} from reflections where conversation_id = $1`,
    [conversationId],
  );
  for (const row of reflected.rows) {
    const { conversationId: _c, seq: _s, ...rest } = reflectionFromRow(row);
    at(row.seq).reflection = rest;
  }
  return [...turns.values()].sort((a, b) => a.seq - b.seq);
}

/** @public The reflections that recorded `lessonId` (it was learned or observed again there), newest first. */
export async function listLessonReflections(
  db: TenantQueryable,
  lessonId: string,
): Promise<ReflectionRecord[]> {
  if (!isUuid(lessonId)) return [];
  const { rows } = await db.query<ReflectionRow>(
    `select ${REFLECTION_COLUMNS} from reflections where lesson_id = $1 order by created_at desc limit 200`,
    [lessonId],
  );
  return rows.map(reflectionFromRow);
}
