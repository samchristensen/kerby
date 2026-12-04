// Pure specificity and quality checks for a lesson (Plan 0008 E1, E3).
// Runs in the console edit form (without `nearestLive`) and on server-side accept (with `nearestLive`).
import {
  ALREADY_KNOWN_SIMILARITY,
  isLessonScope,
  type LessonComponent,
  MAX_CUE_TEXT,
  MAX_LESSON_TEXT,
} from "./types.ts";

/** @public Problem category returned by `lintLesson` (Plan 0008 E3). */
export type LintProblemCode =
  | "empty"
  | "too_long"
  | "invalid_scope"
  | "too_specific"
  | "too_generic"
  | "already_known";

/** @public One problem found by `lintLesson` (Plan 0008 E3). */
export type LintProblem = {
  code: LintProblemCode;
  field: "cue" | "lesson" | "scope";
  message: string;
  /** Set when `code === "already_known"`: the live lesson whose cue is within `ALREADY_KNOWN_SIMILARITY`. */
  existingLessonId?: string;
  similarity?: number;
};

/** @public Input to `lintLesson` (Plan 0008 E3). */
export type LintLessonInput = {
  cue: string;
  lesson: string;
  component: LessonComponent;
  scope?: string;
  /** Nearest live neighbour from cosine search; checked against `ALREADY_KNOWN_SIMILARITY` (0.92). */
  nearestLive?: { id: string; similarity: number } | null;
};

const MIN_CUE_WORDS = 3;
const MIN_LESSON_WORDS = 4;

const DATE_PATTERNS: readonly RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/,
  /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/,
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?\b/i,
  /\b\d{1,2}\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+\d{4})?\b/i,
];

const ID_PATTERNS: readonly RegExp[] = [
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /\b(?:usr|org|conv|msg|inv|ord|req|acct|cus|sub|evt|kb|proj|ticket|case|id)[_-][a-z0-9]{4,}\b/i,
  /\b[A-Z]{2,6}-\d{2,}\b/,
  /#\d{3,}\b/,
  /\b[0-9a-f]{16,}\b/i,
  /\b\d{6,}\b/,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
];

const AMOUNT_PATTERNS: readonly RegExp[] = [
  /[$€£¥₹]\s*\d[\d,]*(?:\.\d+)?(?:[kmb]\b)?/i,
  /\b\d[\d,]*(?:\.\d+)?(?:[kmb])?\s*(?:usd|eur|gbp|cad|aud|jpy|dollars?|euros?|pounds?|cents?)\b/i,
];

const GENERIC_PHRASES: readonly RegExp[] = [
  /\bbe\s+(?:more\s+)?careful\b/i,
  /\bdouble[\s-]check\b/i,
  /\bpay\s+(?:close\s+|more\s+)?attention\b/i,
  /\btry\s+harder\b/i,
  /\bdo\s+better\b/i,
  /\bbe\s+(?:more\s+)?thorough\b/i,
  /\bthink\s+carefully\b/i,
  /\bdon['’]t\s+make\s+mistakes\b/i,
  /\bdo\s+not\s+make\s+mistakes\b/i,
  /\bbe\s+(?:more\s+)?accurate\b/i,
  /\bstay\s+focused\b/i,
  /\bcheck\s+your\s+work\b/i,
];

/** Patterns showing the lesson names the component it acts on (ADR 0026). */
const COMPONENT_MENTIONS: Record<LessonComponent, RegExp> = {
  system: /\b(?:system(?:\s+prompt)?|prompt|instructions?)\b/i,
  guardrails: /\b(?:guardrails?|safety\s+check|refus(?:e|al)|block(?:ing)?\s+rule)\b/i,
  tools: /\b(?:tools?|mcp)\b|(?<![/:])\b[a-z][a-z0-9_-]*\/[a-z][a-z0-9_-]*\b/i,
  memory: /\b(?:memory|memories|lessons?|conversation\s+history)\b/i,
  retrieval: /\b(?:retriev(?:al|e|ing)|search(?:ing)?|index(?:ed|ing)?|embeddings?)\b/i,
};

function wordCount(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/\s+/).length;
}

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * @public Check a lesson's cue, operation text, scope, and optional nearest live neighbour for specificity and
 * actionability problems. Returns an empty array when the lesson passes every check.
 */
