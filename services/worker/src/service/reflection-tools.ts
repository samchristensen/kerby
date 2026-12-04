// The reflector's own tools (ADR 0028), offered only in a `reflection` conversation, as built-ins of the reserved
// `kerby` server: `propose_lesson` (the curator answers, behind the tool call) and `propose_tool` (a suggestion a person
// reads). Each runs inside the turn's `tool:<callId>` step, so a retried reflection gets the stored answer.
import type { ToolCall, ToolResult, ToolSpec } from "@kerby/agent";
import type { ConversationRecord } from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import type { RunContext } from "@kerby/durable";
import { LESSON_COMPONENTS, LESSON_KINDS, recordToolProposal } from "@kerby/experience";
import { z } from "zod";
import type { WorkerDeps } from "../types/index.ts";
import { proposeLesson } from "./curator.ts";
import { errorResult, type TurnTools } from "./tools.ts";

const PROPOSE_LESSON = "kerby__propose_lesson";
const PROPOSE_TOOL = "kerby__propose_tool";

const Text = (max: number) => z.string().trim().min(1).max(max);

/** What the reflector proposes: the mistake and its cause in its own words, then the lesson (ADR 0028). */
const LessonProposalSchema = z.object({
  mistake: Text(2_000),
  why: Text(2_000),
  cue: Text(500),
  lesson: Text(2_000),
  kind: z.enum(LESSON_KINDS),
  component: z.enum(LESSON_COMPONENTS),
  /** Where it applies: every conversation, the source's chat prompt, or the source's end user. */
  scope: z.enum(["global", "prompt", "user"]).default("prompt"),
});

const ToolProposalSchema = z.object({
  name: Text(200),
  purpose: Text(2_000),
  inputs: z.record(z.string(), z.unknown()).default({}),
  evidence: Text(4_000),
});

const object = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
});
const string = (description: string) => ({ type: "string", description });

const SPECS: ToolSpec[] = [
  {
    name: PROPOSE_LESSON,
    description:
      "Propose one lesson from this turn to the curator. It may answer with a question: answer it by proposing again, revised. `recorded` means you are done.",
    inputSchema: object(
      {
        mistake: string(
          "What went wrong, in your own words: what the agent did and what it should have done.",
        ),
        why: string("Why it happened."),
        cue: string(
          "The shape of the situation that should bring the lesson back: the kind of task or failure, never this turn's names, ids, dates or amounts.",
        ),
        lesson: string("The operation to perform when the cue matches, naming what it changes."),
        kind: { type: "string", enum: [...LESSON_KINDS] },
        component: { type: "string", enum: [...LESSON_COMPONENTS] },
        scope: {
          type: "string",
          enum: ["global", "prompt", "user"],
          description:
            "Every conversation, this turn's chat prompt (the default), or this turn's end user.",
        },
      },
      ["mistake", "why", "cue", "lesson", "kind", "component"],
    ),
    readOnly: false,
  },
  {
    name: PROPOSE_TOOL,
    description:
      "Propose a tool that would have made this turn easier, faster or cheaper. A person reads it; nothing is built automatically.",
    inputSchema: object(
      {
        name: string("A name for the tool."),
        purpose: string("What it would do."),
        inputs: { type: "object", description: "What it would take, as names and descriptions." },
        evidence: string("What in the turn shows it was needed."),
      },
      ["name", "purpose", "evidence"],
    ),
    readOnly: false,
  },
];

const text = (value: string): ToolResult => ({
  content: [{ type: "text", text: value }],
  isError: false,
});

/** The reflector's input, parsed as the api parses a tenant's: what is wrong is said, so it can try again. */
function parse<S extends z.ZodType>(schema: S, call: ToolCall): z.output<S> | ToolResult {
  const parsed = schema.safeParse(call.input);
  if (parsed.success) return parsed.data;
  return errorResult(
    `${call.name} input is invalid: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`).join("; ")}`,
  );
}

const isResult = (value: unknown): value is ToolResult =>
  typeof value === "object" && value !== null && "content" in value && "isError" in value;

/** The tools of a reflection's turn. Both are safe to run again: each is keyed by its call. */
export function reflectionTools(
  deps: WorkerDeps,
  ctx: TenantContext,
  conversation: Pick<ConversationRecord, "id" | "reflects">,
  run: RunContext,
): TurnTools {
  return {
    specs: SPECS,
    repeatable: () => true,
    scrub: (value) => value,
    async prepare() {},
    async close() {},
    async execute(call) {
      if (call.name === PROPOSE_TOOL) {
        const proposal = parse(ToolProposalSchema, call);
        if (isResult(proposal)) return proposal;
        await recordToolProposal(ctx.db, {
          reflectionConversationId: conversation.id,
          callId: call.id,
          ...proposal,
        });
        return text("proposed: a person will read it");
      }
      if (call.name === PROPOSE_LESSON) {
        const proposal = parse(LessonProposalSchema, call);
        if (isResult(proposal)) return proposal;
        const answer = await proposeLesson(deps, ctx, conversation, run, call.id, proposal);
        return answer.isError ? errorResult(answer.text) : text(answer.text);
      }
      return errorResult(`unknown tool "${call.name}"`);
    },
  };
}
