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

/**
 * @public The lesson is not in the state the change needs: only a proposal is accepted or rejected, only a live lesson
 * retired, a retired lesson is read-only, and an accept of a revision that changed since it was read is refused (ADR 0028).
 */
export class LessonStateError extends Error {
  override name = "LessonStateError";
}

/** @public A lesson field failed boundary validation (length cap, scope format, confidence range, or conflict). */
export class LessonValidationError extends Error {
  override name = "LessonValidationError";
}
