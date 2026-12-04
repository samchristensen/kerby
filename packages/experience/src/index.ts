// The experience library (ADR 0026): tenant tables, repository, specificity lint, and scoped retrieval.
import { join } from "node:path";

/** The experience tables' migrations; `tenantMigrationDirs` (packages/conversations) applies them after search. */
export const experienceMigrationsDir = join(import.meta.dirname, "..", "migrations", "tenant");

/** @public Domain errors for callers in worker and api (Plan 0008 E2–E4). */
export {
  EvidenceRequiredError,
  LessonLimitError,
  LessonNotFoundError,
  LessonRetiredError,
  LessonValidationError,
} from "./errors.ts";
/** @public Specificity lint for console edit form and server-side accept (Plan 0008 E3). */
export {
  type LintLessonInput,
  type LintProblem,
  type LintProblemCode,
  lintLesson,
} from "./lint.ts";
/** @public The curator's prompt and reply parser for a reflection task (Plan 0008 E2). */
export {
  CURATOR_SYSTEM_PROMPT,
  type CuratorEntry,
  CuratorReplyError,
  MAX_EVIDENCE_TEXT,
  parseCuratorReply,
} from "./prompt.ts";
/** @public Scoped retrieval and formatting for turn injection and console preview (Plan 0008 E3–E4). */
export {
  findNearestLiveLesson,
  formatLessonLine,
  formatLessonsBlock,
  type MatchedLesson,
  type MatchLessonsQuery,
  matchLessons,
} from "./query.ts";
/** @public Lesson, evidence, reflection, and settings persistence for worker and api (Plan 0008 E2–E4). */
export {
  acceptLesson,
  addEvidence,
  countLessons,
  type EvidenceInput,
  findLessonByCue,
  findNearestLiveLessonTo,
  getLesson,
  getReflection,
  type LessonCounts,
  type LessonsPage,
  type ListLessonsFilter,
  type ListLessonsPageFilter,
  listEvidence,
  listLessons,
  listLessonsPage,
  readExperienceSettings,
  recordLessonEffect,
  recordLessonUses,
  recordReflection,
  retireLesson,
  supersedeLesson,
  type UpdateExperienceSettingsInput,
  type UpdateLessonInput,
  type UpsertLessonInput,
  updateExperienceSettings,
  updateLesson,
  upsertLesson,
} from "./repo.ts";
/** @public Lesson types, enum value lists, limits, and pure helpers for E2–E4 callers (ADR 0026). */
export {
  ALREADY_KNOWN_SIMILARITY,
  cueKey,
  EVIDENCE_KINDS,
  type EvidenceKind,
  EXPERIENCE_BUDGET_CHARS,
  EXPERIENCE_MODES,
  type ExperienceMode,
  type ExperienceSettingsRecord,
  isLessonScope,
  LESSON_COMPONENTS,
  LESSON_KINDS,
  LESSON_STATUSES,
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
  MIN_EFFECT_USES,
  REFLECTION_OUTCOMES,
  type ReflectionOutcome,
  type ReflectionRecord,
  scopesForConversation,
} from "./types.ts";
