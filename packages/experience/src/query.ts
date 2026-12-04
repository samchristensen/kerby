// Retrieval for the experience library (ADR 0026): live, non-superseded, in-scope lessons only, ranked by cosine
// similarity over `cue` (or keyword/confidence fallback when no embedding is supplied), bounded by `limit` and a hard
// character budget that drops whole lines and never truncates.
import { isUuid, type TenantQueryable } from "@kerby/db";
import { LessonValidationError } from "./errors.ts";
import { LESSON_COLUMNS, lessonFromRow } from "./repo.ts";
import {
  EXPERIENCE_BUDGET_CHARS,
  isLessonScope,
  LESSON_COMPONENTS,
  type LessonComponent,
  type LessonRecord,
  type LessonScope,
  MAX_LESSONS,
  vectorLiteral,
} from "./types.ts";

/** @public A retrieved live lesson plus its cosine similarity when matched semantically (ADR 0026). */
export type MatchedLesson = LessonRecord & {
  /** Cosine similarity in `[-1, 1]` when ranked with an embedding; null otherwise. */
  similarity: number | null;
};

/** @public Query options for `matchLessons` (Plan 0008 E1, E4). */
export type MatchLessonsQuery = {
  /** Scopes in effect for this turn (e.g. `["global", "prompt:support", "user:alice"]`). */
  scopes: readonly LessonScope[];
  /** Optional component filter; when omitted, every component matches. */
  components?: readonly LessonComponent[];
  /** Query embedding over `cue`; ranks live lessons embedded by `model` by cosine similarity. */
  embedding?: { model: string; vector: readonly number[] };
  /** Optional keyword query over `cue` when no embedding is supplied. */
  query?: string;
  /** Minimum cosine similarity in `[-1, 1]` when `embedding` is provided. */
  minSimilarity?: number;
  /** Maximum number of lessons to return (integer >= 1). */
  limit: number;
  /** Hard character budget for `formatLessonsBlock(matched)`; defaults to `EXPERIENCE_BUDGET_CHARS` (1 200). */
  maxChars?: number;
};

type MatchedRow = Parameters<typeof lessonFromRow>[0] & {
  similarity: number | null;
};

const oneLine = (text: string): string => text.trim().replace(/\s*\r?\n\s*/g, " ");

/**
 * @public Format one lesson as the single line injected into a turn's system block:
 * `[kind · component] cue → lesson` (Plan 0008 E4).
 */
export function formatLessonLine(
  lesson: Pick<LessonRecord, "kind" | "component" | "cue" | "lesson">,
): string {
  return `[${lesson.kind} · ${lesson.component}] ${oneLine(lesson.cue)} → ${oneLine(lesson.lesson)}`;
}

/** @public Join formatted lesson lines for injection or budget accounting (Plan 0008 E4). */
export function formatLessonsBlock(
  lessons: readonly Pick<LessonRecord, "kind" | "component" | "cue" | "lesson">[],
): string {
  return lessons.map(formatLessonLine).join("\n");
}

/**
 * @public Retrieve live, non-superseded, in-scope lessons matching `query`.
 * Exact scan (no ANN index yet, per ADR 0026). Drops whole lines that would exceed `maxChars`.
 */
