// Types, limits, and pure value helpers for the experience library (ADR 0026).
import { createHash } from "node:crypto";

/** @public Maximum active (non-retired, non-superseded) lessons per tenant (ADR 0026). */
export const MAX_LESSONS = 500;
/** @public Maximum character length of a lesson's operation text (ADR 0026). */
export const MAX_LESSON_TEXT = 2_000;
/** @public Maximum character length of a lesson's cue text (ADR 0026). */
export const MAX_CUE_TEXT = 500;
/** @public Character budget for the injected experience block, its header and footer included (Plan 0008 E4, ADR 0028). */
export const EXPERIENCE_BUDGET_CHARS = 1_200;
/** @public Cosine similarity threshold above which a cue is flagged as already known (Plan 0008 E3). */
export const ALREADY_KNOWN_SIMILARITY = 0.92;
/** @public Uses before the console shows a lesson's win rate; below it the sample says nothing (Plan 0008 E4). */
export const MIN_EFFECT_USES = 10;
/** @public Reflections one finished turn may spawn in the background: the curator writes at most one entry (Plan 0008 E5). */
export const MAX_REFLECTIONS_PER_TURN = 1;
/** @public A live lesson with no application for this many days is stale in the effect view (Plan 0008 E5). */
export const STALE_LESSON_DAYS = 30;
/** @public The window injection characters are measured over (Plan 0008 E5). */
export const INJECTION_WINDOW_DAYS = 30;
/** @public Conversations one ablation replays at most (Plan 0008 E5). */
export const MAX_ABLATION_CONVERSATIONS = 10;

/** @public A probe's comparison of a turn replayed without and with one lesson (Plan 0008 E5). */
export const PROBE_VERDICTS = ["better", "same", "worse", "confounded"] as const;
/** @public A probe's comparison verdict (Plan 0008 E5). */
export type ProbeVerdict = (typeof PROBE_VERDICTS)[number];

/** @public Lesson kinds, shared with contracts and reflection in E2–E3 (ADR 0026). */
export const LESSON_KINDS = ["fact", "procedure", "invariant", "preference"] as const;
/** @public Lesson kind (ADR 0026). */
export type LessonKind = (typeof LESSON_KINDS)[number];

/** @public Components an AgentRun and its guardrails can change (ADR 0026). */
export const LESSON_COMPONENTS = ["system", "guardrails", "tools", "memory", "retrieval"] as const;
/** @public Lesson component (ADR 0026). */
export type LessonComponent = (typeof LESSON_COMPONENTS)[number];

/** @public Lifecycle status of a lesson (ADR 0026). */
export const LESSON_STATUSES = ["proposed", "live", "retired"] as const;
/** @public Lesson status (ADR 0026). */
export type LessonStatus = (typeof LESSON_STATUSES)[number];

/** @public Calibrated verdict from JudgmentProvider (ADR 0026). */
export const LESSON_VERDICTS = ["helped", "hurt", "no_observed_effect", "confounded"] as const;
/** @public Lesson verdict (ADR 0026). */
export type LessonVerdict = (typeof LESSON_VERDICTS)[number];

/** @public Supporting observation kinds (ADR 0026). */
export const EVIDENCE_KINDS = ["adopted", "contrast", "application"] as const;
/** @public Evidence kind (ADR 0026). */
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** @public Reflection attempt outcomes (ADR 0026). */
export const REFLECTION_OUTCOMES = ["entry", "no_entry"] as const;
/** @public Reflection outcome (ADR 0026). */
export type ReflectionOutcome = (typeof REFLECTION_OUTCOMES)[number];

/** @public Injection modes for `experience_settings` (Plan 0008 E4). */
export const EXPERIENCE_MODES = ["shadow", "inject"] as const;
/** @public Experience mode (Plan 0008 E4). */
export type ExperienceMode = (typeof EXPERIENCE_MODES)[number];

/** @public Lesson scope: global, a named prompt, or an end user (ADR 0026). */
export type LessonScope = "global" | `prompt:${string}` | `user:${string}`;

