import { describe, expect, it } from "vitest";
import {
  CheckResultSchema,
  CheckSchema,
  CreateEvalCaseRequestSchema,
  CreateEvalSuiteRequestSchema,
  EvalCaseSchema,
  EvalImportResultSchema,
  EvalInputSchema,
  EvalRunWithResultsSchema,
  EvalSettingsSchema,
  EvalSuiteFileSchema,
  EvalSuiteWithCasesSchema,
  MAX_EVAL_CHECKS_PER_CASE,
  MAX_EVAL_REGEX_CHARS,
  SEMANTIC_LEVELS,
  StartEvalRunRequestSchema,
  UpdateEvalCaseRequestSchema,
  UpdateEvalSettingsRequestSchema,
  UpdateEvalSuiteRequestSchema,
} from "./index.ts";

const ID = "0b6c1f7e-2a4d-4e8b-9c3a-5d7e9f1a2b3c";
const AT = "2026-12-04T10:00:00.000Z";

describe("eval checks", () => {
  it("parses each kind of check with its defaults", () => {
    expect(CheckSchema.parse({ kind: "text", op: "contains", value: "Vikings" })).toEqual({
      kind: "text",
      op: "contains",
      value: "Vikings",
      caseSensitive: false,
    });
    expect(CheckSchema.parse({ kind: "tool", op: "max_calls", count: 2 })).toEqual({
      kind: "tool",
      op: "max_calls",
      count: 2,
    });
    expect(CheckSchema.parse({ kind: "outcome" })).toEqual({ kind: "outcome", in: ["completed"] });
    expect(CheckSchema.parse({ kind: "semantic", expected: "The Minnesota Vikings" })).toEqual({
      kind: "semantic",
      expected: "The Minnesota Vikings",
      pass: 3,
    });
    expect(SEMANTIC_LEVELS).toHaveLength(9);
  });

  it("refuses a regex past its cap, an unknown op, a level outside −4…4, and an outcome that is not one", () => {
    const long = "a".repeat(MAX_EVAL_REGEX_CHARS + 1);
    expect(CheckSchema.safeParse({ kind: "text", op: "regex", value: long }).success).toBe(false);
    expect(CheckSchema.safeParse({ kind: "text", op: "contains", value: long }).success).toBe(true);
    expect(CheckSchema.safeParse({ kind: "tool", op: "called_twice", name: "x" }).success).toBe(
      false,
    );
    expect(CheckSchema.safeParse({ kind: "semantic", expected: "x", pass: 5 }).success).toBe(false);
    expect(CheckSchema.safeParse({ kind: "outcome", in: ["done"] }).success).toBe(false);
  });

  it("needs a case to end on a user message, and caps its checks", () => {
    expect(
      EvalInputSchema.safeParse({ messages: [{ role: "assistant", text: "hi" }] }).success,
    ).toBe(false);
    const checks = Array.from({ length: MAX_EVAL_CHECKS_PER_CASE + 1 }, () => ({
      kind: "outcome",
    }));
    const request = {
      name: "too many",
      input: { messages: [{ role: "user", text: "hi" }] },
      checks,
    };
    expect(CreateEvalCaseRequestSchema.safeParse(request).success).toBe(false);
    expect(CreateEvalCaseRequestSchema.parse({ ...request, checks: [] }).input.variables).toEqual(
      {},
    );
    expect(UpdateEvalCaseRequestSchema.safeParse({}).success).toBe(false);
  });
});

describe("eval requests and resources", () => {
  it("parses suites, runs, settings and an import's report", () => {
    expect(
      CreateEvalSuiteRequestSchema.safeParse({ prompt: "support", name: "smoke" }).success,
    ).toBe(true);
    expect(UpdateEvalSuiteRequestSchema.safeParse({ name: "" }).success).toBe(false);
    expect(StartEvalRunRequestSchema.safeParse({ target: { draft: true } }).success).toBe(true);
    expect(StartEvalRunRequestSchema.safeParse({ target: { label: "production" } }).success).toBe(
      true,
    );
    expect(StartEvalRunRequestSchema.safeParse({ target: { draft: false } }).success).toBe(false);
    expect(UpdateEvalSettingsRequestSchema.safeParse({ graderModel: "" }).success).toBe(false);
    expect(
      EvalSettingsSchema.parse({ graderModel: "typesafe/jev-latest", updatedAt: null }),
    ).toEqual({ graderModel: "typesafe/jev-latest", updatedAt: null });

    const evalCase = EvalCaseSchema.parse({
      id: ID,
      suiteId: ID,
      name: "nfl",
      input: { messages: [{ role: "user", text: "Which NFL team plays in Minnesota?" }] },
      source: null,
      createdAt: AT,
      updatedAt: AT,
    });
    const suite = {
      id: ID,
      prompt: "support",
      name: "smoke",
      caseCount: 1,
      createdAt: AT,
      updatedAt: AT,
    };
    expect(EvalSuiteWithCasesSchema.parse({ ...suite, cases: [evalCase] }).cases).toHaveLength(1);
    expect(
      EvalImportResultSchema.parse({ suite, added: ["nfl"], changed: [], removed: [] }).added,
    ).toEqual(["nfl"]);

    const check = { kind: "semantic", expected: "The Vikings", pass: 3 } as const;
    const result = CheckResultSchema.parse({
      check,
      passed: true,
      reason: "level 4 (pass at 3)",
      semantic: {
        score: 3.8,
        level: 4,
        confidence: 0.9,
        distribution: [0, 0, 0, 0, 0, 0, 0, 0.2, 0.8],
      },
    });
    const run = EvalRunWithResultsSchema.parse({
      id: ID,
      suiteId: ID,
      target: { name: "support", draft: 3 },
      status: "completed",
      total: 1,
      passed: 1,
      failed: 0,
      errored: 0,
      error: null,
      createdBy: "user:1",
      createdAt: AT,
      finishedAt: AT,
      results: [
        {
          caseId: ID,
          caseName: "nfl",
          conversationId: ID,
          seq: 1,
          outcome: "passed",
          checks: [result],
          error: null,
          createdAt: AT,
        },
      ],
    });
    expect(run.results[0]?.checks[0]?.semantic?.level).toBe(4);
  });

  it("reads a suite file of version 1 only, with unique case names", () => {
    const file = {
      version: 1,
      prompt: "support",
      suite: "smoke",
      cases: [{ name: "nfl", input: { messages: [{ role: "user", text: "hi" }] } }],
    };
    expect(EvalSuiteFileSchema.parse(file).cases[0]?.checks).toEqual([]);
    expect(EvalSuiteFileSchema.safeParse({ ...file, version: 2 }).success).toBe(false);
    expect(
      EvalSuiteFileSchema.safeParse({ ...file, cases: [...file.cases, ...file.cases] }).success,
    ).toBe(false);
  });
});
