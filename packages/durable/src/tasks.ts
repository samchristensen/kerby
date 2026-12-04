// Task names, queues and parameter types: the one place a background job is declared (ADR 0002).
// Params are small JSON: references (ids), never message bodies, which Absurd's retention may delete. The one exception
// is a judgment's request, which is the whole input and which the api bounds (ADR 0015).
import type { JudgmentOutcome, JudgmentRequest } from "@kerby/judgment";

const QUEUES = ["turns", "system", "deliveries", "index", "search", "reflect", "evals"] as const;
export type Queue = (typeof QUEUES)[number];

/** Each task and the queue it runs on. */
export const TASKS = {
  "run-turn": { queue: "turns" },
  /** Shares the `turns` queue, so a judgment counts against the tenant's concurrent turns (ADR 0015). */
  "run-judgment": { queue: "turns" },
  /** Push events to one subscription (ADR 0019); the dispatcher runs these, never the worker. */
  "deliver-events": { queue: "deliveries" },
  /** The chat search index (ADR 0021): its own queue, so indexing never takes a turn's slot. */
  "index-conversation": { queue: "index" },
  "index-backfill": { queue: "index" },
  /** A semantic search: the query is embedded where the tenant's key can be opened (ADR 0008, 0021). */
  "run-search": { queue: "search" },
  /**
   * The experience block a conversation's next turn would receive (Plan 0008 E4): its user text is embedded where the
   * tenant's key can be opened, so it shares the interactive `search` lane.
   */
  "preview-experience": { queue: "search" },
  /**
   * Embed one lesson's cue after it changed (ADR 0028), with the tenant's key; the api waits for it before an accept's
   * duplicate check, so it shares the interactive `search` lane.
   */
  "embed-lesson": { queue: "search" },
  /**
   * Reflect on one finished turn (ADR 0028): the reflector's own conversation runs here, inline, so reflection never takes
   * a turn's, an index's or a search's slot.
   */
  "reflect-turn": { queue: "reflect" },
  /**
   * Replay one finished turn without and with a lesson and compare the two answers (Plan 0008 E5): two model calls on
   * the reflection lane, never a turn's.
   */
  "probe-lesson": { queue: "reflect" },
  /**
   * Replay a set of conversations without and with a lesson and aggregate the comparisons (Plan 0008 E5): the same
   * lane and the same rule, bounded by the caller's set.
   */
  "ablate-lesson": { queue: "reflect" },
  /**
   * List a remote MCP server's tools (ADR 0022): only a worker can open its credential. On `turns`, which workers claim;
   * like a judgment it counts against the tenant's concurrent turns.
   */
  "sync-tool-server": { queue: "turns" },
  /** Start an eval run (ADR 0027): a case task each. Its own queue, so a suite never takes another lane's slot. */
  "run-eval": { queue: "evals" },
  /** Run one case as a real turn (on `turns`), wait for it, and check its answer. */
  "run-eval-case": { queue: "evals" },
} as const satisfies Record<string, { queue: Queue }>;

export type TaskName = keyof typeof TASKS;

/** The tasks that run on queue `Q`. */
export type TaskOf<Q extends Queue> = {
  [N in TaskName]: (typeof TASKS)[N]["queue"] extends Q ? N : never;
}[TaskName];

/** A chunk a search found, by reference: the api reads its text (ADR 0021). */
type SearchHitRef = { conversationId: string; seq: number; part: number; score: number };

/** A probe's comparison of a turn replayed without and with a lesson (Plan 0008 E5). */
type ProbeVerdict = "better" | "same" | "worse" | "confounded";

/** One conversation's share of an ablation; `verdict` is null when its turn was not replayed (Plan 0008 E5). */
type AblationTurn = {
  conversationId: string;
  /** The turn replayed; null when the conversation has no turn. */
  seq: number | null;
  verdict: ProbeVerdict | null;
  reason: string | null;
};

