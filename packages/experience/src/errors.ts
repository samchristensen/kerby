// Domain errors for the experience library (ADR 0026).

/** @public No lesson exists with that id (or the id is not a UUID). */
export class LessonNotFoundError extends Error {
  override name = "LessonNotFoundError";
}

/** @public A lesson cannot be written without at least one supporting evidence reference (ADR 0026). */
export class EvidenceRequiredError extends Error {
  override name = "EvidenceRequiredError";
}

/** @public The tenant already holds `MAX_LESSONS` active lessons (ADR 0026). */
export class LessonLimitError extends Error {
  override name = "LessonLimitError";
}

/** @public A retired lesson is read-only and cannot be accepted, edited, or superseded (Plan 0008 E3). */
export class LessonRetiredError extends Error {
  override name = "LessonRetiredError";
}

/** @public A lesson field failed boundary validation (length cap, scope format, confidence range, or conflict). */
export class LessonValidationError extends Error {
  override name = "LessonValidationError";
}
