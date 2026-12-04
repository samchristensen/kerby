// Repository for the experience library tables (ADR 0026).
// Every write that creates a lesson requires an evidence reference; retiring or superseding keeps the historical row
// while freeing the active `(scope, component, cue_key)` slot.
import { randomUUID } from "node:crypto";
import { isUuid, type TenantDb, type TenantQueryable } from "@kerby/db";
import { errorCode } from "@kerby/observability";
import {
  EvidenceRequiredError,
  LessonLimitError,
  LessonNotFoundError,
  LessonStateError,
  LessonValidationError,
} from "./errors.ts";
import {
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
  LESSON_VERDICTS,
  type LessonComponent,
  type LessonEvidenceRecord,
  type LessonKind,
  type LessonRecord,
  type LessonScope,
  type LessonStatus,
  type LessonVerdict,
  type LessonWithEvidence,
  MAX_CUE_TEXT,
  MAX_LESSON_TEXT,
  MAX_LESSONS,
  REFLECTION_OUTCOMES,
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

/** @public Input for creating or upserting a lesson (ADR 0026). */
export type UpsertLessonInput = {
  kind: LessonKind;
  component: LessonComponent;
  cue: string;
  lesson: string;
  scope: LessonScope;
  /** Defaults to `"proposed"`; retired lessons cannot be created directly. */
  status?: Exclude<LessonStatus, "retired">;
  verdict: LessonVerdict;
  confidence: number;
  embedding?: { model: string; vector: readonly number[] } | null;
  /** Required: a lesson without an evidence row is refused by the repo (ADR 0026). */
  evidence: EvidenceInput;
};

/** @public Filter options for `listLessons` (Plan 0008 E1, E3). */
export type ListLessonsFilter = {
  status?: LessonStatus;
  kind?: LessonKind;
  component?: LessonComponent;
  scope?: LessonScope;
  /** When false (default), superseded lessons are hidden. */
  includeSuperseded?: boolean;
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

/** @public What one finished turn's injection measured (Plan 0008 E5): its block's size and line count. */
export type TurnExperienceInput = {
  conversationId: string;
  seq: number;
  mode: ExperienceMode;
  lessons: number;
  characters: number;
};

/** @public The admission gate's record: reflections that proposed a lesson, over every attempt (Plan 0008 E5). */
export type ExperienceAdmission = {
  total: number;
  entries: number;
  noEntries: number;
  /** Entries divided by attempts; null before the first reflection. */
  rate: number | null;
};

/** @public How many lessons carry the honest `confounded` verdict (Plan 0008 E5). */
export type ExperienceConfounding = {
  lessons: number;
  confounded: number;
  /** Confounded divided by lessons; null with no lesson. */
  share: number | null;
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

/** @public A lesson a contradiction replaced, whose replacement a person has not accepted or rejected yet (Plan 0008 E5). */
export type ExperienceContradiction = {
  superseded: LessonRecord;
  replacement: LessonRecord;
};

/** @public `GET /v1/experience/effect`: the library's measured effect at a glance (Plan 0008 E5). */
export type ExperienceEffect = {
  admission: ExperienceAdmission;
  confounding: ExperienceConfounding;
  injection: ExperienceInjection;
  /** Live lessons with no application in `STALE_LESSON_DAYS` (never used, or last used before that). */
  stale: LessonRecord[];
  contradictions: ExperienceContradiction[];
  staleDays: number;
};

/** @public The fields a person may correct on a lesson; status changes go through accept, reject or retire (Plan 0008 E3). */
export type UpdateLessonInput = {
  kind?: LessonKind | undefined;
  component?: LessonComponent | undefined;
  cue?: string | undefined;
  lesson?: string | undefined;
  scope?: LessonScope | undefined;
};

/** @public Partial update for `experience_settings` (Plan 0008 E4). */
export type UpdateExperienceSettingsInput = {
  enabled?: boolean;
  mode?: ExperienceMode;
  curatorModel?: string | null;
  embeddingModel?: string | null;
  minSimilarity?: number;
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
  verdict: LessonVerdict;
  confidence: number;
  uses: number;
  wins: number;
  losses: number;
  superseded_by: string | null;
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
  created_at: Date;
};

type SettingsRow = {
  enabled: boolean;
  mode: ExperienceMode;
  curator_model: string | null;
  embedding_model: string | null;
  min_similarity: number;
  updated_at: Date | null;
};

export const LESSON_COLUMNS = `id, kind, component, cue, lesson, scope, status, revision, verdict, confidence,
  uses, wins, losses, superseded_by, embedding_model, cue_key, retired_reason, last_used_at, created_at, updated_at`;

const EVIDENCE_COLUMNS = "id, lesson_id, conversation_id, seq, kind, edit, created_at";
const REFLECTION_COLUMNS = "id, conversation_id, seq, outcome, lesson_id, created_at";
const SETTINGS_COLUMNS =
  "enabled, mode, curator_model, embedding_model, min_similarity, updated_at";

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
    verdict: row.verdict,
    confidence: row.confidence,
    uses: row.uses,
    wins: row.wins,
    losses: row.losses,
    supersededBy: row.superseded_by,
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
    createdAt: row.created_at,
  };
}

function settingsFromRow(row: SettingsRow): ExperienceSettingsRecord {
  return {
    enabled: row.enabled,
    mode: row.mode,
    curatorModel: row.curator_model,
    embeddingModel: row.embedding_model,
    minSimilarity: row.min_similarity,
    updatedAt: row.updated_at,
  };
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

type ValidatedLesson = {
  kind: LessonKind;
  component: LessonComponent;
  cue: string;
  lesson: string;
  scope: LessonScope;
  status: Exclude<LessonStatus, "retired">;
  verdict: LessonVerdict;
  confidence: number;
  embeddingLiteral: string | null;
  embeddingModel: string | null;
  key: string;
  evidence: EvidenceInput;
};

function validateLessonInput(input: UpsertLessonInput): ValidatedLesson {
  const evidence = validateEvidence(input.evidence);
  if (!LESSON_KINDS.includes(input.kind)) {
    throw new LessonValidationError(`unknown lesson kind "${String(input.kind)}"`);
  }
  if (!LESSON_COMPONENTS.includes(input.component)) {
    throw new LessonValidationError(`unknown lesson component "${String(input.component)}"`);
  }
  if (!LESSON_VERDICTS.includes(input.verdict)) {
    throw new LessonValidationError(`unknown lesson verdict "${String(input.verdict)}"`);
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
  const status = input.status ?? "proposed";
  if (status !== "proposed" && status !== "live") {
    throw new LessonValidationError(`initial lesson status must be "proposed" or "live"`);
  }
  if (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) {
    throw new LessonValidationError(
      `confidence must be a finite number between 0 and 1, got ${input.confidence}`,
    );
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
    kind: input.kind,
    component: input.component,
    cue,
    lesson,
    scope: input.scope,
    status,
    verdict: input.verdict,
    confidence: input.confidence,
    embeddingLiteral,
    embeddingModel,
    key: cueKey(cue),
    evidence,
  };
}

/** Record a lesson's text as revision `row.revision`; a repeat of the same revision changes nothing. */
async function insertRevisionRow(db: TenantQueryable, row: LessonRow): Promise<void> {
  await db.query(
    `insert into lesson_revisions (lesson_id, revision, kind, component, cue, lesson, scope)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (lesson_id, revision) do nothing`,
    [row.id, row.revision, row.kind, row.component, row.cue, row.lesson, row.scope],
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

/**
 * @public Insert a new lesson or corroborate an existing active lesson sharing `(scope, component, cue_key)`:
 * an upsert adds an evidence row, increments `uses`, and raises `confidence` (noisy-OR, bounded in `[0, 1]`).
 * Refused without a valid evidence reference, or when creating a new row would exceed `MAX_LESSONS`.
 */
export async function upsertLesson(
  db: TenantDb,
  input: UpsertLessonInput,
): Promise<{ lesson: LessonRecord; evidence: LessonEvidenceRecord; created: boolean }> {
  const data = validateLessonInput(input);
  return db.transaction(async (tx) => {
    // Tenant-wide: two reflections finishing at once would otherwise both count 499 and both insert.
    await tx.query("select pg_advisory_xact_lock(hashtext('kerby.lessons.create'))");
    const existing = await tx.query<{ id: string }>(
      `select id from lessons
        where scope = $1 and component = $2 and cue_key = $3
          and status <> 'retired' and superseded_by is null
        for update`,
      [data.scope, data.component, data.key],
    );
    if (existing.rows.length === 0) {
      const { rows } = await tx.query<{ count: number }>(
        `select count(*)::int as count from lessons
          where status <> 'retired' and superseded_by is null`,
      );
      if ((rows[0]?.count ?? 0) >= MAX_LESSONS) {
        throw new LessonLimitError(
          `tenant already holds ${MAX_LESSONS} active lessons; retire stale lessons before adding more`,
        );
      }
    }
    const { rows } = await tx.query<LessonRow & { inserted: boolean }>(
      `insert into lessons (
         kind, component, cue, lesson, scope, status, verdict, confidence,
         embedding, embedding_model, cue_key
       )
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9::halfvec, $10, $11)
       on conflict (scope, component, cue_key)
         where status <> 'retired' and superseded_by is null
       do update set
         uses = lessons.uses + 1,
         confidence = least(1.0, 1.0 - (1.0 - lessons.confidence) * (1.0 - excluded.confidence)),
         verdict = case when excluded.verdict <> 'confounded' then excluded.verdict else lessons.verdict end,
         embedding = coalesce(excluded.embedding, lessons.embedding),
         embedding_model = coalesce(excluded.embedding_model, lessons.embedding_model),
         updated_at = now()
       returning ${LESSON_COLUMNS}, (xmax = 0) as inserted`,
      [
        data.kind,
        data.component,
        data.cue,
        data.lesson,
        data.scope,
        data.status,
        data.verdict,
        data.confidence,
        data.embeddingLiteral,
        data.embeddingModel,
        data.key,
      ],
    );
    const row = rows[0];
    if (!row) throw new Error("upserting lesson returned no row");
    if (row.inserted) await insertRevisionRow(tx, row);
    const evidence = await insertEvidenceRow(tx, row.id, data.evidence);
    return { lesson: lessonFromRow(row), evidence, created: row.inserted };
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

/**
 * @public Supersede an active lesson with a contradicting replacement in one transaction. Both rows are kept:
 * the old row records `superseded_by = replacement.id` and leaves the active partial index so the replacement
 * can occupy the same `(scope, component, cue_key)` slot (ADR 0026).
 */
export async function supersedeLesson(
  db: TenantDb,
  lessonId: string,
  replacement: UpsertLessonInput,
): Promise<{ superseded: LessonRecord; lesson: LessonRecord; evidence: LessonEvidenceRecord }> {
  if (!isUuid(lessonId)) throw new LessonNotFoundError("lesson not found");
  const data = validateLessonInput(replacement);
  return db.transaction(async (tx) => {
    const { rows: locked } = await tx.query<LessonRow>(
      `select ${LESSON_COLUMNS} from lessons where id = $1 for update`,
      [lessonId],
    );
    const current = locked[0];
    if (!current) throw new LessonNotFoundError("lesson not found");
    if (current.status === "retired") {
      throw new LessonStateError("cannot supersede a retired lesson");
    }
    if (current.superseded_by !== null) {
      throw new LessonValidationError("lesson is already superseded");
    }
    const newId = randomUUID();
    const { rows: updated } = await tx.query<LessonRow>(
      `update lessons set superseded_by = $2, updated_at = now()
        where id = $1
       returning ${LESSON_COLUMNS}`,
      [lessonId, newId],
    );
    const supersededRow = updated[0];
    if (!supersededRow) throw new LessonNotFoundError("lesson not found");

    let insertedRow: LessonRow | undefined;
    try {
      const { rows } = await tx.query<LessonRow>(
        `insert into lessons (
           id, kind, component, cue, lesson, scope, status, verdict, confidence,
           embedding, embedding_model, cue_key
         )
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::halfvec, $11, $12)
         returning ${LESSON_COLUMNS}`,
        [
          newId,
          data.kind,
          data.component,
          data.cue,
          data.lesson,
          data.scope,
          data.status,
          data.verdict,
          data.confidence,
          data.embeddingLiteral,
          data.embeddingModel,
          data.key,
        ],
      );
      insertedRow = rows[0];
    } catch (error) {
      if (errorCode(error) === "23505") {
        throw new LessonValidationError(
          "another active lesson already occupies the replacement's (scope, component, cue)",
          { cause: error },
        );
      }
      throw error;
    }
    if (!insertedRow) throw new Error("inserting superseding lesson returned no row");
    await insertRevisionRow(tx, insertedRow);
    const evidence = await insertEvidenceRow(tx, newId, data.evidence);
    return {
      superseded: lessonFromRow(supersededRow),
      lesson: lessonFromRow(insertedRow),
      evidence,
    };
  });
}

/** Why a conditional status change matched no row: not found, or the state it needed. */
async function stateConflict(
  db: TenantQueryable,
  lessonId: string,
  action: "accept" | "reject" | "retire",
  revision: number | undefined,
): Promise<never> {
  const { rows } = await db.query<{
    status: LessonStatus;
    superseded_by: string | null;
    revision: number;
  }>("select status, superseded_by, revision from lessons where id = $1", [lessonId]);
  const row = rows[0];
  if (!row) throw new LessonNotFoundError("lesson not found");
  if (row.superseded_by !== null)
    throw new LessonStateError(`cannot ${action} a superseded lesson`);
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
 * @public Make a proposal `live` so retrieval can return it (ADR 0026). One conditional update, so two reviewers never
 * both act: it must still be proposed and, when `revision` is given, still the text that was checked (ADR 0028).
 */
export async function acceptLesson(
  db: TenantQueryable,
  lessonId: string,
  revision?: number,
): Promise<LessonRecord> {
  if (!isUuid(lessonId)) throw new LessonNotFoundError("lesson not found");
  const { rows } = await db.query<LessonRow>(
    `update lessons set status = 'live', updated_at = now()
      where id = $1 and status = 'proposed' and superseded_by is null
        and ($2::int is null or revision = $2)
     returning ${LESSON_COLUMNS}`,
    [lessonId, revision ?? null],
  );
  if (rows[0]) return lessonFromRow(rows[0]);
  return stateConflict(db, lessonId, "accept", revision);
}

/** @public Turn a proposal down: it is retired with the reason, in one conditional update (ADR 0028). */
export async function rejectLesson(
  db: TenantQueryable,
  lessonId: string,
  reason: string,
): Promise<LessonRecord> {
  if (!isUuid(lessonId)) throw new LessonNotFoundError("lesson not found");
  const { rows } = await db.query<LessonRow>(
    `update lessons set status = 'retired', retired_reason = $2, updated_at = now()
      where id = $1 and status = 'proposed' and superseded_by is null
     returning ${LESSON_COLUMNS}`,
    [lessonId, reason],
  );
  if (rows[0]) return lessonFromRow(rows[0]);
  return stateConflict(db, lessonId, "reject", undefined);
}

/**
 * @public Retire a live lesson: it leaves the active partial index and is never returned by `matchLessons`, while the row
 * and its evidence stay (ADR 0026). A proposal is rejected instead; a retired lesson is already retired (ADR 0028).
 */
export async function retireLesson(
  db: TenantQueryable,
  lessonId: string,
  reason?: string | null,
): Promise<LessonRecord> {
  if (!isUuid(lessonId)) throw new LessonNotFoundError("lesson not found");
  const { rows } = await db.query<LessonRow>(
    `update lessons
        set status = 'retired',
            retired_reason = coalesce($2, retired_reason),
            updated_at = now()
      where id = $1 and status = 'live'
     returning ${LESSON_COLUMNS}`,
    [lessonId, reason ?? null],
  );
  if (rows[0]) return lessonFromRow(rows[0]);
  return stateConflict(db, lessonId, "retire", undefined);
}

/**
 * @public The active lesson (proposed or live, not retired or superseded) that occupies one
 * `(scope, component, cue)` slot, if any. A reflection uses it to tell corroboration from a contradiction (ADR 0026).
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
      where scope = $1 and component = $2 and cue_key = $3
        and status <> 'retired' and superseded_by is null`,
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
  const includeSuperseded = filter.includeSuperseded === true;
  const { rows } = await db.query<LessonRow>(
    `select ${LESSON_COLUMNS} from lessons
      where ($1::text is null or status = $1)
        and ($2::text is null or kind = $2)
        and ($3::text is null or component = $3)
        and ($4::text is null or scope = $4)
        and ($5::boolean or superseded_by is null)
      order by created_at desc, id desc
      limit $6`,
    [
      filter.status ?? null,
      filter.kind ?? null,
      filter.component ?? null,
      filter.scope ?? null,
      includeSuperseded,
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
 * @public One page of lessons for the console, newest first, with an optional word filter over the cue
 * and the lesson. A page's `nextCursor` goes back in as `cursor`; invalid input is a validation error (Plan 0008 E3).
 */
export async function listLessonsPage(
  db: TenantQueryable,
  filter: ListLessonsPageFilter = {},
): Promise<LessonsPage> {
  const { q, cursor, ...rest } = filter;
  // The same checks `listLessons` makes, so the API can pass a parsed query straight through.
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
        and ($5::boolean or superseded_by is null)
        and ($6::text is null
             or cue_tsv @@ websearch_to_tsquery('english', $6)
             or to_tsvector('english', lesson) @@ websearch_to_tsquery('english', $6))
        and ($7::timestamptz is null or (created_at, id) < ($7::timestamptz, $8::uuid))
      order by created_at desc, id desc
      limit $9`,
    [
      rest.status ?? null,
      rest.kind ?? null,
      rest.component ?? null,
      rest.scope ?? null,
      rest.includeSuperseded === true,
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
    `select count(*) filter (where status = 'proposed' and superseded_by is null)::int as pending,
            count(*) filter (where status = 'live' and superseded_by is null)::int as live,
            count(*) filter (where status = 'retired')::int as retired
       from lessons`,
  );
  return rows[0] ?? { pending: 0, live: 0, retired: 0 };
}

/**
 * @public Correct a lesson's cue, operation, kind, component or scope. A retired lesson is read-only. Editing the cue
 * clears a stored embedding, which described the old text; the caller then embeds the new cue (`embed-lesson`, ADR 0028).
 */
export async function updateLesson(
  db: TenantDb,
  lessonId: string,
  patch: UpdateLessonInput,
): Promise<LessonRecord> {
  if (!isUuid(lessonId)) throw new LessonNotFoundError("lesson not found");
  if (Object.keys(patch).length === 0) {
    throw new LessonValidationError("name at least one field to change");
  }
  if (patch.kind !== undefined && !LESSON_KINDS.includes(patch.kind)) {
    throw new LessonValidationError(`unknown lesson kind "${String(patch.kind)}"`);
  }
  if (patch.component !== undefined && !LESSON_COMPONENTS.includes(patch.component)) {
    throw new LessonValidationError(`unknown lesson component "${String(patch.component)}"`);
  }
  if (patch.scope !== undefined && !isLessonScope(patch.scope)) {
    throw new LessonValidationError(
      'scope must be "global", "prompt:<name>", or "user:<externalUserId>"',
    );
  }
  let cue: string | undefined;
  if (patch.cue !== undefined) {
    cue = patch.cue.trim();
    if (cue.length === 0 || cue.length > MAX_CUE_TEXT) {
      throw new LessonValidationError(
        `cue must be between 1 and ${MAX_CUE_TEXT} characters, got ${cue.length}`,
      );
    }
  }
  let lesson: string | undefined;
  if (patch.lesson !== undefined) {
    lesson = patch.lesson.trim();
    if (lesson.length === 0 || lesson.length > MAX_LESSON_TEXT) {
      throw new LessonValidationError(
        `lesson must be between 1 and ${MAX_LESSON_TEXT} characters, got ${lesson.length}`,
      );
    }
  }
  return db.transaction(async (tx) => {
    const { rows: current } = await tx.query<LessonRow>(
      `select ${LESSON_COLUMNS} from lessons where id = $1 for update`,
      [lessonId],
    );
    const row = current[0];
    if (!row) throw new LessonNotFoundError("lesson not found");
    if (row.status === "retired") {
      throw new LessonStateError("a retired lesson cannot be edited");
    }
    const nextCue = cue ?? row.cue;
    const keyChanged = cueKey(nextCue) !== row.cue_key;
    const next = {
      kind: patch.kind ?? row.kind,
      component: patch.component ?? row.component,
      lesson: lesson ?? row.lesson,
      scope: patch.scope ?? row.scope,
    };
    // A new revision only when the text a turn would see changed.
    const textChanged =
      next.kind !== row.kind ||
      next.component !== row.component ||
      nextCue !== row.cue ||
      next.lesson !== row.lesson ||
      next.scope !== row.scope;
    let updated: LessonRow | undefined;
    try {
      const { rows } = await tx.query<LessonRow>(
        `update lessons
            set kind = $2,
                component = $3,
                cue = $4,
                lesson = $5,
                scope = $6,
                cue_key = $7,
                embedding = case when $8 then null else embedding end,
                embedding_model = case when $8 then null else embedding_model end,
                revision = revision + case when $9 then 1 else 0 end,
                updated_at = now()
          where id = $1
         returning ${LESSON_COLUMNS}`,
        [
          lessonId,
          next.kind,
          next.component,
          nextCue,
          next.lesson,
          next.scope,
          cueKey(nextCue),
          keyChanged,
          textChanged,
        ],
      );
      updated = rows[0];
    } catch (error) {
      if (errorCode(error) === "23505") {
        throw new LessonValidationError(
          "another active lesson already occupies this cue's (scope, component) slot",
          { cause: error },
        );
      }
      throw error;
    }
    if (!updated) throw new LessonNotFoundError("lesson not found");
    if (textChanged) await insertRevisionRow(tx, updated);
    return lessonFromRow(updated);
  });
}

/**
 * @public Store the embedding of a lesson's cue, only while its cue is still the one embedded (`cueKey`): an edit in
 * between wins, and its own embed task writes the newer vector. True when it was stored (ADR 0028).
 */
export async function setLessonEmbedding(
  db: TenantQueryable,
  lessonId: string,
  key: string,
  embedding: { model: string; vector: readonly number[] },
): Promise<boolean> {
  if (!isUuid(lessonId)) return false;
  const model = embedding.model.trim();
  if (model.length === 0) {
    throw new LessonValidationError("embedding model must be non-empty when embedding is set");
  }
  const { rowCount } = await db.query(
    `update lessons set embedding = $3::halfvec, embedding_model = $4
      where id = $1 and cue_key = $2`,
    [lessonId, key, vectorLiteral(embedding.vector), model],
  );
  return (rowCount ?? 0) > 0;
}

/** @public One lesson as a turn saw it: its id, the revision, and that revision's text (ADR 0028). */
export type LessonAtRevision = {
  id: string;
  revision: number;
  kind: LessonKind;
  component: LessonComponent;
  cue: string;
  lesson: string;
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
  }>(
    `select r.lesson_id, r.revision, r.kind, r.component, r.cue, r.lesson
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
          },
        ]
      : [];
  });
}

/** The valid, distinct lesson ids of a counter update; an empty list changes nothing. */
function counterIds(lessonIds: readonly string[]): string[] {
  return [...new Set(lessonIds.filter((id) => isUuid(id)))];
}

/**
 * @public Count one turn's use of each lesson: `uses + 1`, `last_used_at` now. Only a lesson actually injected into a
 * turn is passed here (never a preview or a shadow block), so the count measures application (Plan 0008 E4).
 */
export async function recordLessonUses(
  db: TenantQueryable,
  lessonIds: readonly string[],
): Promise<number> {
  const ids = counterIds(lessonIds);
  if (ids.length === 0) return 0;
  const { rowCount } = await db.query(
    `update lessons
        set uses = uses + 1, last_used_at = now()
      where id = any($1::uuid[])`,
    [ids],
  );
  return rowCount ?? 0;
}

/** @public A turn's observed effect on an injected lesson: it completed, or it failed (Plan 0008 E4). */
export type LessonEffect = "win" | "loss";

/** @public Count one turn's outcome for each injected lesson: a completed turn wins, a failed one loses (Plan 0008 E4). */
export async function recordLessonEffect(
  db: TenantQueryable,
  lessonIds: readonly string[],
  effect: LessonEffect,
): Promise<number> {
  if (effect !== "win" && effect !== "loss") {
    throw new RangeError(`lesson effect must be "win" or "loss", not ${String(effect)}`);
  }
  const ids = counterIds(lessonIds);
  if (ids.length === 0) return 0;
  const { rowCount } = await db.query(
    `update lessons
        set wins = wins + case when $2 = 'win' then 1 else 0 end,
            losses = losses + case when $2 = 'loss' then 1 else 0 end
      where id = any($1::uuid[])`,
    [ids, effect],
  );
  return rowCount ?? 0;
}

/**
 * @public Record one finished turn's injection: the block's characters and line count, in shadow or inject mode. One row
 * per `(conversation_id, seq)`, so a retried turn overwrites what it already wrote (Plan 0008 E5).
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
  if (!Number.isInteger(input.lessons) || input.lessons < 0) {
    throw new RangeError(`experience turn lessons must be non-negative, not ${input.lessons}`);
  }
  if (!Number.isInteger(input.characters) || input.characters < 0) {
    throw new RangeError(
      `experience turn characters must be non-negative, not ${input.characters}`,
    );
  }
  await db.query(
    `insert into experience_turns (conversation_id, seq, mode, lessons, characters)
     values ($1, $2, $3, $4, $5)
     on conflict (conversation_id, seq) do update
       set mode = excluded.mode,
           lessons = excluded.lessons,
           characters = excluded.characters,
           created_at = now()`,
    [input.conversationId, input.seq, input.mode, input.lessons, input.characters],
  );
}

async function lessonsByIds(
  db: TenantQueryable,
  ids: readonly string[],
): Promise<Map<string, LessonRecord>> {
  const unique = [...new Set(ids.filter((id) => isUuid(id)))];
  if (unique.length === 0) return new Map();
  const { rows } = await db.query<LessonRow>(
    `select ${LESSON_COLUMNS} from lessons where id = any($1::uuid[])`,
    [unique],
  );
  return new Map(rows.map((row) => [row.id, lessonFromRow(row)]));
}

/**
 * @public The library's measured effect for `/dashboard/memory/effect` (Plan 0008 E5): the admission rate of every
 * reflection, the share of honest `confounded` verdicts, the characters injection cost each turn, live lessons with no
 * application in `STALE_LESSON_DAYS`, and contradictions whose replacement still waits for a person.
 */
export async function readExperienceEffect(db: TenantQueryable): Promise<ExperienceEffect> {
  const admissionRows = await db.query<{ total: number; entries: number; no_entries: number }>(
    `select count(*)::int as total,
            count(*) filter (where outcome = 'entry')::int as entries,
            count(*) filter (where outcome = 'no_entry')::int as no_entries
       from reflections`,
  );
  const admission = admissionRows.rows[0] ?? { total: 0, entries: 0, no_entries: 0 };

  const confoundingRows = await db.query<{ lessons: number; confounded: number }>(
    `select count(*)::int as lessons,
            count(*) filter (where verdict = 'confounded')::int as confounded
       from lessons
      where status <> 'retired' and superseded_by is null`,
  );
  const confounding = confoundingRows.rows[0] ?? { lessons: 0, confounded: 0 };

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
      where status = 'live' and superseded_by is null
        and coalesce(last_used_at, created_at) < now() - make_interval(days => $1)
      order by coalesce(last_used_at, created_at) asc, id asc`,
    [STALE_LESSON_DAYS],
  );

  const contradictionRows = await db.query<{ superseded_id: string; replacement_id: string }>(
    `select s.id as superseded_id, r.id as replacement_id
       from lessons s join lessons r on r.id = s.superseded_by
      where s.superseded_by is not null
        and r.status = 'proposed' and r.superseded_by is null
      order by s.updated_at desc, s.id desc
      limit 100`,
  );
  const contradicted = await lessonsByIds(
    db,
    contradictionRows.rows.flatMap((row) => [row.superseded_id, row.replacement_id]),
  );
  const contradictions: ExperienceContradiction[] = [];
  for (const row of contradictionRows.rows) {
    const superseded = contradicted.get(row.superseded_id);
    const replacement = contradicted.get(row.replacement_id);
    if (superseded && replacement) contradictions.push({ superseded, replacement });
  }

  return {
    admission: {
      total: admission.total,
      entries: admission.entries,
      noEntries: admission.no_entries,
      rate: admission.total === 0 ? null : admission.entries / admission.total,
    },
    confounding: {
      lessons: confounding.lessons,
      confounded: confounding.confounded,
      share: confounding.lessons === 0 ? null : confounding.confounded / confounding.lessons,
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
    contradictions,
    staleDays: STALE_LESSON_DAYS,
  };
}

/**
 * @public The nearest other live lesson to this one's stored cue embedding, used by the accept-time `already_known`
 * check. Undefined when the lesson has no embedding (it is checked then only for its text) or no live neighbour
 * (Plan 0008 E3).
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
        and l.superseded_by is null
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
 * @public Record one reflection attempt for `(conversationId, seq)`. Idempotent on `(conversation_id, seq)`:
 * a duplicate write returns `{ recorded: false, reflection }` with the original row (Plan 0008 E2).
 */
export async function recordReflection(
  db: TenantQueryable,
  input: {
    conversationId: string;
    seq: number;
    outcome: ReflectionOutcome;
    lessonId?: string | null;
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
  if (input.outcome === "no_entry" && lessonId !== null) {
    throw new LessonValidationError("a no_entry reflection cannot reference a lesson");
  }
  if (input.outcome === "entry" && (lessonId === null || !isUuid(lessonId))) {
    throw new LessonValidationError("an entry reflection requires a valid lessonId UUID");
  }
  const inserted = await db.query<ReflectionRow>(
    `insert into reflections (conversation_id, seq, outcome, lesson_id)
     values ($1, $2, $3, $4)
     on conflict (conversation_id, seq) do nothing
     returning ${REFLECTION_COLUMNS}`,
    [input.conversationId, input.seq, input.outcome, lessonId],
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

/** @public Read the tenant's single `experience_settings` row (ADR 0026). */
export async function readExperienceSettings(
  db: TenantQueryable,
): Promise<ExperienceSettingsRecord> {
  const { rows } = await db.query<SettingsRow>(
    `select ${SETTINGS_COLUMNS} from experience_settings`,
  );
  return onlySettings(rows);
}

/** @public Update the tenant's single `experience_settings` row (Plan 0008 E4). */
export async function updateExperienceSettings(
  db: TenantQueryable,
  patch: UpdateExperienceSettingsInput,
): Promise<ExperienceSettingsRecord> {
  if (patch.mode !== undefined && !EXPERIENCE_MODES.includes(patch.mode)) {
    throw new LessonValidationError(`unknown experience mode "${String(patch.mode)}"`);
  }
  const hasEnabled = patch.enabled !== undefined;
  const hasMode = patch.mode !== undefined;
  const hasCurator = patch.curatorModel !== undefined;
  const hasEmbedding = patch.embeddingModel !== undefined;
  const hasFloor = patch.minSimilarity !== undefined;
  if (
    hasFloor &&
    (!Number.isFinite(patch.minSimilarity) ||
      (patch.minSimilarity ?? 0) < -1 ||
      (patch.minSimilarity ?? 0) > 1)
  ) {
    throw new LessonValidationError(
      `minSimilarity must be between -1 and 1, not ${String(patch.minSimilarity)}`,
    );
  }
  if (!hasEnabled && !hasMode && !hasCurator && !hasEmbedding && !hasFloor) {
    return readExperienceSettings(db);
  }
  const { rows } = await db.query<SettingsRow>(
    `update experience_settings
        set enabled = case when $1 then $2 else enabled end,
            mode = case when $3 then $4 else mode end,
            curator_model = case when $5 then $6 else curator_model end,
            embedding_model = case when $7 then $8 else embedding_model end,
            min_similarity = case when $9 then $10 else min_similarity end,
            updated_at = now()
     returning ${SETTINGS_COLUMNS}`,
    [
      hasEnabled,
      patch.enabled ?? false,
      hasMode,
      patch.mode ?? "shadow",
      hasCurator,
      patch.curatorModel ?? null,
      hasEmbedding,
      patch.embeddingModel ?? null,
      hasFloor,
      patch.minSimilarity ?? 0,
    ],
  );
  return onlySettings(rows);
}
