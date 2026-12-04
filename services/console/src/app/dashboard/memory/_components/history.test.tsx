// A lesson's timeline as a person reads it: each change with its actor and what it was before and after, and a
// measurement as the case's outcome before and after.
import type { LessonEvent } from "@kerby/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Timeline } from "./history.tsx";

const AT = "2026-12-04T10:00:00.000Z";
const REFLECTION = "5b2e3d4c-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const RUN = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";

const event = (id: number, fields: Partial<LessonEvent>): LessonEvent => ({
  id,
  type: "created",
  actor: "system",
  conversationId: null,
  seq: null,
  revision: null,
  before: null,
  after: null,
  createdAt: AT,
  ...fields,
});

describe("lesson timeline", () => {
  it("shows each change newest first, who made it, the fields it changed, and a measured outcome", () => {
    const html = renderToStaticMarkup(
      <Timeline
        events={[
          event(1, {
            type: "created",
            actor: `reflection:${REFLECTION}`,
            revision: 1,
            after: { cue: "a customer cancels", lesson: "check the plan" },
          }),
          event(2, {
            type: "refined",
            actor: "user:7",
            revision: 2,
            before: { lesson: "check the plan", observations: 1 },
            after: { lesson: "check the plan first", observations: 1 },
          }),
          event(3, {
            type: "measured",
            actor: `eval_run:${RUN}`,
            revision: 2,
            before: { runId: RUN, caseName: "cancel", outcome: "failed" },
            after: { runId: RUN, caseName: "cancel", outcome: "passed" },
          }),
        ]}
      />,
    );
    expect(html.indexOf("Measured")).toBeLessThan(html.indexOf("Refined"));
    expect(html.indexOf("Refined")).toBeLessThan(html.indexOf("Created"));
    expect(html).toContain(`href="/dashboard/chats/${REFLECTION}"`);
    expect(html).toContain("eval run 2b3c4d5e");
    expect(html).toContain("failed → <span");
    expect(html).toContain(">passed</span>");
    // Only what changed: the observations stayed 1.
    expect(html).toContain("check the plan first");
    expect(html).not.toContain(">observations<");
  });
});
