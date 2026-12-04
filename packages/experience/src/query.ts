// Retrieval for the experience library (ADR 0026, 0028): live, in-scope lessons only, ranked by cosine
// similarity over `cue` above a floor, with lessons the model has not embedded (or every lesson, without an embedding)
// matched by any of the turn's words; bounded by `limit` and a hard character budget that drops whole lines and never
// truncates.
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
  /**
   * The turn's text: lessons share any of its words with their cue (OR, ranked by `ts_rank_cd`). With `embedding`, it
   * matches only the lessons the model has not embedded.
   */
  query?: string;
  /** Minimum cosine similarity in `[-1, 1]` for a semantic match (`experience_settings.min_similarity`). */
  minSimilarity?: number;
  /** Maximum number of lessons to return (integer >= 1). */
  limit: number;
  /** Hard character budget for `formatExperienceBlock(matched)`, frame included; defaults to `EXPERIENCE_BUDGET_CHARS`. */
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

/** @public The first line of an injected block: what the lines are and when to use one (ADR 0028). */
export const EXPERIENCE_BLOCK_HEADER =
  "<lessons>\nLessons from earlier turns. Apply one only when its situation matches this turn.";
/** @public The last line of an injected block (ADR 0028). */
export const EXPERIENCE_BLOCK_FOOTER = "</lessons>";

/** The characters the header and footer take in a block, with the newlines around the lines. */
const FRAME_CHARS = EXPERIENCE_BLOCK_HEADER.length + 1 + 1 + EXPERIENCE_BLOCK_FOOTER.length;

/**
 * @public The block a turn's system prompt gets: a fixed header, one line per lesson, a fixed footer; nothing at all when
 * no lesson matched, so such a turn is byte-identical to one without the library (ADR 0028).
 */
export function formatExperienceBlock(
  lessons: readonly Pick<LessonRecord, "kind" | "component" | "cue" | "lesson">[],
): string {
  if (lessons.length === 0) return "";
  return [EXPERIENCE_BLOCK_HEADER, ...lessons.map(formatLessonLine), EXPERIENCE_BLOCK_FOOTER].join(
    "\n",
  );
}

/**
 * @public Retrieve live, in-scope lessons matching `query`, ranked by similarity, then matched words, then `observations`.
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
  let where = "status = 'live' and scope = any($1::text[])";

  if (query.components !== undefined) {
    params.push(query.components);
    where += ` and component = any($${params.length}::text[])`;
  }

  // Keyword matching is an OR over the message's terms (a full sentence shares a word or two with a cue, never all of
  // them), ranked by `ts_rank_cd`. An empty query matches nothing.
  const text = query.query?.trim() ?? "";
  let keyword: string | undefined;
  if (text !== "") {
    params.push(text);
    keyword = `nullif(replace(plainto_tsquery('english', $${params.length})::text, ' & ', ' | '), '')::tsquery`;
  }

  let similarity = "null::float8";
  let match = keyword === undefined ? "false" : `cue_tsv @@ ${keyword}`;
  if (query.embedding) {
    const model = query.embedding.model.trim();
    if (model.length === 0) {
      throw new LessonValidationError("embedding model must be non-empty");
    }
    params.push(vectorLiteral(query.embedding.vector), model, query.embedding.vector.length);
    const vec = `$${params.length - 2}::halfvec`;
    const comparable = `(embedding is not null and embedding_model = $${params.length - 1} and vector_dims(embedding) = $${params.length})`;
    similarity = `case when ${comparable} then (1.0 - (embedding <=> ${vec}))::float8 end`;
    let semantic = comparable;
    if (query.minSimilarity !== undefined) {
      params.push(query.minSimilarity);
      semantic += ` and (1.0 - (embedding <=> ${vec})) >= $${params.length}`;
    }
    // A lesson this model has not embedded is still found by its words, in the same query.
    match =
      keyword === undefined
        ? `(${semantic})`
        : `((${semantic}) or (not ${comparable} and cue_tsv @@ ${keyword}))`;
  } else if (keyword === undefined) {
    // Neither an embedding nor words: every live lesson in scope, best supported first.
    match = "true";
  }
  where += ` and ${match}`;
  const rank = keyword === undefined ? "0" : `ts_rank_cd(cue_tsv, ${keyword})`;

  params.push(MAX_LESSONS);
  const limitParam = params.length;

  const { rows } = await db.query<MatchedRow>(
    `select * from (
       select ${LESSON_COLUMNS}, ${similarity} as similarity, ${rank} as keyword_rank
         from lessons
        where ${where}
     ) matched
      order by similarity desc nulls last, keyword_rank desc, observations desc, uses desc, id asc
      limit $${limitParam}`,
    params,
  );

  const selected: MatchedLesson[] = [];
  // The header and footer count toward the budget: a block is the frame, its lines, and a newline between two lines.
  let usedChars = FRAME_CHARS;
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

/**
 * @public The lessons nearest a proposed cue that the curator must weigh it against (ADR 0028): live and proposed, in the
 * given scopes, by cosine similarity when the cue is embedded with the lessons' model, then by shared words, then by
 * `observations`. A lesson sharing neither is not near.
 */
export async function findNearestLessons(
  db: TenantQueryable,
  input: {
    scopes: readonly LessonScope[];
    cue: string;
    embedding?: { model: string; vector: readonly number[] } | null;
    limit: number;
  },
): Promise<MatchedLesson[]> {
  if (input.scopes.length === 0 || input.limit < 1) return [];
  const params: unknown[] = [input.scopes, input.cue];
  const keyword = `nullif(replace(plainto_tsquery('english', $2)::text, ' & ', ' | '), '')::tsquery`;
  let similarity = "null::float8";
  if (input.embedding) {
    params.push(
      vectorLiteral(input.embedding.vector),
      input.embedding.model,
      input.embedding.vector.length,
    );
    similarity = `case when embedding is not null and embedding_model = $4 and vector_dims(embedding) = $5
      then (1.0 - (embedding <=> $3::halfvec))::float8 end`;
  }
  params.push(input.limit);
  const { rows } = await db.query<MatchedRow>(
    `select * from (
       select ${LESSON_COLUMNS}, ${similarity} as similarity,
              coalesce(ts_rank_cd(cue_tsv, ${keyword}), 0) as keyword_rank
         from lessons
        where status in ('live', 'proposed') and scope = any($1::text[])
     ) near
      where similarity is not null or keyword_rank > 0
      order by similarity desc nulls last, keyword_rank desc, observations desc, id asc
      limit $${params.length}`,
    params,
  );
  return rows.map((row) => ({ ...lessonFromRow(row), similarity: row.similarity }));
}
