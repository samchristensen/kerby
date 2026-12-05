// The port between Kerby and any agent harness (ADR 0003). Types only: nothing here names a model
// provider or an agent library, and nothing may. An adapter (`packages/runtime-<harness>`) maps one
// harness onto this contract; everything else in Kerby sees only these types.
import type { ModelEndpoint } from "@kerby/providers";

/** A piece of message content. Bytes never travel inline: a blob is a reference into object storage. */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "blob"; blobId: string; mediaType: string };

/** A model's request to run a tool. `id` is stable once the assistant message holding it is persisted. */
export type ToolCall = { type: "tool_call"; id: string; name: string; input: unknown };

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
};

/**
 * Harness-neutral and JSON-serializable: this is what Kerby persists and what a run is rehydrated from.
 * `native` is opaque data only the adapter that wrote it reads back (provider thinking blocks and signatures,
 * timestamps, anything a harness needs to continue faithfully). Kerby stores it verbatim and never looks inside.
 */
export type AgentMessage =
  | { role: "user"; content: ContentPart[] }
  | {
      role: "assistant";
      content: (ContentPart | ToolCall)[];
      model: string;
      stopReason: "end" | "tool_use" | "length";
      usage?: Usage;
      native?: unknown;
    }
  | {
      role: "tool";
      toolCallId: string;
      content: ContentPart[];
      isError: boolean;
      native?: unknown;
    };

export type ToolSpec = {
  name: string;
  description: string;
  /** JSON Schema (type: object) of `ToolCall.input`. */
  inputSchema: Record<string, unknown>;
  /** A read-only tool may run again after a crash; any other tool runs once (see AgentRun.executeTool). */
  readOnly: boolean;
};

export type ToolResult = { content: ContentPart[]; isError: boolean };

/**
 * What a run is told to do, and with what. There is no tenant, user, or conversation id here, by design:
 * a runtime that never sees them cannot cross them. Kerby's closures carry them.
 */
/** How hard the model reasons before it answers (ADR 0027). `off` is the same as no level at all. */
export type ReasoningLevel = "off" | "low" | "medium" | "high";

export type AgentRun = {
  system: string;
  /** A Kerby model id, `<provider>/<modelId>`; the adapter maps it to its provider. */
  model: string;
  /**
   * The reasoning level, mapped by the adapter to whatever its provider takes (an effort name, a token budget).
   * Absent: the harness's default. A model or provider with no such control ignores it; the adapter's docs say how.
   */
  reasoning?: ReasoningLevel;
  /**
   * Where the model's provider is reached and with what credential (ADR 0029), for this run only: the base URL of each
   * protocol it may use, and the tenant's key or none. Absent for a harness whose models need neither (a test's). An
   * adapter hands the credential to the provider client and nowhere else: not to a log, an event, a message, or an
   * error.
   */
  endpoint?: ModelEndpoint;
  /**
   * Everything before this run, in order. Empty for a new conversation. A new process given only this
   * continues the conversation: a runtime keeps no state Kerby cannot rebuild from `history`.
   * It ends with a `user` or `tool` message (continue from there) or an `assistant` message with no
   * tool calls (nothing to do: end the run at once).
   */
  history: AgentMessage[];
  tools: ToolSpec[];
  /**
   * The only way a tool runs. The harness decides when to call; Kerby runs it (checkpointed, scoped to the
   * tenant, audited). A runtime never executes a tool itself.
   */
  executeTool(call: ToolCall, signal: AbortSignal): Promise<ToolResult>;
  /** Bytes of a `blob` content part. */
  readBlob(blobId: string): Promise<Uint8Array>;
  signal: AbortSignal;
};

/**
 * Everything a run reports, in order. The supervisor streams all of it live and records the ones that are complete
 * (everything but the deltas) in the conversation's trace; only `message_end` is needed to resume. A harness emits
 * what it has: one that exposes no reasoning never emits the thinking events.
 */
export type AgentEvent =
  | { type: "run_start" }
  | { type: "message_start"; role: "assistant" }
  /** Ephemeral: streamed to clients, never stored, never needed to resume (the block's `message_end` holds it). */
  | { type: "text_delta"; text: string }
  /** Ephemeral, like `text_delta`: a piece of the model's reasoning. Not stored; `thinking_end` is the record. */
  | { type: "thinking_delta"; text: string }
  /**
   * A reasoning block that is complete, in order with the messages. Recorded in the trace. `redacted`: the provider
   * withheld the content (`text` is empty), which the trace keeps as the fact that reasoning happened.
   */
  | { type: "thinking_end"; text: string; redacted?: true }
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; result: ToolResult }
  /**
   * The durable unit: a complete message (assistant and tool messages alike), emitted once, in order.
   * A runtime does not run a tool until the `message_end` that carries its call has been consumed.
   */
  | { type: "message_end"; message: AgentMessage }
  /**
   * Always last. `refused`: the provider rejected the request itself, so a retry gets the same answer. `failed`: sent
   * by Kerby's supervisor, never by a harness, when a turn's last attempt failed and no answer will come (ADR 0019).
   */
  | { type: "run_end"; reason: "done" | "aborted" | "refused" | "failed"; error?: string };

/**
 * A harness behind the port. Infrastructure failures throw out of the iterator so the task retries;
 * a run that ended on purpose ends with `run_end`.
 */
export interface AgentRuntime {
  readonly name: string;
  run(run: AgentRun): AsyncIterable<AgentEvent>;
}