export async function matchLessons(
  db: TenantQueryable,
  query: MatchLessonsQuery,
): Promise<MatchedLesson[]> {
  if (!Number.isInteger(query.limit) || query.limit < 1) {
    throw new RangeError(`matchLessons limit must be a positive integer, not ${query.limit}`);
  }
  const maxChars = query.maxChars ?? EXPERIENCE_BUDGET_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < 0) {
    throw new RangeError(`matchLessons maxChars must be a non-negative integer, not ${maxChars}`);
  }
  for (const scope of query.scopes) {
    if (!isLessonScope(scope)) {
      throw new LessonValidationError(
        'scope must be "global", "prompt:<name>", or "user:<externalUserId>"',
      );
    }
  }
  if (query.components !== undefined) {
    for (const component of query.components) {
      if (!LESSON_COMPONENTS.includes(component)) {
        throw new LessonValidationError(`unknown lesson component "${String(component)}"`);
      }
    }
  }
  if (query.minSimilarity !== undefined) {
    if (
      !Number.isFinite(query.minSimilarity) ||
      query.minSimilarity < -1 ||
      query.minSimilarity > 1
    ) {
      throw new RangeError(
        `matchLessons minSimilarity must be between -1 and 1, not ${query.minSimilarity}`,
      );
    }
  }
  if (query.scopes.length === 0 || maxChars === 0) return [];
  if (query.components !== undefined && query.components.length === 0) return [];

  const params: unknown[] = [query.scopes];
  let where = "status = 'live' and superseded_by is null and scope = any($1::text[])";

  if (query.components !== undefined) {
    params.push(query.components);
    where += ` and component = any($${params.length}::text[])`;
  }

  let selectSimilarity = "null::float8 as similarity";
  let orderBy = "confidence desc, uses desc, created_at desc, id asc";

  if (query.embedding) {
    const model = query.embedding.model.trim();
    if (model.length === 0) {
      throw new LessonValidationError("embedding model must be non-empty");
    }
    const literal = vectorLiteral(query.embedding.vector);
    params.push(literal, model, query.embedding.vector.length);
    const vecParam = params.length - 2;
    const modelParam = params.length - 1;
    const dimsParam = params.length;
    where += ` and embedding is not null and embedding_model = $${modelParam} and vector_dims(embedding) = $${dimsParam}`;
    selectSimilarity = `(1.0 - (embedding <=> $${vecParam}::halfvec))::float8 as similarity`;
    if (query.minSimilarity !== undefined) {
      params.push(query.minSimilarity);
      where += ` and (1.0 - (embedding <=> $${vecParam}::halfvec)) >= $${params.length}`;
    }
    orderBy = `embedding <=> $${vecParam}::halfvec asc, confidence desc, uses desc, id asc`;
  } else if (query.query !== undefined && query.query.trim().length > 0) {
    params.push(query.query.trim());
    const qParam = params.length;
    where += ` and cue_tsv @@ websearch_to_tsquery('english', $${qParam})`;
    orderBy = `ts_rank_cd(cue_tsv, websearch_to_tsquery('english', $${qParam})) desc, confidence desc, uses desc, id asc`;
  }

  params.push(MAX_LESSONS);
  const limitParam = params.length;

  const { rows } = await db.query<MatchedRow>(
    `select ${LESSON_COLUMNS}, ${selectSimilarity}
       from lessons
      where ${where}
      order by ${orderBy}
      limit $${limitParam}`,
    params,
  );

  const selected: MatchedLesson[] = [];
  let usedChars = 0;
  for (const row of rows) {
    if (selected.length >= query.limit) break;
    const lesson = lessonFromRow(row);
    const line = formatLessonLine(lesson);
    const addition = selected.length === 0 ? line.length : line.length + 1;
    if (usedChars + addition > maxChars) continue;
    selected.push({ ...lesson, similarity: row.similarity });
    usedChars += addition;
  }
  return selected;
}

/**
 * @public Find the single nearest live lesson by cosine similarity over `cue`, used by the server-side
 * `already_known` check (0.92 threshold, Plan 0008 E3).
 */
export async function findNearestLiveLesson(
  db: TenantQueryable,
  input: {
    scope: LessonScope;
    component: LessonComponent;
    embedding: { model: string; vector: readonly number[] };
    excludeId?: string;
  },
): Promise<{ id: string; cue: string; similarity: number } | undefined> {
  if (!isLessonScope(input.scope)) {
    throw new LessonValidationError(
      'scope must be "global", "prompt:<name>", or "user:<externalUserId>"',
    );
  }
  const literal = vectorLiteral(input.embedding.vector);
  const excludeId =
    input.excludeId !== undefined && isUuid(input.excludeId) ? input.excludeId : null;
  const { rows } = await db.query<{ id: string; cue: string; similarity: number }>(
    `select id, cue, (1.0 - (embedding <=> $1::halfvec))::float8 as similarity
       from lessons
      where status = 'live'
        and superseded_by is null
        and scope = $2
        and component = $3
        and embedding is not null
        and embedding_model = $4
        and vector_dims(embedding) = $5
        and ($6::uuid is null or id <> $6)
      order by embedding <=> $1::halfvec asc, id asc
      limit 1`,
    [
      literal,
      input.scope,
      input.component,
      input.embedding.model,
      input.embedding.vector.length,
      excludeId,
    ],
  );
  return rows[0];
}
