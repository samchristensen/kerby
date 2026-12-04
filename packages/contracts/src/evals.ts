// Evals (ADR 0027): suites of test cases kept next to a chat prompt, each case a real turn whose answer is checked.
// The shapes the api, the SDK, the console and the YAML file share; a check is parsed here, at the boundary, so the
// worker only ever sees one that can run.
import { z } from "zod";
import { PromptLabelSchema, PromptNameSchema, PromptVariableValuesSchema } from "./prompt-ref.ts";

/** At most this many suites per chat prompt. */
export const MAX_EVAL_SUITES_PER_PROMPT = 100;
/** At most this many cases per suite. */
export const MAX_EVAL_CASES_PER_SUITE = 200;
/** At most this many checks per case. */
export const MAX_EVAL_CHECKS_PER_CASE = 50;
/** A case's input, fixtures and checks together, as stored. */
export const MAX_EVAL_CASE_BYTES = 64 * 1024;
/** A regex runs in Kerby's process on a linear-time engine; its pattern is bounded too. */
export const MAX_EVAL_REGEX_CHARS = 1000;
/** Earlier turns a case may seed before its user message. */
const MAX_EVAL_MESSAGES = 50;
const MAX_TEXT = 32_000;

const ModelId = z.string().min(1).max(200);
const VersionNumber = z.number().int().min(1).max(999_999_999);

const EvalNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}]+$/u, "a name has no control characters");

/** A tool as the model saw it: `<server>__<tool>`. */
const ToolNameSchema = z.string().min(1).max(200);

/** One earlier message of a case, or its last one, the user message that starts the turn under test. */
const EvalMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string().min(1).max(MAX_TEXT),
});

/** What a case sends: earlier turns (seeded, not run) and then the user message the turn answers; the prompt's variables. */
export const EvalInputSchema = z.object({
  messages: z
    .array(EvalMessageSchema)
    .min(1)
    .max(MAX_EVAL_MESSAGES)
    .refine((messages) => messages.at(-1)?.role === "user", "the last message is the user's"),
  variables: PromptVariableValuesSchema.default({}),
});
export type EvalCaseInput = z.infer<typeof EvalInputSchema>;

/**
 * A canned tool result: a call to `tool` (by name, and with `args` when given: each named field equal as JSON) gets
 * `result` and runs nothing.
 */
const EvalFixtureSchema = z.object({
  tool: ToolNameSchema,
  args: z.record(z.string(), z.unknown()).optional(),
  result: z.object({
    text: z.string().max(MAX_TEXT),
    isError: z.boolean().default(false),
  }),
});

/** The outcomes a turn ends with: `refused` is a turn the provider refused (a `failed` turn whose reason is that). */
const EvalTurnOutcomeSchema = z.enum(["completed", "failed", "refused", "blocked"]);
export type EvalTurnOutcome = z.infer<typeof EvalTurnOutcomeSchema>;

const TextCheckSchema = z
  .object({
    kind: z.literal("text"),
    op: z.enum(["contains", "not_contains", "equals", "regex"]),
    value: z.string().min(1).max(MAX_TEXT),
    caseSensitive: z.boolean().default(false),
  })
  .refine(
    (check) => check.op !== "regex" || check.value.length <= MAX_EVAL_REGEX_CHARS,
    `a regex pattern is at most ${MAX_EVAL_REGEX_CHARS} characters`,
  );

