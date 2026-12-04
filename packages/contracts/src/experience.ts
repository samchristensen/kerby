// The experience library (ADR 0026): lessons a person reviews in the console. The tenant-facing shapes of
// `GET|PATCH /v1/experience/lessons`, the accept/reject/retire actions, and `POST /v1/experience/reflect`.
import { z } from "zod";

/** Lesson kinds: the type system that keeps a lesson from being raw trajectory memory (ADR 0026). */
export const LessonKindSchema = z.enum(["fact", "procedure", "invariant", "preference"]);
export type LessonKind = z.infer<typeof LessonKindSchema>;

/** What a lesson changes in an `AgentRun`: only the parts a run and its guardrails can (ADR 0026). */
export const LessonComponentSchema = z.enum([
  "system",
  "guardrails",
  "tools",
  "memory",
  "retrieval",
]);
export type LessonComponent = z.infer<typeof LessonComponentSchema>;

/** @public A lesson's lifecycle: a proposal waits for a person, a live lesson is retrievable, a retired one is kept but dead. */
export const LessonStatusSchema = z.enum(["proposed", "live", "retired"]);
/** @public A lesson's lifecycle status. */
export type LessonStatus = z.infer<typeof LessonStatusSchema>;

/** @public The calibrated verdict a reflection records; `confounded` is expected when one rollout is all the evidence. */
export const LessonVerdictSchema = z.enum(["helped", "hurt", "no_observed_effect", "confounded"]);
/** @public A lesson's calibrated verdict. */
export type LessonVerdict = z.infer<typeof LessonVerdictSchema>;

/** @public How an observation supports a lesson (ADR 0026). */
export const EvidenceKindSchema = z.enum(["adopted", "contrast", "application"]);
/** @public How one observation supports a lesson. */
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

/** @public How a tenant applies the live lessons: `shadow` records what would be injected, `inject` appends them (Plan 0008 E4). */
export const ExperienceModeSchema = z.enum(["shadow", "inject"]);
/** @public Experience injection mode. */
export type ExperienceMode = z.infer<typeof ExperienceModeSchema>;

/** @public Why a person refused a proposal; the rejection keeps the reason beside the retired row. */
export const RejectLessonReasonSchema = z.enum([
  "too_generic",
  "too_specific",
  "wrong_component",
  "not_true",
  "already_known",
  "not_worth_it",
]);
/** @public Why a person refused a proposal. */
export type RejectLessonReason = z.infer<typeof RejectLessonReasonSchema>;

/** Why a lesson failed the specificity check, as the accept route reports it (Plan 0008 E3). */
export const LessonLintProblemSchema = z.object({
  code: z.enum([
    "empty",
    "too_long",
    "invalid_scope",
    "too_specific",
    "too_generic",
    "already_known",
  ]),
  field: z.enum(["cue", "lesson", "scope"]),
  message: z.string(),
  /** Set when `code` is `already_known`: the live lesson whose cue is too close. */
  existingLessonId: z.uuid().optional(),
  similarity: z.number().min(-1).max(1).optional(),
});
/** @public One problem the accept-time specificity check found. */
export type LessonLintProblem = z.infer<typeof LessonLintProblemSchema>;

/** Text caps are the store's (packages/experience); a client is refused at the same boundary. */
export const MAX_LESSON_CUE = 500;
export const MAX_LESSON_TEXT = 2_000;
/** @public Lessons one page of the review inbox holds: 1 to 100. */
export const MAX_LESSONS_PER_PAGE = 100;
/** @public Conversations one ablation replays at most (Plan 0008 E5). */
export const MAX_ABLATION_CONVERSATIONS = 10;

const Timestamp = z.iso.datetime();

/**
 * A scope names where a lesson applies: every conversation in the workspace, one prompt's domain, or one end user.
 * The store parses the same three shapes (packages/experience/types.ts).
 */
export const LessonScopeSchema = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (value) =>
      value === "global" ||
      ((value.startsWith("prompt:")
        ? value.length > 7
        : value.startsWith("user:") && value.length > 5) &&
        value.slice(value.indexOf(":") + 1).trim() === value.slice(value.indexOf(":") + 1) &&
        !/[\r\n\t\0]/.test(value)),
    'scope must be "global", "prompt:<name>", or "user:<externalUserId>"',
  );
