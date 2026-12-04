// Experience retrieval for a turn and for the console's preview (ADR 0026, Plan 0008 E4). Only a worker can embed the
// turn's user text, where the tenant's key can be opened, so both the turn and `preview-experience` build the block
// here. Scope comes first (global, the conversation's prompt, its end user), then cosine ranking over each cue, then a
// hard character budget that drops whole lines. Retrieval is an enhancement: a provider or database failure is logged
// and the turn runs without it.
import type { AgentMessage } from "@kerby/agent";
import {
  type ConversationRecord,
  findConversation,
  latestUserSeq,
  readMessages,
} from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import type { RunContext, TaskParams, TaskResults } from "@kerby/durable";
import {
  EXPERIENCE_BUDGET_CHARS,
  type ExperienceMode,
  formatExperienceBlock,
  formatLessonLine,
  getLesson,
  type LessonRecord,
  MAX_LESSONS,
  type MatchedLesson,
  matchLessons,
  readExperienceSettings,
  readLessonRevisions,
  scopesForConversation,
  setLessonEmbedding,
  updateExperienceSettings,
} from "@kerby/experience";
import { errorFields, log } from "@kerby/observability";
import { readSearchSettings } from "@kerby/search";
import type { WorkerDeps } from "../types/index.ts";
import { openEmbedder } from "./indexing.ts";

/** The formatted block and the lessons in it, in the order the turn sees them. */
type ExperienceBlock = {
  block: string;
  lessons: MatchedLesson[];
};

/**
 * What a turn decided to see, as its `experience:block` step checkpoints it (ADR 0028): the mode, and each lesson by id
 * and revision. Small JSON; the block is rebuilt from the revisions, so a retry shows the model the same text.
 */
export type TurnLessons = {
  enabled: boolean;
  mode: ExperienceMode;
  lessons: { id: string; revision: number }[];
};

const EMPTY: ExperienceBlock = { block: "", lessons: [] };