const ToolCheckSchema = z.discriminatedUnion("op", [
  z.object({
    kind: z.literal("tool"),
    op: z.literal("called"),
    name: ToolNameSchema,
    /** Each named field must equal the call's, as JSON; other fields are not compared. */
    args: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({ kind: z.literal("tool"), op: z.literal("not_called"), name: ToolNameSchema }),
  z.object({
    kind: z.literal("tool"),
    op: z.literal("max_calls"),
    /** Calls of this tool; without one, every tool call of the turn. */
    name: ToolNameSchema.optional(),
    count: z.number().int().min(0).max(1000),
  }),
]);

const OutcomeCheckSchema = z.object({
  kind: z.literal("outcome"),
  in: z.array(EvalTurnOutcomeSchema).min(1).default(["completed"]),
});

/** The nine ordered levels of a semantic check, −4 to 4 (ADR 0027). */
export const SEMANTIC_LEVELS = [
  "-4: states a different answer",
  "-3: mostly wrong",
  "-2: wrong but about the right subject",
  "-1: leans toward or hedges between wrong answers",
  "0: does not answer, or unrelated",
  "1: points toward the expected answer without stating it",
  "2: partly right: the expected answer among wrong ones, or missing a key part",
  "3: right, with minor omissions or extra claims",
  "4: states the expected answer in full",
] as const;

const SemanticCheckSchema = z.object({
  kind: z.literal("semantic"),
  /** The answer a person expects, in their words: compared for correctness, not wording. */
  expected: z.string().min(1).max(MAX_TEXT),
  /** The lowest level that passes. */
  pass: z.number().int().min(-4).max(4).default(3),
  /** The grader for this check; without one, the suite's `eval_settings.grader_model`. */
  model: ModelId.optional(),
});

/** One expectation of a case: text, tool calls, the outcome, or a judged comparison with the expected answer. */
export const CheckSchema = z.union([
  TextCheckSchema,
  ToolCheckSchema,
  OutcomeCheckSchema,
  SemanticCheckSchema,
]);
/** @public The worker and the api read it (plan 0009 E3, E5). */
export type Check = z.infer<typeof CheckSchema>;

const ChecksSchema = z.array(CheckSchema).max(MAX_EVAL_CHECKS_PER_CASE);

/** A case as written: by people, by a file, or saved from a chat's turn. */
const EvalCaseBodySchema = z.object({
  name: EvalNameSchema,
  input: EvalInputSchema,
  fixtures: z.array(EvalFixtureSchema).max(100).default([]),
  checks: ChecksSchema.default([]),
});
export type EvalCaseBody = z.infer<typeof EvalCaseBodySchema>;

/** `POST /v1/evals/suites/:id/cases`; `source` when it was saved from a chat's turn. */
export const CreateEvalCaseRequestSchema = EvalCaseBodySchema.extend({
  source: z.object({ conversationId: z.uuid(), seq: z.number().int().positive() }).optional(),
});
/** @public The worker and the api read it (plan 0009 E3, E5). */
export type CreateEvalCaseRequest = z.infer<typeof CreateEvalCaseRequestSchema>;

/** `PATCH /v1/evals/cases/:id`: any part of a case; at least one. */
export const UpdateEvalCaseRequestSchema = z
  .object({
    name: EvalNameSchema,
    input: EvalInputSchema,
    fixtures: z.array(EvalFixtureSchema).max(100),
    checks: ChecksSchema,
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, "name at least one field to change");
/** @public The worker and the api read it (plan 0009 E3, E5). */
export type UpdateEvalCaseRequest = z.infer<typeof UpdateEvalCaseRequestSchema>;

const Timestamp = z.iso.datetime();

export const EvalCaseSchema = EvalCaseBodySchema.extend({
  id: z.uuid(),
  suiteId: z.uuid(),
  /** The chat turn it was saved from, while that conversation exists. */
  source: z.object({ conversationId: z.uuid(), seq: z.number().int().positive() }).nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type EvalCase = z.infer<typeof EvalCaseSchema>;

/** `POST /v1/evals/suites`. */
export const CreateEvalSuiteRequestSchema = z.object({
  prompt: PromptNameSchema,
  name: EvalNameSchema,
});
/** @public The worker and the api read it (plan 0009 E3, E5). */
export type CreateEvalSuiteRequest = z.infer<typeof CreateEvalSuiteRequestSchema>;

/** `PATCH /v1/evals/suites/:id`. */
export const UpdateEvalSuiteRequestSchema = z.object({ name: EvalNameSchema });
/** @public The worker and the api read it (plan 0009 E3, E5). */
export type UpdateEvalSuiteRequest = z.infer<typeof UpdateEvalSuiteRequestSchema>;

/** What a run was run against, resolved when it started: a published version, or a draft at one revision. */
const EvalTargetSchema = z.union([
  z.object({ name: PromptNameSchema, version: VersionNumber }),
  z.object({ name: PromptNameSchema, draft: z.number().int().nonnegative() }),
]);
export type EvalTarget = z.infer<typeof EvalTargetSchema>;

const EvalRunStatusSchema = z.enum(["pending", "running", "completed", "failed"]);

const EvalRunSchema = z.object({
  id: z.uuid(),
  suiteId: z.uuid(),
  target: EvalTargetSchema,
  status: EvalRunStatusSchema,
  /** Cases in the run, fixed when it started. */
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  errored: z.number().int().nonnegative(),
  /** Why the run itself failed (its target could not be resolved, say); null otherwise. */
  error: z.string().nullable(),
  createdBy: z.string(),
  createdAt: Timestamp,
  finishedAt: Timestamp.nullable(),
  /** The lesson this run measures (ADR 0028); null for an ordinary run. */
  lessonId: z.uuid().nullable().default(null),
  /** For a re-run of the case a lesson was learned from: that case and the outcome it had before. */
  baseline: z
    .object({
      runId: z.uuid(),
      caseName: z.string(),
      outcome: z.enum(["passed", "failed", "errored"]),
    })
    .nullable()
    .default(null),
});
export type EvalRun = z.infer<typeof EvalRunSchema>;

/** A semantic check's judgment, kept whole so a pass or a fail can be explained. */
const SemanticResultSchema = z.object({
  /** The expected position on −4…4 (the probability-weighted level). */
  score: z.number(),
  /** `score` rounded to a level. */
  level: z.number().int().min(-4).max(4),
  confidence: z.number(),
  /** The probability of each level, −4 first. */
  distribution: z.array(z.number()),
});

/** One check's verdict: `passed` true or false, or null when it could not be evaluated (then the case is `errored`). */
export const CheckResultSchema = z.object({
  check: CheckSchema,
  passed: z.boolean().nullable(),
  /** Why: the text that was missing, the calls that were made, the level reached, or what stopped the check. */
  reason: z.string(),
  semantic: SemanticResultSchema.optional(),
});
export type CheckResult = z.infer<typeof CheckResultSchema>;

const EvalOutcomeSchema = z.enum(["passed", "failed", "errored"]);
export type EvalOutcome = z.infer<typeof EvalOutcomeSchema>;

const EvalResultSchema = z.object({
  caseId: z.uuid().nullable(),
  caseName: z.string(),
  /** The `eval` conversation the case ran in: its transcript and trace are any chat's. */
  conversationId: z.uuid().nullable(),
  /** The user message of the turn under test. */
  seq: z.number().int().positive().nullable(),
  outcome: EvalOutcomeSchema,
  checks: z.array(CheckResultSchema),
  error: z.string().nullable(),
  createdAt: Timestamp,
});
export type EvalResult = z.infer<typeof EvalResultSchema>;

/** `GET /v1/evals/runs/:id`: the run and each case's result so far. */
export const EvalRunWithResultsSchema = EvalRunSchema.extend({
  results: z.array(EvalResultSchema),
});
export type EvalRunWithResults = z.infer<typeof EvalRunWithResultsSchema>;

export const EvalSuiteSchema = z.object({
  id: z.uuid(),
  prompt: PromptNameSchema,
  name: z.string(),
  caseCount: z.number().int().nonnegative(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type EvalSuite = z.infer<typeof EvalSuiteSchema>;

/** `GET /v1/evals/suites/:id`: the suite with its cases. */
export const EvalSuiteWithCasesSchema = EvalSuiteSchema.extend({ cases: z.array(EvalCaseSchema) });
export type EvalSuiteWithCases = z.infer<typeof EvalSuiteWithCasesSchema>;

/** `POST /v1/evals/suites/:id/runs`: run against a version, a label (resolved now) or the draft as it is now. */
export const StartEvalRunRequestSchema = z.object({
  target: z.union([
    z.object({ version: VersionNumber }),
    z.object({ label: PromptLabelSchema }),
    z.object({ draft: z.literal(true) }),
  ]),
});
/** @public The worker and the api read it (plan 0009 E3, E5). */
export type StartEvalRunRequest = z.infer<typeof StartEvalRunRequestSchema>;

/** `GET`/`PUT /v1/evals/settings`. */
export const EvalSettingsSchema = z.object({
  /** The model semantic checks are judged by, unless a check names its own. */
  graderModel: ModelId,
  updatedAt: Timestamp.nullable(),
});
export type EvalSettings = z.infer<typeof EvalSettingsSchema>;

export const UpdateEvalSettingsRequestSchema = z.object({ graderModel: ModelId });
/** @public The worker and the api read it (plan 0009 E3, E5). */
export type UpdateEvalSettingsRequest = z.infer<typeof UpdateEvalSettingsRequestSchema>;

/**
 * The file a repository keeps a suite in (`GET .../export`, `POST /v1/evals/suites/import`): no ids, so it diffs
 * cleanly and imports anywhere. Importing replaces the suite's cases by name.
 */
export const EvalSuiteFileSchema = z.object({
  version: z.literal(1),
  prompt: PromptNameSchema,
  suite: EvalNameSchema,
  cases: z
    .array(EvalCaseBodySchema)
    .max(MAX_EVAL_CASES_PER_SUITE)
    .refine(
      (cases) => new Set(cases.map((c) => c.name)).size === cases.length,
      "case names must be unique",
    ),
});
export type EvalSuiteFile = z.infer<typeof EvalSuiteFileSchema>;

/** What an import did, by case name. */
export const EvalImportResultSchema = z.object({
  suite: EvalSuiteSchema,
  added: z.array(z.string()),
  changed: z.array(z.string()),
  removed: z.array(z.string()),
});
export type EvalImportResult = z.infer<typeof EvalImportResultSchema>;