/** @public Where a lesson applies. */
export type LessonScope = z.infer<typeof LessonScopeSchema>;

/** @public One supporting observation, by reference: no message text is copied into the library (ADR 0026). */
export const LessonEvidenceSchema = z.object({
  id: z.uuid(),
  conversationId: z.uuid(),
  seq: z.number().int().positive(),
  kind: EvidenceKindSchema,
  /** The edit a contrast compares, when the reflection recorded one. */
  edit: z.record(z.string(), z.unknown()).nullable(),
  createdAt: Timestamp,
});
export type LessonEvidence = z.infer<typeof LessonEvidenceSchema>;

/** A lesson as the console's case file reads it, with every observation that supports it. */
export const LessonSchema = z.object({
  id: z.uuid(),
  kind: LessonKindSchema,
  component: LessonComponentSchema,
  /** The shape of the situation: the retrieval key. */
  cue: z.string().min(1).max(MAX_LESSON_CUE),
  /** The checkable operation, naming its component. */
  lesson: z.string().min(1).max(MAX_LESSON_TEXT),
  scope: LessonScopeSchema,
  status: LessonStatusSchema,
  verdict: LessonVerdictSchema,
  confidence: z.number().min(0).max(1),
  uses: z.number().int().nonnegative(),
  wins: z.number().int().nonnegative(),
  losses: z.number().int().nonnegative(),
  /** The replacement that contradicted this lesson; both rows are kept. */
  supersededBy: z.uuid().nullable(),
  /** Why a person retired it; null when no reason was given. */
  retiredReason: z.string().nullable(),
  lastUsedAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  evidence: z.array(LessonEvidenceSchema),
});
export type Lesson = z.infer<typeof LessonSchema>;

/** @public A row in the review inbox or library: everything but the evidence, which the case file loads. */
export const LessonSummarySchema = LessonSchema.omit({ evidence: true });
export type LessonSummary = z.infer<typeof LessonSummarySchema>;

/** @public The badge counts: proposals waiting, live lessons, and retired ones (superseded rows are history, not tabs). */
export const LessonCountsSchema = z.object({
  pending: z.number().int().nonnegative(),
  live: z.number().int().nonnegative(),
  retired: z.number().int().nonnegative(),
});
export type LessonCounts = z.infer<typeof LessonCountsSchema>;

/**
 * `GET /v1/experience/lessons`: the review inbox, library or retired shelf, most recently updated first. `q` matches
 * the cue or the lesson's words. `cursor` is a previous page's `nextCursor`.
 */
export const ListLessonsQuerySchema = z.object({
  status: LessonStatusSchema.optional(),
  kind: LessonKindSchema.optional(),
  component: LessonComponentSchema.optional(),
  scope: z.string().min(1).max(300).optional(),
  q: z.string().trim().max(200).optional(),
  cursor: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LESSONS_PER_PAGE).default(50),
});
export type ListLessonsQuery = z.infer<typeof ListLessonsQuerySchema>;

export const ListLessonsResponseSchema = z.object({
  lessons: z.array(LessonSummarySchema),
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: z.string().nullable(),
  counts: LessonCountsSchema,
});
export type ListLessonsResponse = z.infer<typeof ListLessonsResponseSchema>;

