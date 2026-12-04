// The curator (ADR 0028): behind the reflector's `kerby__propose_lesson`, inside that call's tool step, so a retried
// reflection gets the stored answer and does not ask twice. Each proposal is one round: the facts are gathered (lint,
// nearest lessons, how often the cue would have fired), the curator answers in JSON, and the round is recorded with all
// of it. An accept writes the lesson, its evidence and events, the round and the reflection's record in one transaction.
// The reflector sees the question, `recorded`, or `not recorded: <reason>`; the rationale is for a person.
import type { AgentRun } from "@kerby/agent";
import { parseModelId } from "@kerby/contracts";
import { recordUsage } from "@kerby/control-plane";
import {
  type ConversationRecord,
  findConversation,
  readMessages,
  type StoredMessage,
} from "@kerby/conversations";
import type { TenantContext, TenantTx } from "@kerby/db";
import { type RunContext, spawnInTx } from "@kerby/durable";
import { findCaseToMeasure, insertRunInTx } from "@kerby/evals";
import {
  CURATOR_PROMPT,
  type CurationRoundRecord,
  corroborateLessonInTx,
  findNearestLessons,
  findNearestLiveLesson,
  LESSON_COMPONENTS,
  LESSON_KINDS,
  LessonLimitError,
  LessonNotFoundError,
  type LessonRecord,
  type LessonScope,
  LessonStateError,
  type LessonText,
  LessonValidationError,
  type LintProblem,
  lintLesson,
  listCurationRounds,
  type MatchedLesson,
  readExperienceSettings,
  recordCurationRound,
  recordReflection,
  refineLessonInTx,
  scopesForConversation,
  upsertLessonInTx,
} from "@kerby/experience";
import { errorFields, log } from "@kerby/observability";
import { type CueFiring, measureCueFiring } from "@kerby/search";
import { z } from "zod";
import type { WorkerDeps } from "../types/index.ts";
import { embedCue } from "./experience.ts";

/** Rounds one reflection may take; the next proposal is declined without asking (ADR 0028). */
const MAX_CURATION_ROUNDS = 5;
/** Nearest lessons the curator weighs a proposal against. */
const NEAREST = 5;
/** How much of the source turn the curator reads. */
const MAX_SOURCE_CHARS = 12_000;

/** What the reflector proposes (the tool's input, parsed). */
export type LessonProposal = {
  mistake: string;
  why: string;
  cue: string;
  lesson: string;
  kind: LessonText["kind"];
  component: LessonText["component"];
  scope: "global" | "prompt" | "user";
};

const Words = (max: number) => z.string().trim().min(1).max(max);

/** The curator's answer, parsed at the boundary: anything else is not an answer. */
const CuratorReplySchema = z.discriminatedUnion("decision", [
  z.object({
    decision: z.literal("ask"),
    direction: z.enum(["why", "narrow"]),
    question: Words(2_000),
    rationale: Words(4_000).optional(),
  }),
  z.object({
    decision: z.literal("accept"),
    action: z.enum(["new", "corroborate", "refine"]),
    lessonId: z.uuid().nullish(),
    cue: Words(500),
    lesson: Words(2_000),
    kind: z.enum(LESSON_KINDS),
    component: z.enum(LESSON_COMPONENTS),
    scope: z.enum(["global", "prompt", "user"]),
    rationale: Words(4_000).optional(),
  }),
  z.object({ decision: z.literal("decline"), rationale: Words(4_000) }),
]);
type CuratorReply = z.infer<typeof CuratorReplySchema>;

/** The JSON object in a reply: the whole text, or the outermost braces of it (a model may wrap it in a fence). */
function readCuratorReply(text: string): CuratorReply | { error: string } {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return { error: "no JSON object in the reply" };
  let value: unknown;
  try {
    value = JSON.parse(text.slice(start, end + 1));
  } catch {
    return { error: "the reply's JSON does not parse" };
  }
  const parsed = CuratorReplySchema.safeParse(value);
  if (!parsed.success) {
    return {
      error: parsed.error.issues
        .map((i) => `${i.path.join(".") || "(reply)"}: ${i.message}`)
        .join("; "),
    };
  }
  return parsed.data;
}

