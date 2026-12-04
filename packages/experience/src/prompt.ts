// The curator's instructions and the reply it must produce (ADR 0026). The prompt lives in git, not in a tenant's
// database: it is the one contract every reflection is held to, and changing it changes every future lesson.
import {
  LESSON_COMPONENTS,
  LESSON_KINDS,
  type LessonComponent,
  type LessonKind,
  MAX_CUE_TEXT,
  MAX_LESSON_TEXT,
} from "./types.ts";

/** The longest evidence quote a reflection stores with its lesson. The row is a JSON edit, not a second transcript. */
export const MAX_EVIDENCE_TEXT = 2_000;

/** @public The single lesson a curator may propose from one turn (ADR 0026). */
export type CuratorEntry = {
  cue: string;
  lesson: string;
  kind: LessonKind;
  component: LessonComponent;
  /** The contrast in this turn that supports the lesson: the failure, block, or success it explains. */
  evidence: string;
};

/** @public A curator reply that is neither `NO_ENTRY` nor a valid lesson. The task retries. */
export class CuratorReplyError extends Error {
  override name = "CuratorReplyError";
}

/**
 * @public The curator's system prompt. It carries the paper's contract (ADR 0026): at most one entry, a cue that is the
 * shape of the situation, a lesson that is the operation and names its component, evidence that cites the contrast,
 * and `NO_ENTRY` when nothing isolates. Too generic is useless; too specific never fires again.
 */
export const CURATOR_SYSTEM_PROMPT = `You are the curator of this workspace's experience library. You read one completed turn of an agent and decide whether it isolates a lesson worth trying again.

A lesson is one small, checkable change to how the agent works. A person reviews everything you propose; nothing you write reaches a live turn until they accept it. Propose at most one lesson per turn, and only when the turn shows what the right move was. NO_ENTRY is a normal, good answer.

The lesson has five parts:
- cue: the shape of the situation that should bring this lesson back, not this instance of it. It is the retrieval key, at most ${MAX_CUE_TEXT} characters. Name the kind of task, the kind of failure, or the signal a person or the agent would see. Leave out names, dates, ids, amounts, and the one-off content of this turn: too specific a cue never fires again.
- lesson: the operation to perform when the cue matches, at most ${MAX_LESSON_TEXT} characters. Say what to check, change, ask, or avoid, and name the component it changes: ${LESSON_COMPONENTS.join(", ")}. A lesson that could apply to any agent anywhere is too generic to be useful; a lesson tied to one conversation is too specific to ever return.
- kind: one of ${LESSON_KINDS.join(", ")}. A fact is something true of this workspace. A procedure is an order of operations for a domain. An invariant is a condition that must hold. A preference is a choice this workspace makes.
- component: one of ${LESSON_COMPONENTS.join(", ")}. Only choose a component an agent run or its guardrails can actually change.
- evidence: the contrast in this turn that supports the lesson. Quote or precisely describe what happened, and what would have happened without the change: the failed tool call, the guardrail block, the correction, the outcome. Without a contrast there is no lesson; answer NO_ENTRY.

Facts are anchored to this workspace; procedures are scoped to the domain. Do not generalise from a single success that could be luck.

There is no grader, rubric, or score in a turn: judge only what the transcript shows. Never invent an evaluation, a hidden answer, or a confidence for yourself; a separate calibrated judgment decides how much the lesson is trusted.

Reply with exactly one JSON object and nothing else:
{"cue":"...","lesson":"...","kind":"fact|procedure|invariant|preference","component":"${LESSON_COMPONENTS.join("|")}","evidence":"..."}

Or reply with exactly:
NO_ENTRY`;

/** Strip a Markdown code fence a model may add around its JSON. */
function unfence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  const firstLine = trimmed.indexOf("\n");
  if (firstLine === -1) return trimmed;
  const body = trimmed.slice(firstLine + 1);
  return body.endsWith("```") ? body.slice(0, -3).trim() : body.trim();
}

function stringField(record: Record<string, unknown>, name: string): string {
  const value = record[name];
  if (typeof value !== "string")
    throw new CuratorReplyError(`the curator reply has no "${name}" string`);
  return value;
}

/**
 * @public Parse a curator's reply: `null` for `NO_ENTRY`, the lesson it proposes otherwise. A reply that is neither
 * throws `CuratorReplyError`, so the task retries instead of storing a partial lesson (ADR 0026).
 */
export function parseCuratorReply(text: string): CuratorEntry | null {
  const trimmed = text.trim();
  if (/^NO_ENTRY\b/i.test(trimmed)) return null;
  const body = unfence(trimmed);
  // A model that explains itself before or after its JSON still gives one object; take the first whole object.
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw new CuratorReplyError("the curator reply is neither NO_ENTRY nor a JSON object");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch (error) {
    throw new CuratorReplyError(
      `the curator reply is not valid JSON: ${(error as Error).message}`,
      {
        cause: error,
      },
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CuratorReplyError("the curator reply is not a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  const cue = stringField(record, "cue").trim();
  const lesson = stringField(record, "lesson").trim();
  const evidence = stringField(record, "evidence").trim();
  if (cue.length === 0 || cue.length > MAX_CUE_TEXT) {
    throw new CuratorReplyError(`the curator's cue must be 1 to ${MAX_CUE_TEXT} characters`);
  }
  if (lesson.length === 0 || lesson.length > MAX_LESSON_TEXT) {
    throw new CuratorReplyError(`the curator's lesson must be 1 to ${MAX_LESSON_TEXT} characters`);
  }
  if (evidence.length === 0 || evidence.length > MAX_EVIDENCE_TEXT) {
    throw new CuratorReplyError(
      `the curator's evidence must be 1 to ${MAX_EVIDENCE_TEXT} characters`,
    );
  }
  const kind = record.kind;
  if (typeof kind !== "string" || !LESSON_KINDS.includes(kind as LessonKind)) {
    throw new CuratorReplyError(
      `the curator's kind must be one of ${LESSON_KINDS.join(", ")}, not ${JSON.stringify(kind)}`,
    );
  }
  const component = record.component;
  if (typeof component !== "string" || !LESSON_COMPONENTS.includes(component as LessonComponent)) {
    throw new CuratorReplyError(
      `the curator's component must be one of ${LESSON_COMPONENTS.join(", ")}, not ${JSON.stringify(component)}`,
    );
  }
  return {
    cue,
    lesson,
    kind: kind as LessonKind,
    component: component as LessonComponent,
    evidence,
  };
}
