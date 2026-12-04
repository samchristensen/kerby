// The results table as a person reads it: a failed check says why, and a semantic check shows its level and the whole
// distribution, so a close call is visible.
import type { EvalRunWithResults } from "@kerby/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EvalResults } from "./eval-results.tsx";

const CONVERSATION = "0b6c1f7e-2a4d-4e8b-9c3a-5d7e9f1a2b3c";
const AT = "2026-12-04T10:00:00.000Z";

const run: EvalRunWithResults = {
  id: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
  suiteId: "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
  target: { name: "support", version: 2 },
  status: "completed",
  total: 2,
  passed: 0,
  failed: 2,
  errored: 0,
  error: null,
  createdBy: "user:1",
  createdAt: AT,
  finishedAt: AT,
  lessonId: null,
  baseline: null,
  results: [
    {
      caseId: null,
      caseName: "nfl",
      conversationId: CONVERSATION,
      seq: 1,
      outcome: "failed",
      checks: [
        {
          check: { kind: "text", op: "contains", value: "Vikings", caseSensitive: false },
          passed: false,
          reason: 'the answer does not contain "Vikings"; it was "The Packers"',
        },
      ],
      error: null,
      createdAt: AT,
    },
    {
      caseId: null,
      caseName: "meaning",
      conversationId: null,
      seq: 1,
      outcome: "failed",
      checks: [
        {
          check: { kind: "semantic", expected: "The Minnesota Vikings", pass: 3 },
          passed: false,
          reason: "level 2: partly right, below 3",
          semantic: {
            score: 1.8,
            level: 2,
            confidence: 0.7,
            distribution: [0, 0, 0, 0, 0, 0.1, 0.7, 0.2, 0],
          },
        },
      ],
      error: null,
      createdAt: AT,
    },
  ],
};

describe("eval results", () => {
  it("shows a failed text check with its reason, and a semantic check with its level and distribution", () => {
    const html = renderToStaticMarkup(
      <EvalResults run={run} chatHref={(id) => `/dashboard/chats/${id}`} />,
    );
    expect(html).toContain("text contains &quot;Vikings&quot;");
    expect(html).toContain(
      "the answer does not contain &quot;Vikings&quot;; it was &quot;The Packers&quot;",
    );
    expect(html).toContain('aria-label="failed"');
    expect(html).toContain("means &quot;The Minnesota Vikings&quot; (passes at 3)");
    expect(html).toContain("level 2 (score 1.80, confidence 0.70)");
    expect(html).toContain(
      "distribution over levels −4 to 4: 0.00, 0.00, 0.00, 0.00, 0.00, 0.10, 0.70, 0.20, 0.00",
    );
    expect(html).toContain(`href="/dashboard/chats/${CONVERSATION}"`);
    // A case with no conversation has no transcript link.
    expect(html.match(/transcript/g)).toHaveLength(1);
  });
});