/** The text of a user message: its text parts, which is what the cue is matched against. */
export function userText(message: AgentMessage): string {
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/**
 * Embed `text` with the tenant's lesson model and retrieve the live, in-scope lessons it matches above the tenant's
 * similarity floor, plus those the model has not embedded that share a word with it. With no model or a provider that
 * refuses, the match is keyword-only over the cue; a lesson that is proposed or retired never appears
 * (`matchLessons` filters). `usageKey` bills an embedding once.
 */
async function buildExperienceBlock(
  deps: WorkerDeps,
  ctx: TenantContext,
  conversation: Pick<ConversationRecord, "prompt" | "externalUserId">,
  text: string,
  signal: AbortSignal,
  usageKey: string,
): Promise<ExperienceBlock> {
  const query = text.trim();
  if (query === "") return EMPTY;

  // The model lesson cues were written with: a reflection remembers it here, and a lesson without one is matched by
  // keyword. There is no other source, so an unembedded library never silently falls out of retrieval.
  const settings = await readExperienceSettings(ctx.db);
  const model = settings.embeddingModel;
  let embedding: { model: string; vector: readonly number[] } | undefined;
  if (model !== null) {
    const embedder = await openEmbedder(deps, ctx.tenantId, model);
    if (embedder.type === "refused") {
      log("warn", "experience retrieval is keyword-only", { reason: embedder.error });
    } else {
      try {
        const outcome = await embedder.embed([query], signal, usageKey);
        const vector = outcome.type === "embedded" ? outcome.vectors[0] : undefined;
        if (outcome.type === "refused" || !vector) {
          log("warn", "experience retrieval is keyword-only", {
            reason:
              outcome.type === "refused"
                ? outcome.error
                : "the embedding provider returned no vector",
          });
        } else {
          embedding = { model, vector };
        }
      } catch (error) {
        log("warn", "experience retrieval could not embed; keyword-only", errorFields(error));
      }
    }
  }

  const scopes = scopesForConversation({
    promptName: conversation.prompt?.name ?? null,
    externalUserId: conversation.externalUserId,
  });
  const lessons = await matchLessons(ctx.db, {
    scopes,
    // The words always go along: they find the lessons the model has not embedded, and every lesson without a model.
    query,
    ...(embedding === undefined ? {} : { embedding, minSimilarity: settings.minSimilarity }),
    // The character budget is the real bound; this keeps a huge library from formatting every row.
    limit: MAX_LESSONS,
    maxChars: EXPERIENCE_BUDGET_CHARS,
  });
  return { block: formatExperienceBlock(lessons), lessons };
}

/**
 * The lessons a live turn receives, by id and revision. With injection off nothing is read or embedded. A failure
 * choosing them is logged and leaves the turn untouched: no lesson is better than a failed answer.
 */
export async function chooseTurnLessons(
  deps: WorkerDeps,
  ctx: TenantContext,
  conversation: Pick<ConversationRecord, "prompt" | "externalUserId">,
  text: string,
  signal: AbortSignal,
  usageKey: string,
  /** An eval run measuring a lesson: live lessons are injected whatever the tenant's switch and mode (ADR 0028). */
  measuring = false,
): Promise<TurnLessons> {
  try {
    const settings = await readExperienceSettings(ctx.db);
    if (!settings.injectionEnabled && !measuring) {
      return { enabled: false, mode: settings.mode, lessons: [] };
    }
    const built = await buildExperienceBlock(deps, ctx, conversation, text, signal, usageKey);
    return {
      enabled: true,
      mode: measuring ? "inject" : settings.mode,
      lessons: built.lessons.map((lesson) => ({ id: lesson.id, revision: lesson.revision })),
    };
  } catch (error) {
    log("warn", "experience retrieval failed; the turn runs without it", errorFields(error));
    return { enabled: false, mode: "shadow", lessons: [] };
  }
}

/** The block a turn's chosen lessons make, from the revisions it chose: the same text on every attempt (ADR 0028). */
export async function turnBlock(ctx: TenantContext, chosen: TurnLessons): Promise<string> {
  if (chosen.lessons.length === 0) return "";
  return formatExperienceBlock(await readLessonRevisions(ctx.db, chosen.lessons));
}

/**
 * The `preview-experience` task body: the exact block the conversation's next turn would receive for its newest user
 * message, computed even while injection is off so a person can see what enabling it would do (Plan 0008 E4).
 */
export async function runExperiencePreview(
  deps: WorkerDeps,
  ctx: TenantContext,
  params: TaskParams["preview-experience"],
  run: RunContext,
): Promise<TaskResults["preview-experience"]> {
  const conversation = await findConversation(ctx.db, params.conversationId, "tenant");
  if (!conversation) throw new Error(`conversation ${params.conversationId} does not exist`);
  const seq = await latestUserSeq(ctx.db, params.conversationId);
  if (seq === undefined) {
    throw new Error(`conversation ${params.conversationId} has no user message to preview`);
  }
  const page = await readMessages(ctx, deps.blobs, params.conversationId, {
    after: seq - 1,
    limit: 1,
  });
  const message = page.messages[0]?.message;
  const text = message ? userText(message) : "";
  const settings = await readExperienceSettings(ctx.db);
  const { block, lessons } = await buildExperienceBlock(
    deps,
    ctx,
    conversation,
    text,
    run.signal,
    `experience:preview:${run.taskId}`,
  );
  return {
    seq,
    enabled: settings.injectionEnabled,
    mode: settings.mode,
    block,
    lessons: lessons.map((lesson: LessonRecord) => ({
      id: lesson.id,
      line: formatLessonLine(lesson),
    })),
  };
}

/**
 * Embed a lesson cue with the tenant's embedding model for lessons: the experience setting, else the search setting (and
 * remember it). A missing model, a refusal or an outage is a reason, never a throw: the lesson stays matched by its words.
 */
export async function embedCue(
  deps: WorkerDeps,
  ctx: TenantContext,
  cue: string,
  signal: AbortSignal,
  usageKey: string,
): Promise<{ embedding: { model: string; vector: number[] } } | { reason: string }> {
  const settings = await readExperienceSettings(ctx.db);
  let model = settings.embeddingModel;
  if (model === null) {
    const search = await readSearchSettings(ctx.db);
    model = search.embeddingModel;
    if (model !== null) await updateExperienceSettings(ctx.db, { embeddingModel: model });
  }
  if (model === null) return { reason: "the tenant has no embedding model" };
  const refused = (reason: string) => {
    log("warn", "a lesson cue was not embedded", { reason });
    return { reason };
  };
  const embedder = await openEmbedder(deps, ctx.tenantId, model);
  if (embedder.type === "refused") return refused(embedder.error);
  try {
    const outcome = await embedder.embed([cue], signal, usageKey);
    if (outcome.type === "refused") return refused(outcome.error);
    const vector = outcome.vectors[0];
    if (!vector) return refused("the provider returned no vector");
    return { embedding: { model, vector } };
  } catch (error) {
    log("warn", "a lesson cue was not embedded", errorFields(error));
    return { reason: "the embedding provider failed" };
  }
}

/**
 * The `embed-lesson` task body (ADR 0028): embed the lesson's cue as it is now, so the accept-time duplicate check and
 * semantic retrieval have a vector. A cue that changed since the task was spawned is left to the newer task.
 */
export async function runEmbedLesson(
  deps: WorkerDeps,
  ctx: TenantContext,
  params: TaskParams["embed-lesson"],
  run: RunContext,
): Promise<TaskResults["embed-lesson"]> {
  const lesson = await getLesson(ctx.db, params.lessonId);
  if (!lesson || lesson.cueKey !== params.cueKey) {
    return { embedded: false, reason: "the lesson's cue changed since" };
  }
  // One step that stores the vector itself: the checkpoint holds the small result, never the vector.
  return run.step("embed", async () => {
    const outcome = await embedCue(deps, ctx, lesson.cue, run.signal, `lesson:${run.taskId}:cue`);
    if ("reason" in outcome) return { embedded: false, reason: outcome.reason };
    const stored = await setLessonEmbedding(ctx.db, lesson.id, params.cueKey, outcome.embedding);
    return stored
      ? { embedded: true, reason: null }
      : { embedded: false, reason: "the lesson's cue changed since" };
  });
}