/** `PATCH /v1/experience/lessons/:id`: the fields a person may correct; status changes go through accept/reject/retire. */
export const UpdateLessonRequestSchema = z
  .strictObject({
    kind: LessonKindSchema,
    component: LessonComponentSchema,
    cue: z.string().trim().min(1).max(MAX_LESSON_CUE),
    lesson: z.string().trim().min(1).max(MAX_LESSON_TEXT),
    scope: LessonScopeSchema,
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, "name at least one field to change");
export type UpdateLessonRequest = z.infer<typeof UpdateLessonRequestSchema>;

/** `POST /v1/experience/lessons/:id/reject`: the reason is kept beside the retired row. */
export const RejectLessonRequestSchema = z.strictObject({
  reason: RejectLessonReasonSchema,
});
export type RejectLessonRequest = z.infer<typeof RejectLessonRequestSchema>;

/** `POST /v1/experience/reflect`: the turn is named by its user message. */
export const ReflectRequestSchema = z.strictObject({
  conversationId: z.uuid(),
  seq: z.number().int().positive(),
});
export type ReflectRequest = z.infer<typeof ReflectRequestSchema>;

/**
 * The tenant's experience settings: off until a person turns it on, and then either shadow (log what would be injected)
 * or inject (Plan 0008 E4).
 */
export const ExperienceSettingsSchema = z.object({
  enabled: z.boolean(),
  mode: ExperienceModeSchema,
  /** The curator model a reflection uses; null: the conversation's own model. */
  curatorModel: z.string().nullable(),
  /** The model lesson cues are embedded with; null: keyword-only matching. */
  embeddingModel: z.string().nullable(),
  /** The cosine similarity below which a semantic match is not offered (ADR 0028). */
  minSimilarity: z.number(),
  updatedAt: Timestamp.nullable(),
});
export type ExperienceSettings = z.infer<typeof ExperienceSettingsSchema>;

/**
 * `PUT /v1/experience/settings`: a person turns injection on or off, chooses shadow or inject, and sets the similarity
 * floor.
 */
export const UpdateExperienceSettingsRequestSchema = z
  .strictObject({
    enabled: z.boolean(),
    mode: ExperienceModeSchema,
    minSimilarity: z.number().min(-1).max(1),
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, "name at least one field to change");
export type UpdateExperienceSettingsRequest = z.infer<typeof UpdateExperienceSettingsRequestSchema>;

/** `GET /v1/experience/preview?conversationId=...`: what the next turn of this conversation would see. */
export const ExperiencePreviewQuerySchema = z.object({
  conversationId: z.uuid(),
});
export type ExperiencePreviewQuery = z.infer<typeof ExperiencePreviewQuerySchema>;

/** One lesson line in the preview block, with the id the console links to. */
const ExperiencePreviewLessonSchema = z.object({
  id: z.uuid(),
  line: z.string(),
});

/** @public The exact block a turn would receive, whether or not injection is enabled now (Plan 0008 E4). */
export const ExperiencePreviewSchema = z.object({
  conversationId: z.uuid(),
  /** The user message the preview is for: the conversation's newest, the one the next turn answers. */
  seq: z.number().int().positive(),
  enabled: z.boolean(),
  mode: ExperienceModeSchema,
  /** The block's character count: what the budget bounds. */
  characters: z.number().int().nonnegative(),
  block: z.string(),
  lessons: z.array(ExperiencePreviewLessonSchema),
});
export type ExperiencePreview = z.infer<typeof ExperiencePreviewSchema>;

/** A rate that has no sample yet is null, never zero: no data is not a measurement (Plan 0008 E5). */
const RateSchema = z.number().min(0).max(1).nullable();

/** @public `GET /v1/experience/effect`: the library's measured effect (Plan 0008 E5). */
export const ExperienceEffectSchema = z.object({
  admission: z.object({
    /** Every reflection attempt, `no_entry` included. */
    total: z.number().int().nonnegative(),
    entries: z.number().int().nonnegative(),
    noEntries: z.number().int().nonnegative(),
    /** Entries divided by attempts; null before the first reflection. */
    rate: RateSchema,
  }),
  confounding: z.object({
    /** Proposed and live lessons, superseded rows excluded. */
    lessons: z.number().int().nonnegative(),
    confounded: z.number().int().nonnegative(),
    share: RateSchema,
  }),
  injection: z.object({
    /** Turns with injection on in the window, whether or not anything matched. */
    turns: z.number().int().nonnegative(),
    /** Turns whose block held at least one lesson line. */
    injectedTurns: z.number().int().nonnegative(),
    characters: z.number().int().nonnegative(),
    /** Characters divided by turns; null with no turn. */
    averagePerTurn: z.number().int().nonnegative().nullable(),
    /** The per-turn block budget the average is read against. */
    budget: z.number().int().positive(),
    days: z.number().int().positive(),
  }),
  /** Live lessons with no application in `staleDays`. */
  stale: z.array(LessonSummarySchema),
  /** A contradiction whose replacement is still a proposal: a person has not decided it. */
  contradictions: z.array(
    z.object({ superseded: LessonSummarySchema, replacement: LessonSummarySchema }),
  ),
  staleDays: z.number().int().positive(),
});
export type ExperienceEffect = z.infer<typeof ExperienceEffectSchema>;

/** @public `POST /v1/experience/lessons/:id/probe`: replay one turn without and with the lesson. */
export const ProbeLessonRequestSchema = z.strictObject({
  conversationId: z.uuid(),
  seq: z.number().int().positive(),
});
export type ProbeLessonRequest = z.infer<typeof ProbeLessonRequestSchema>;

/** @public A probe's comparison of the two answers (Plan 0008 E5). */
export const ProbeVerdictSchema = z.enum(["better", "same", "worse", "confounded"]);

const ProbeIdentitySchema = z.object({
  id: z.string(),
  lessonId: z.uuid(),
  conversationId: z.uuid(),
  seq: z.number().int().positive(),
  createdAt: Timestamp,
});

/** @public `GET /v1/experience/probes/:id`: a probe's state and, once done, what it found. */
export const ExperienceProbeSchema = z.discriminatedUnion("status", [
  ProbeIdentitySchema.extend({ status: z.enum(["pending", "running"]) }),
  ProbeIdentitySchema.extend({
    status: z.literal("completed"),
    /** `skipped` when the turn used a tool that is not read-only, or its tool is no longer offered. */
    outcome: z.enum(["probed", "skipped"]),
    verdict: ProbeVerdictSchema.nullable(),
    evidenceId: z.uuid().nullable(),
    /** Why a turn was not replayed; null when it was. */
    reason: z.string().nullable(),
  }),
  ProbeIdentitySchema.extend({ status: z.literal("failed"), error: z.string() }),
]);
export type ExperienceProbe = z.infer<typeof ExperienceProbeSchema>;

/** @public `POST /v1/experience/lessons/:id/ablation`: replay recent conversations with the lesson off and on. */
export const AblationRequestSchema = z.strictObject({
  conversationIds: z
    .array(z.uuid())
    .min(1)
    .max(MAX_ABLATION_CONVERSATIONS)
    .refine((ids) => new Set(ids).size === ids.length, "name each conversation once"),
});
export type AblationRequest = z.infer<typeof AblationRequestSchema>;

const AblationIdentitySchema = z.object({
  id: z.string(),
  lessonId: z.uuid(),
  createdAt: Timestamp,
});

/** @public One conversation's share of an ablation; `verdict` is null when the turn was not replayed. */
const AblationTurnSchema = z.object({
  conversationId: z.uuid(),
  /** The turn replayed; null when the conversation has no turn. */
  seq: z.number().int().positive().nullable(),
  verdict: ProbeVerdictSchema.nullable(),
  reason: z.string().nullable(),
});

/** @public `GET /v1/experience/ablations/:id`: a whole ablation and its sample size (Plan 0008 E5). */
export const ExperienceAblationSchema = z.discriminatedUnion("status", [
  AblationIdentitySchema.extend({ status: z.enum(["pending", "running"]) }),
  AblationIdentitySchema.extend({
    status: z.literal("completed"),
    /** Conversations with a comparable pair; the sample size the delta rests on. */
    samples: z.number().int().nonnegative(),
    better: z.number().int().nonnegative(),
    same: z.number().int().nonnegative(),
    worse: z.number().int().nonnegative(),
    confounded: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    /** (better - worse) / samples, in [-1, 1]; null with no sample. */
    delta: z.number().min(-1).max(1).nullable(),
    turns: z.array(AblationTurnSchema),
  }),
  AblationIdentitySchema.extend({ status: z.literal("failed"), error: z.string() }),
]);
export type ExperienceAblation = z.infer<typeof ExperienceAblationSchema>;