export function lintLesson(input: LintLessonInput): LintProblem[] {
  const problems: LintProblem[] = [];
  const cue = input.cue.trim();
  const lesson = input.lesson.trim();

  if (cue.length === 0) {
    problems.push({ code: "empty", field: "cue", message: "cue cannot be empty" });
  } else {
    if (input.cue.length > MAX_CUE_TEXT) {
      problems.push({
        code: "too_long",
        field: "cue",
        message: `cue is ${input.cue.length} characters; the maximum is ${MAX_CUE_TEXT}`,
      });
    }
    if (wordCount(cue) < MIN_CUE_WORDS) {
      problems.push({
        code: "too_generic",
        field: "cue",
        message: `cue needs at least ${MIN_CUE_WORDS} words to describe the shape of the situation`,
      });
    }
    if (matchesAny(cue, DATE_PATTERNS)) {
      problems.push({
        code: "too_specific",
        field: "cue",
        message: "cue contains a specific date; describe the recurring situation instead",
      });
    }
    if (matchesAny(cue, ID_PATTERNS)) {
      problems.push({
        code: "too_specific",
        field: "cue",
        message:
          "cue contains a specific identifier or address; generalize to the class of request",
      });
    }
    if (matchesAny(cue, AMOUNT_PATTERNS)) {
      problems.push({
        code: "too_specific",
        field: "cue",
        message: "cue contains a specific monetary amount; generalize to the condition instead",
      });
    }
    if (matchesAny(cue, GENERIC_PHRASES)) {
      problems.push({
        code: "too_generic",
        field: "cue",
        message: "cue uses a generic platitude instead of a concrete triggering condition",
      });
    }
  }

  if (lesson.length === 0) {
    problems.push({ code: "empty", field: "lesson", message: "lesson cannot be empty" });
  } else {
    if (input.lesson.length > MAX_LESSON_TEXT) {
      problems.push({
        code: "too_long",
        field: "lesson",
        message: `lesson is ${input.lesson.length} characters; the maximum is ${MAX_LESSON_TEXT}`,
      });
    }
    if (wordCount(lesson) < MIN_LESSON_WORDS) {
      problems.push({
        code: "too_generic",
        field: "lesson",
        message: `lesson needs at least ${MIN_LESSON_WORDS} words to state a checkable operation`,
      });
    }
    if (matchesAny(lesson, GENERIC_PHRASES)) {
      problems.push({
        code: "too_generic",
        field: "lesson",
        message: "lesson uses a generic platitude; state the concrete operation to perform",
      });
    }
    if (!COMPONENT_MENTIONS[input.component].test(lesson)) {
      problems.push({
        code: "too_generic",
        field: "lesson",
        message: `lesson does not name its component (${input.component}); specify what to do with ${input.component}`,
      });
    }
  }

  if (input.scope !== undefined && !isLessonScope(input.scope)) {
    problems.push({
      code: "invalid_scope",
      field: "scope",
      message: 'scope must be "global", "prompt:<name>", or "user:<externalUserId>"',
    });
  }

  if (input.nearestLive && input.nearestLive.similarity >= ALREADY_KNOWN_SIMILARITY) {
    problems.push({
      code: "already_known",
      field: "cue",
      message: `a live lesson already covers this cue (cosine similarity ${input.nearestLive.similarity.toFixed(2)})`,
      existingLessonId: input.nearestLive.id,
      similarity: input.nearestLive.similarity,
    });
  }

  return problems;
}