/** @public Stored lesson row (ADR 0026). */
export type LessonRecord = {
  id: string;
  kind: LessonKind;
  component: LessonComponent;
  cue: string;
  lesson: string;
  scope: LessonScope;
  status: LessonStatus;
  /** The text's version: 1 at creation, one more per change of kind, component, cue, lesson or scope (ADR 0028). */
  revision: number;
  verdict: LessonVerdict;
  confidence: number;
  uses: number;
  wins: number;
  losses: number;
  supersededBy: string | null;
  embeddingModel: string | null;
  cueKey: string;
  retiredReason: string | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** @public Supporting observation linking a lesson to a conversation turn (ADR 0026). */
export type LessonEvidenceRecord = {
  id: string;
  lessonId: string;
  conversationId: string;
  seq: number;
  kind: EvidenceKind;
  edit: Record<string, unknown> | null;
  createdAt: Date;
};

/** @public A lesson with its supporting evidence references (ADR 0026). */
export type LessonWithEvidence = LessonRecord & {
  evidence: LessonEvidenceRecord[];
};

/** @public Recorded reflection attempt (ADR 0026). */
export type ReflectionRecord = {
  id: string;
  conversationId: string;
  seq: number;
  outcome: ReflectionOutcome;
  lessonId: string | null;
  createdAt: Date;
};

/** @public The tenant's single `experience_settings` row (ADR 0026). */
export type ExperienceSettingsRecord = {
  enabled: boolean;
  mode: ExperienceMode;
  curatorModel: string | null;
  embeddingModel: string | null;
  /** The cosine similarity below which a semantic match is not offered (ADR 0028). */
  minSimilarity: number;
  updatedAt: Date | null;
};

/** Maximum length of the identifier part of a `prompt:<name>` or `user:<id>` scope. */
const MAX_SCOPE_TARGET = 256;

/**
 * @public True when `value` is a valid `LessonScope`: `"global"`, `"prompt:<name>"`, or `"user:<externalUserId>"`
 * with a non-empty, trimmed target containing no control characters.
 */
export function isLessonScope(value: string): value is LessonScope {
  if (value === "global") return true;
  const prefix = value.startsWith("prompt:") ? "prompt:" : value.startsWith("user:") ? "user:" : "";
  if (!prefix) return false;
  const target = value.slice(prefix.length);
  if (target.length === 0 || target.length > MAX_SCOPE_TARGET) return false;
  if (target.trim() !== target) return false;
  return !/[\r\n\t\0]/.test(target);
}

/**
 * @public Every scope that applies to a conversation: always `"global"`, plus `"prompt:<name>"` and
 * `"user:<externalUserId>"` when present (Plan 0008 E4).
 */
export function scopesForConversation(input: {
  promptName?: string | null;
  externalUserId?: string | null;
}): LessonScope[] {
  const scopes: LessonScope[] = ["global"];
  if (input.promptName) {
    const promptScope = `prompt:${input.promptName}`;
    if (isLessonScope(promptScope)) scopes.push(promptScope);
  }
  if (input.externalUserId) {
    const userScope = `user:${input.externalUserId}`;
    if (isLessonScope(userScope)) scopes.push(userScope);
  }
  return scopes;
}

/**
 * @public Deterministic normalized key for a cue: NFKC-normalized, lowercased, whitespace-collapsed, SHA-256 hex.
 * Identical cues modulo case and spacing share one key in `lessons_active_cue_idx`.
 */
export function cueKey(cue: string): string {
  const normalized = cue.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  return createHash("sha256").update(normalized).digest("hex");
}

/** `[1,2,3]`, pgvector's text form, after checking every element is a finite number (`halfvec` refuses the rest). */
export function vectorLiteral(vector: readonly number[]): string {
  if (vector.length === 0) throw new RangeError("an embedding has at least one dimension");
  for (const value of vector) {
    if (!Number.isFinite(value)) {
      throw new RangeError(
        `an embedding holds only finite numbers, not ${value}: the provider returned a broken vector`,
      );
    }
  }
  return `[${vector.join(",")}]`;
}
