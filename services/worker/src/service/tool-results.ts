// A tool call's result lives in S3, not in its Absurd step (Plan 0001, M7): the checkpoint holds a blob reference, so a
// 256 KiB tool result never bloats the task's checkpoint row. The key hashes the task id with the call id, so a retried
// step overwrites its own object, and a provider that reuses a call id in a later turn (another task) cannot overwrite an
// earlier turn's checkpointed result; the supervisor still persists the tool message itself, as the conversation's record.
import { createHash } from "node:crypto";
import type { ToolResult } from "@kerby/agent";
import type { Blobs } from "@kerby/blobs";
import type { TenantContext } from "@kerby/db";

/** What the `tool:<callId>` step checkpoints: a reference, never the result's content. */
export type StoredToolResult = { blobId: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The tenant-relative object key of one call's result; deterministic per task, so a retry replaces its own bytes. */
function toolResultKey(conversationId: string, taskId: string, callId: string): string {
  const hash = createHash("sha256").update(`${taskId}:${callId}`).digest("hex");
  return `conversations/${conversationId}/tool-results/${hash}.json`;
}

/** Write `result` to the tenant's object store and return the reference to checkpoint. */
export async function storeToolResult(
  blobs: Blobs,
  ctx: TenantContext,
  conversationId: string,
  call: { taskId: string; callId: string },
  result: ToolResult,
): Promise<StoredToolResult> {
  const body = encoder.encode(JSON.stringify(result));
  const ref = await blobs.put(ctx, {
    kind: "tool-result",
    key: toolResultKey(conversationId, call.taskId, call.callId),
    body,
    mediaType: "application/json",
    conversationId,
  });
  return { blobId: ref.blobId };
}

function isToolResult(value: unknown): value is ToolResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "content" in value &&
    Array.isArray(value.content) &&
    "isError" in value &&
    typeof value.isError === "boolean"
  );
}

/** Read a checkpointed reference back into the result the runtime hands the model. */
export async function loadToolResult(
  blobs: Blobs,
  ctx: TenantContext,
  stored: StoredToolResult,
): Promise<ToolResult> {
  const blob = await blobs.get(ctx, stored.blobId);
  const parsed: unknown = JSON.parse(decoder.decode(blob.body));
  if (!isToolResult(parsed)) {
    throw new Error(`stored tool result ${stored.blobId} is not a tool result`);
  }
  return parsed;
}