/** A proposal's scope as a lesson scope of the source conversation: `prompt` and `user` fall back when it has neither. */
function lessonScope(
  source: Pick<ConversationRecord, "prompt" | "externalUserId">,
  scope: LessonProposal["scope"],
): LessonScope {
  const scopes = scopesForConversation({
    promptName: source.prompt?.name ?? null,
    externalUserId: source.externalUserId,
  });
  const prompt = scopes.find((s) => s.startsWith("prompt:"));
  const user = scopes.find((s) => s.startsWith("user:"));
  if (scope === "user") return user ?? prompt ?? "global";
  if (scope === "prompt") return prompt ?? "global";
  return "global";
}

/** Why an accepted lesson was not written, as kept at the end of its round's rationale. */
const NOT_WRITTEN = /\(not written: (.*)\)$/s;

/** What the reflector reads for a recorded round. */
function answerOf(round: CurationRoundRecord): { text: string; isError: boolean } {
  if (round.decision === "ask") {
    return {
      text: `The curator asks (${round.direction ?? "why"}): ${round.question ?? ""}\nAnswer by proposing again, revised.`,
      isError: false,
    };
  }
  if (round.decision === "accept") {
    if (round.lessonId !== null) return { text: "recorded", isError: false };
    // The curator accepted and the library refused: the reflector is told why, never the curator's rationale.
    return {
      text: `not recorded: ${NOT_WRITTEN.exec(round.rationale ?? "")?.[1] ?? "the library could not take it"}`,
      isError: false,
    };
  }
  return { text: `not recorded: ${round.rationale ?? "declined"}`, isError: false };
}

