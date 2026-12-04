// A reflection as a person reads it: each round with the curator's decision, its question or rationale, and the facts
// it was given; and a chat turn's lessons, decision and reflection.
import type { CurationRound } from "@kerby/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RoundView, TurnInsight } from "./experience.tsx";

const AT = "2026-12-04T10:00:00.000Z";
const LESSON = "7a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const REFLECTION = "5b2e3d4c-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const CHAT = "0b6c1f7e-2a4d-4e8b-9c3a-5d7e9f1a2b3c";

const round = (fields: Partial<CurationRound>): CurationRound => ({
  round: 1,
  callId: "call-1",
  proposal: {},
  lint: [],
  nearest: [],
  firing: null,
  decision: "ask",
  direction: null,
  question: null,
  action: null,
  lessonId: null,
  accepted: null,
  rationale: null,
  createdAt: AT,
  ...fields,
});

describe("a reflection's rounds", () => {
  it("shows an ask with its facts, then an accept linked to its lesson", () => {
    const html = renderToStaticMarkup(
      <>
        <RoundView
          round={round({
            decision: "ask",
            direction: "narrow",
            question: "Without the customer's name?",
            rationale: "matches only its own turn",
            lint: [{ code: "too_specific", field: "cue", message: "names a person" }],
            firing: {
              sampled: 200,
              matched: 1,
              examples: [{ conversationId: CHAT, seq: 3, text: "Ada wants to cancel" }],
            },
          })}
        />
        <RoundView
          round={round({
            round: 2,
            callId: "call-2",
            decision: "accept",
            action: "new",
            lessonId: LESSON,
            nearest: [
              {
                id: LESSON,
                status: "live",
                cue: "a customer asks to cancel",
                lesson: "check the plan",
                observations: 3,
                similarity: 0.71,
              },
            ],
          })}
        />
      </>,
    );
    expect(html).toContain("Round 1");
    expect(html).toContain("ask · narrow");
    expect(html).toContain("Asked: Without the customer&#x27;s name?");
    expect(html).toContain("matches only its own turn");
    expect(html).toContain("too specific (cue): names a person");
    expect(html).toContain("matched 1 of the 200 most recent user messages");
    expect(html).toContain(`href="/dashboard/chats/${CHAT}#seq-3"`);
    expect(html).toContain("Round 2");
    expect(html).toContain("accept · new");
    expect(html).toContain(`href="/dashboard/memory/${LESSON}"`);
    expect(html).toContain("similarity 0.71");
  });

  it("shows a turn's lessons with their revision, its sampling decision, and a link to its reflection", () => {
    const html = renderToStaticMarkup(
      <TurnInsight
        turn={{
          seq: 1,
          injection: {
            mode: "inject",
            lessons: [{ id: LESSON, revision: 2, cue: "a customer cancels" }],
          },
          decision: { class: "signal", rate: 1, draw: 0.4, sampled: true, createdAt: AT },
          reflection: {
            outcome: "recorded",
            lessonId: LESSON,
            reflectionConversationId: REFLECTION,
            error: null,
            createdAt: AT,
          },
        }}
      />,
    );
    expect(html).toContain("a customer cancels (r2)");
    expect(html).toContain("signal · rate 100% · sampled for reflection");
    expect(html).toContain(`href="/dashboard/chats/${REFLECTION}"`);
    expect(html).toContain("a lesson was recorded");
  });
});
