import { describe, expect, it } from "vitest";
import {
  ALREADY_KNOWN_SIMILARITY,
  cueKey,
  EXPERIENCE_BLOCK_FOOTER,
  EXPERIENCE_BLOCK_HEADER,
  formatExperienceBlock,
  formatLessonLine,
  isLessonScope,
  lintLesson,
  MAX_CUE_TEXT,
  MAX_LESSON_TEXT,
  scopesForConversation,
} from "./index.ts";

describe("lintLesson", () => {
  it("accepts concrete, component-named lessons across every component", () => {
    const valid = [
      {
        component: "tools" as const,
        cue: "When the billing tool returns HTTP 429 during an invoice lookup",
        lesson: "Inform the user of rate limiting instead of retrying the billing/invoice tool.",
      },
      {
        component: "system" as const,
        cue: "When a user asks for a refund outside the standard policy window",
        lesson: "Follow the escalation instructions in the system prompt and collect the reason.",
      },
      {
        component: "guardrails" as const,
        cue: "When a user asks to export another customer's private account data",
        lesson: "Enforce the tenant isolation guardrail and refuse the cross-account export.",
      },
      {
        component: "memory" as const,
        cue: "When a troubleshooting conversation spans multiple failed attempts",
        lesson: "Summarize earlier failures from conversation history before suggesting a fix.",
      },
      {
        component: "retrieval" as const,
        cue: "When searching past support tickets for a specific error message",
        lesson: "Include the exact error code in the retrieval query alongside the service name.",
      },
    ];
    for (const item of valid) {
      expect(lintLesson({ ...item, scope: "global" })).toEqual([]);
    }
  });

  it("flags dates, identifiers, and amounts in a cue as too_specific", () => {
    const lesson = "Call the billing tool with the normalized account key before replying.";
    const specificCues = [
      "On 2026-12-03 when the billing endpoint timed out",
      "On 12/03/2026 when the billing endpoint timed out",
      "When December 3 invoices fail during synchronization",
      "When 3 Dec invoices fail during synchronization",
      "When conversation 550e8400-e29b-41d4-a716-446655440000 fails to sync",
      "When customer cus_9a8b7c6d asks about invoice history",
      "When invoice INV-4829 fails validation on lookup",
      "When ticket #12345 is reopened after billing closes",
      "When account 987654321 hits a lookup timeout",
      "When alice@acme.com asks for a renewal quote",
      "When the renewal quote is $40,000 or higher",
      "When the renewal quote exceeds 40000 USD",
      "When the refund exceeds 500 dollars in one order",
      "When the deal value is €12.5k for an enterprise tier",
    ];
    for (const cue of specificCues) {
      const problems = lintLesson({ component: "tools", cue, lesson });
      expect(
        problems.some((p) => p.code === "too_specific" && p.field === "cue"),
        cue,
      ).toBe(true);
    }
  });

  it("flags generic platitudes and lessons naming no component as too_generic", () => {
    const cue = "When the user asks for current inventory levels";
    expect(
      lintLesson({
        component: "tools",
        cue,
        lesson: "Be careful when calling the inventory tool for stock counts.",
      }),
    ).toContainEqual(expect.objectContaining({ code: "too_generic", field: "lesson" }));

    expect(
      lintLesson({
        component: "tools",
        cue,
        lesson: "Always double check the tool arguments before sending them.",
      }),
    ).toContainEqual(expect.objectContaining({ code: "too_generic", field: "lesson" }));

    expect(
      lintLesson({
        component: "tools",
        cue,
        lesson: "Check the latest stock count before replying to the customer.",
      }),
    ).toContainEqual(expect.objectContaining({ code: "too_generic", field: "lesson" }));

    expect(
      lintLesson({
        component: "tools",
        cue: "Tool errors",
        lesson: "Use tools.",
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "too_generic", field: "cue" }),
        expect.objectContaining({ code: "too_generic", field: "lesson" }),
      ]),
    );
  });

  it("enforces empty checks, length caps, and scope format", () => {
    expect(lintLesson({ component: "system", cue: "   ", lesson: "", scope: "bad:scope" })).toEqual(
      [
        expect.objectContaining({ code: "empty", field: "cue" }),
        expect.objectContaining({ code: "empty", field: "lesson" }),
        expect.objectContaining({ code: "invalid_scope", field: "scope" }),
      ],
    );

    const longProblems = lintLesson({
      component: "tools",
      cue: `${"word ".repeat(110)}end`,
      lesson: `Use the tool ${"carefully ".repeat(210)}end`,
    });
    expect(MAX_CUE_TEXT).toBe(500);
    expect(MAX_LESSON_TEXT).toBe(2_000);
    expect(longProblems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "too_long", field: "cue" }),
        expect.objectContaining({ code: "too_long", field: "lesson" }),
      ]),
    );
  });

  it("flags a cue at or above 0.92 cosine similarity to a live lesson as already_known", () => {
    const base = {
      component: "tools" as const,
      cue: "When the billing tool returns a rate limit error",
      lesson: "Stop retrying the billing tool and explain the temporary limit to the user.",
    };
    const id = crypto.randomUUID();
    expect(
      lintLesson({ ...base, nearestLive: { id, similarity: ALREADY_KNOWN_SIMILARITY - 0.01 } }),
    ).toEqual([]);
    expect(
      lintLesson({ ...base, nearestLive: { id, similarity: ALREADY_KNOWN_SIMILARITY } }),
    ).toEqual([
      expect.objectContaining({
        code: "already_known",
        field: "cue",
        existingLessonId: id,
        similarity: ALREADY_KNOWN_SIMILARITY,
      }),
    ]);
  });
});

describe("value helpers", () => {
  it("normalizes cueKey across case and whitespace", () => {
    expect(cueKey("When a tool times out")).toBe(cueKey("  when   A  tool\ttimes\nout  "));
    expect(cueKey("When a tool times out")).not.toBe(cueKey("When a tool succeeds"));
  });

  it("validates scopes and resolves conversation scopes", () => {
    expect(isLessonScope("global")).toBe(true);
    expect(isLessonScope("prompt:support")).toBe(true);
    expect(isLessonScope("user:alice")).toBe(true);
    expect(isLessonScope("prompt:")).toBe(false);
    expect(isLessonScope("user: alice")).toBe(false);
    expect(isLessonScope("tenant:123")).toBe(false);
    expect(isLessonScope("prompt:a\nb")).toBe(false);

    expect(scopesForConversation({})).toEqual(["global"]);
    expect(scopesForConversation({ promptName: "support", externalUserId: "alice" })).toEqual([
      "global",
      "prompt:support",
      "user:alice",
    ]);
  });

  it("formats lesson lines cleanly on a single line each", () => {
    const line = formatLessonLine({
      kind: "procedure",
      component: "tools",
      cue: "When billing\nfails",
      lesson: "Call billing/status\nfirst",
    });
    expect(line).toBe("[procedure · tools] When billing fails → Call billing/status first");
    expect(
      formatExperienceBlock([
        { kind: "fact", component: "system", cue: "cue one", lesson: "lesson one" },
        { kind: "invariant", component: "guardrails", cue: "cue two", lesson: "lesson two" },
      ]),
    ).toBe(
      `${EXPERIENCE_BLOCK_HEADER}\n[fact · system] cue one → lesson one\n[invariant · guardrails] cue two → lesson two\n${EXPERIENCE_BLOCK_FOOTER}`,
    );
    // No lesson, no block: not even the frame.
    expect(formatExperienceBlock([])).toBe("");
  });
});