const textOf = (message: StoredMessage["message"] | undefined): string =>
  (message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

const cut = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n[… cut …]`;

function describeFacts(input: {
  proposal: LessonProposal;
  scope: LessonScope;
  earlier: CurationRoundRecord[];
  source: string;
  lint: LintProblem[];
  nearest: MatchedLesson[];
  firing: CueFiring | null;
  firingNote: string | null;
  sourceTurn: { conversationId: string; seq: number };
}): string {
  const { proposal } = input;
  const sections = [
    [
      "## The proposal",
      `Mistake: ${proposal.mistake}`,
      `Why: ${proposal.why}`,
      `Cue: ${proposal.cue}`,
      `Lesson: ${proposal.lesson}`,
      `Kind: ${proposal.kind}; component: ${proposal.component}; scope: ${proposal.scope} (${input.scope})`,
    ].join("\n"),
  ];
  if (input.earlier.length > 0) {
    sections.push(
      [
        "## Earlier rounds of this reflection",
        ...input.earlier.map((round) => {
          const p = round.proposal as Partial<LessonProposal>;
          const answer =
            round.decision === "ask"
              ? `you asked (${round.direction}): ${round.question}`
              : round.decision === "decline"
                ? `you declined: ${round.rationale}`
                : `you accepted (${round.action})`;
          return `Round ${round.round}: cue "${p.cue}"; lesson "${p.lesson}"; ${answer}`;
        }),
      ].join("\n"),
    );
  }
  sections.push(`## The turn the reflector read\n${cut(input.source, MAX_SOURCE_CHARS)}`);
  sections.push(
    input.lint.length === 0
      ? "## Lint\nNo problems."
      : `## Lint\n${input.lint.map((p) => `- ${p.code} (${p.field}): ${p.message}`).join("\n")}`,
  );
  sections.push(
    input.nearest.length === 0
      ? "## Nearest lessons\nNone in scope."
      : `## Nearest lessons\n${input.nearest
          .map(
            (lesson) =>
              `- id ${lesson.id} (${lesson.status}, ${lesson.scope}, ${lesson.kind} · ${lesson.component}, observed ${lesson.observations}×${
                lesson.similarity === null ? "" : `, similarity ${lesson.similarity.toFixed(2)}`
              }): cue "${lesson.cue}" → ${lesson.lesson}`,
          )
          .join("\n")}`,
  );
  if (input.firing === null) {
    sections.push(`## Firing\nNot measured: ${input.firingNote ?? "no index"}.`);
  } else {
    const { sampled, matched, examples } = input.firing;
    const own = (example: { conversationId: string; seq: number }) =>
      example.conversationId === input.sourceTurn.conversationId &&
      example.seq === input.sourceTurn.seq
        ? " (the turn this came from)"
        : "";
    sections.push(
      [
        `## Firing\nThe cue would have matched ${matched} of the ${sampled} most recent user messages in scope${
          input.firingNote ? ` (${input.firingNote})` : ""
        }.`,
        ...examples.map((example) => `- "${example.text}"${own(example)}`),
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

/**
 * Re-run the failed eval case that ran in `conversationId` against its run's target, linked to `lessonId`, so the
 * lesson's timeline gets its outcome before and after. Nothing when that conversation is not a failed case's.
 */
async function measureOnItsCase(
  tx: TenantTx,
  lessonId: string,
  conversationId: string,
  createdBy: string,
): Promise<string | undefined> {
  const found = await findCaseToMeasure(tx, conversationId);
  if (!found) return undefined;
  const run = await insertRunInTx(tx, {
    suiteId: found.suiteId,
    target: found.target,
    body: found.body,
    createdBy,
    storageBytes: found.storageBytes,
    caseIds: [found.caseId],
    lessonId,
    baseline: found.baseline,
  });
  await spawnInTx(tx, "run-eval", { runId: run.id }, { idempotencyKey: `eval:${run.id}` });
  return run.id;
}

/** One curator run: no tools, its answers billed per attempt (a retry's real spend counts). */
async function askCurator(
  deps: WorkerDeps,
  ctx: TenantContext,
  run: RunContext,
  input: {
    model: string;
    reasoning: AgentRun["reasoning"] | null;
    facts: string;
    usageKey: string;
  },
): Promise<string> {
  let apiKey: string | undefined;
  if (deps.modelKeys) {
    const provider = parseModelId(input.model)?.provider;
    if (!provider)
      throw new Error(`curator model "${input.model}" must look like <provider>/<modelId>`);
    apiKey = await deps.modelKeys(ctx.tenantId, provider);
    if (!apiKey) throw new Error(`no model key for provider "${provider}"`);
  }
  const scrub = (text: string): string =>
    apiKey === undefined ? text : text.replaceAll(apiKey, "[redacted]");
  const agentRun: AgentRun = {
    system: CURATOR_PROMPT,
    model: input.model,
    ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    ...(apiKey === undefined ? {} : { apiKey }),
    history: [{ role: "user", content: [{ type: "text", text: input.facts }] }],
    tools: [],
    executeTool: async (call) => {
      throw new Error(`the curator has no tools but asked to run ${call.name}`);
    },
    readBlob: async () => {
      throw new Error("the curator reads no blobs");
    },
    signal: run.signal,
  };
  let reply = "";
  let answered = 0;
  try {
    for await (const event of deps.runtime.run(agentRun)) {
      if (event.type === "run_end") {
        if (event.reason !== "done") {
          throw new Error(
            `the curator ended ${event.reason}${event.error === undefined ? "" : `: ${scrub(event.error)}`}`,
          );
        }
        break;
      }
      if (event.type !== "message_end" || event.message.role !== "assistant") continue;
      answered++;
      for (const part of event.message.content) if (part.type === "text") reply += part.text;
      const usage = event.message.usage;
      if (usage) {
        await recordUsage(deps.control, {
          tenantId: ctx.tenantId,
          dedupeKey: `${input.usageKey}:${answered}`,
          model: event.message.model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          costUsd: usage.costUsd,
        });
      }
    }
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    throw new Error(scrub(message), { cause: caught });
  }
  return reply;
}

/**
 * Answer one `kerby__propose_lesson` call of the reflection `reflection`: the stored answer when this call already has a
 * round, else one more round (at most `MAX_CURATION_ROUNDS`). A curator that fails or answers nothing readable is an
 * error the reflector reads, and no round.
 */
export async function proposeLesson(
  deps: WorkerDeps,
  ctx: TenantContext,
  reflection: Pick<ConversationRecord, "id" | "reflects">,
  run: RunContext,
  callId: string,
  proposal: LessonProposal,
): Promise<{ text: string; isError: boolean }> {
  const rounds = await listCurationRounds(ctx.db, reflection.id);
  const stored = rounds.find((round) => round.callId === callId);
  if (stored) return answerOf(stored);
  if (rounds.some((round) => round.decision === "accept" && round.lessonId !== null)) {
    return { text: "not recorded: this reflection already recorded a lesson", isError: false };
  }
  const roundNumber = rounds.length + 1;
  const base = {
    reflectionConversationId: reflection.id,
    round: roundNumber,
    callId,
    proposal,
    direction: null,
    question: null,
    action: null,
    lessonId: null,
    accepted: null,
  } as const;
  if (rounds.length >= MAX_CURATION_ROUNDS) {
    const round = await recordCurationRound(ctx.db, {
      ...base,
      lint: [],
      nearest: [],
      firing: null,
      decision: "decline",
      rationale: `no agreement in ${MAX_CURATION_ROUNDS} rounds`,
    });
    return answerOf(round);
  }
  const sourceTurn = reflection.reflects;
  const source = sourceTurn
    ? await findConversation(ctx.db, sourceTurn.conversationId, "tenant")
    : undefined;
  if (!sourceTurn || !source) {
    return { text: "not recorded: the turn this reflects on is gone", isError: true };
  }
  const settings = await readExperienceSettings(ctx.db);
  const scope = lessonScope(source, proposal.scope);
  const usageKey = `curator:${reflection.id}:${callId}:${run.attempt}`;

  // The facts: the cue embedded (when the tenant has a model), the lint, the nearest lessons, and the firing.
  const embedded = await embedCue(deps, ctx, proposal.cue, run.signal, `${usageKey}:cue`);
  const embedding = "embedding" in embedded ? embedded.embedding : null;
  const nearestLive = embedding
    ? await findNearestLiveLesson(ctx.db, {
        scope,
        component: proposal.component,
        embedding,
      })
    : undefined;
  const lint = lintLesson({
    cue: proposal.cue,
    lesson: proposal.lesson,
    component: proposal.component,
    scope,
    nearestLive: nearestLive ?? null,
  });
  const nearest = await findNearestLessons(ctx.db, {
    scopes: scopesForConversation({
      promptName: source.prompt?.name ?? null,
      externalUserId: source.externalUserId,
    }),
    cue: proposal.cue,
    embedding,
    limit: NEAREST,
  });
  const firing = await measureCueFiring(ctx.db, {
    cue: proposal.cue,
    embedding,
    minSimilarity: settings.minSimilarity,
    promptName: scope.startsWith("prompt:") ? scope.slice("prompt:".length) : null,
    externalUserId: scope.startsWith("user:") ? scope.slice("user:".length) : null,
  });
  const firingNote = embedding
    ? null
    : `matched by words only: ${"reason" in embedded ? embedded.reason : ""}`;
  const first = await readMessages(ctx, deps.blobs, reflection.id, { after: 0, limit: 1 });
  const facts = describeFacts({
    proposal,
    scope,
    earlier: rounds,
    source: textOf(first.messages[0]?.message),
    lint,
    nearest,
    firing,
    firingNote,
    sourceTurn,
  });
  const recordedFacts = {
    lint,
    nearest: nearest.map((lesson) => ({
      id: lesson.id,
      status: lesson.status,
      revision: lesson.revision,
      scope: lesson.scope,
      cue: lesson.cue,
      lesson: lesson.lesson,
      observations: lesson.observations,
      similarity: lesson.similarity,
    })),
    firing: { ...firing, wordsOnly: embedding === null },
  };

  let replyText: string;
  try {
    replyText = await askCurator(deps, ctx, run, {
      model: settings.curatorModel ?? source.model,
      reasoning: settings.curatorReasoning,
      facts,
      usageKey,
    });
  } catch (error) {
    log("warn", "the curator failed", {
      reflectionConversationId: reflection.id,
      ...errorFields(error),
    });
    return {
      text: `not recorded: the curator could not answer (${error instanceof Error ? error.message : String(error)}); propose again later`,
      isError: true,
    };
  }
  const reply = readCuratorReply(replyText);
  if ("error" in reply) {
    log("warn", "the curator's answer could not be read", {
      reflectionConversationId: reflection.id,
      reason: reply.error,
    });
    return {
      text: `not recorded: the curator's answer could not be read (${reply.error})`,
      isError: true,
    };
  }

  if (reply.decision === "ask" || reply.decision === "decline") {
    const round = await recordCurationRound(ctx.db, {
      ...base,
      ...recordedFacts,
      decision: reply.decision,
      direction: reply.decision === "ask" ? reply.direction : null,
      question: reply.decision === "ask" ? reply.question : null,
      rationale: reply.rationale ?? null,
    });
    return answerOf(round);
  }

  // Accept: the lesson, its evidence and events, the round and the reflection's record, in one transaction.
  const accepted: LessonText = {
    kind: reply.kind,
    component: reply.component,
    cue: reply.cue,
    lesson: reply.lesson,
    scope: lessonScope(source, reply.scope),
  };
  const actor = `reflection:${reflection.id}`;
  const evidence = {
    conversationId: sourceTurn.conversationId,
    seq: sourceTurn.seq,
    kind: "contrast" as const,
    edit: { mistake: proposal.mistake, why: proposal.why },
  };
  const named = reply.lessonId ?? null;
  try {
    const round = await ctx.db.transaction(async (tx) => {
      let lesson: LessonRecord;
      let pending = false;
      if (reply.action === "new") {
        ({ lesson } = await upsertLessonInTx(tx, {
          ...accepted,
          status: settings.approval === "auto" ? "live" : "proposed",
          // The vector is the proposal's cue's: only when the curator kept that cue.
          embedding: embedding && accepted.cue === proposal.cue ? embedding : null,
          evidence,
          actor,
        }));
      } else {
        if (named === null) {
          throw new LessonValidationError(`a ${reply.action} names the lesson it is about`);
        }
        if (reply.action === "corroborate") {
          ({ lesson } = await corroborateLessonInTx(tx, named, { evidence, actor }));
        } else {
          ({ lesson, pending } = await refineLessonInTx(tx, named, accepted, {
            approval: settings.approval,
            actor,
            evidence,
          }));
        }
      }
      // A lesson that went live with new text, learned from a failed eval case, is measured on that case (ADR 0028).
      if (lesson.status === "live" && reply.action !== "corroborate" && !pending) {
        await measureOnItsCase(tx, lesson.id, sourceTurn.conversationId, actor);
      }
      // A lesson whose cue has no vector gets one, so retrieval and the "already known" check find it (ADR 0028).
      if (lesson.embeddingModel === null) {
        await spawnInTx(
          tx,
          "embed-lesson",
          { lessonId: lesson.id, cueKey: lesson.cueKey },
          { idempotencyKey: `embed:${lesson.id}:${lesson.cueKey}` },
        );
      }
      const written = await recordCurationRound(tx, {
        ...base,
        ...recordedFacts,
        decision: "accept",
        action: reply.action,
        lessonId: lesson.id,
        accepted: { ...accepted },
        rationale: reply.rationale ?? null,
      });
      await recordReflection(tx, {
        conversationId: sourceTurn.conversationId,
        seq: sourceTurn.seq,
        outcome: "recorded",
        lessonId: lesson.id,
        reflectionConversationId: reflection.id,
      });
      return written;
    });
    return answerOf(round);
  } catch (error) {
    if (
      !(error instanceof LessonLimitError) &&
      !(error instanceof LessonValidationError) &&
      !(error instanceof LessonStateError) &&
      !(error instanceof LessonNotFoundError)
    ) {
      throw error;
    }
    // The curator accepted, the library refused: recorded as such, and the reflector told why.
    const round = await recordCurationRound(ctx.db, {
      ...base,
      ...recordedFacts,
      decision: "accept",
      action: reply.action,
      lessonId: null,
      accepted: { ...accepted, lessonId: named },
      rationale: `${reply.rationale ?? "accepted"} (not written: ${error.message})`,
    });
    return answerOf(round);
  }
}