export type TaskParams = {
  /** Continue a conversation after its message `seq` (the user message that caused this turn). */
  "run-turn": { conversationId: string; seq: number };
  /**
   * Judge `state` against `questions` with the model's provider. `prompt` is the decision prompt version the questions
   * and model came from (`PinnedPrompt`, ADR 0017), for `GET /v1/judgments/:id`; tasks from before prompts lack it.
   * `integrationId` started it (ADR 0020): null for a person in the console.
   */
  "run-judgment": JudgmentRequest & {
    prompt?: { name: string; version: number };
    integrationId: string | null;
  };
  /**
   * Deliver events from the log, by id, to a subscription (fan-out, a redelivery), or a test `ping` that is in no log.
   */
  "deliver-events":
    | { subscriptionId: string; eventIds: string[] }
    | { subscriptionId: string; ping: { id: string; createdAt: string } };
  /** Chunk the conversation's messages past its watermark, then embed its chunks the current model has not. */
  "index-conversation": { conversationId: string };
  /**
   * Index the conversations whose id is after `after` (null: from the first), a page at a time, each page spawning the
   * next. `generation` is `search_settings.generation` when it was spawned: a newer one supersedes it.
   */
  "index-backfill": { generation: number; after: string | null };
  /**
   * Search the tenant's chats; `externalUserId` limits it to that end user's conversations, `visibility` to what the
   * caller sees (ADR 0020): `"tenant"`, or one integration's conversations.
   */
  "run-search": {
    query: string;
    limit: number;
    externalUserId: string | null;
    visibility: "tenant" | { integrationId: string };
  };
  /** The tool server (`tool_servers.id`) whose tools to list; a server deleted since is nothing to do. */
  "sync-tool-server": { serverId: string };
  /** Reflect on the turn named by its user message (`seq`): at most one lesson recorded (ADR 0028). */
  "reflect-turn": { conversationId: string; seq: number };
  /** Build the block the conversation's next turn would receive; the newest user message is the query (Plan 0008 E4). */
  "preview-experience": { conversationId: string };
  /** Embed the lesson's cue, unless it changed again since (`cueKey` is the cue this task was spawned for). */
  "embed-lesson": { lessonId: string; cueKey: string };
  /** Replay a turn without and with one lesson, compare the answers, and store a `contrast` evidence row (Plan 0008 E5). */
  "probe-lesson": { lessonId: string; conversationId: string; seq: number };
  /** Replay each conversation's newest user turn without and with one lesson and aggregate the comparisons (Plan 0008 E5). */
  "ablate-lesson": { lessonId: string; conversationIds: string[] };
  /** Start the run (`eval_runs.id`): one `run-eval-case` per case its suite holds now. */
  "run-eval": { runId: string };
  /** Run case `caseId` of run `runId`. */
  "run-eval-case": { runId: string; caseId: string };
};

/** What a task's handler returns: Absurd stores it as the task's result, readable with `readTask`. Small JSON. */
export type TaskResults = {
  // biome-ignore lint/suspicious/noConfusingVoidType: an async handler with no `return` is `Promise<void>`, which `Promise<undefined>` would refuse.
  "run-turn": void;
  "run-judgment": JudgmentOutcome;
  // biome-ignore lint/suspicious/noConfusingVoidType: as for run-turn.
  "deliver-events": void;
  // biome-ignore lint/suspicious/noConfusingVoidType: as for run-turn.
  "index-conversation": void;
  // biome-ignore lint/suspicious/noConfusingVoidType: as for run-turn.
  "index-backfill": void;
  /**
   * `hybrid` when the query was embedded; `keyword` otherwise, with `notice` saying why when the tenant has an embedding
   * model (no key, a refusal, an outage). Hits are references, best first; the api reads their text.
   */
  "run-search": { mode: "hybrid" | "keyword"; notice: string | null; hits: SearchHitRef[] };
  // biome-ignore lint/suspicious/noConfusingVoidType: as for run-turn.
  "sync-tool-server": void;
  /**
   * How the reflection ended (ADR 0028): `recorded` with its lesson, or why not; `lessonId` is null unless recorded.
   */
  "reflect-turn": {
    outcome: "recorded" | "declined" | "nothing_proposed" | "failed" | "error";
    lessonId: string | null;
    /** The reflector's own conversation; null when it was never made (the source turn is gone). */
    reflectionConversationId: string | null;
  };
  /** The formatted block, its lessons in order, and the settings in force when it was built (Plan 0008 E4). */
  "preview-experience": {
    seq: number;
    enabled: boolean;
    mode: "shadow" | "inject";
    block: string;
    lessons: { id: string; line: string }[];
  };
  /** `embedded: false` with the reason when there is no model, the provider refused, or the cue changed again. */
  "embed-lesson": { embedded: boolean; reason: string | null };
  /** `skipped` when the turn used a tool that is not read-only, or its tool is no longer offered (Plan 0008 E5). */
  "probe-lesson":
    | { outcome: "probed"; verdict: ProbeVerdict; evidenceId: string }
    | { outcome: "skipped"; reason: string };
  /** A conversation's share: `verdict` null and `reason` set when its turn was not replayed (Plan 0008 E5). */
  "ablate-lesson": {
    samples: number;
    better: number;
    same: number;
    worse: number;
    confounded: number;
    skipped: number;
    delta: number | null;
    turns: AblationTurn[];
  };
  /** How many case tasks the run spawned. */
  "run-eval": { cases: number };
  /** The case's outcome; `skipped` when the run or the case was gone. */
  "run-eval-case": { outcome: "passed" | "failed" | "errored" | "skipped" };
};

/** Retry for infrastructure failures (not for refused requests, which end the run normally). */
export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_RETRY = {
  kind: "exponential",
  baseSeconds: 5,
  factor: 2,
  maxSeconds: 300,
} as const;

/**
 * A delivery's retries (ADR 0019): 20 attempts, from 30 s apart doubling up to 6 h apart, about two and a half days
 * in all. An endpoint that is down for an afternoon still gets every event.
 */
export const DELIVERY_RETRY = {
  maxAttempts: 20,
  retry: { kind: "exponential", baseSeconds: 30, factor: 2, maxSeconds: 21_600 },
} as const;
