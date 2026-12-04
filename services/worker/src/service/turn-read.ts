// One stored turn, by its user message (Plan 0008 E2, E5): the messages from that user message to the next one, the trace
// recorded between them, and the turn's outcome. Reflection reads it to curate; a probe reads it to replay it.

import type { TraceEntry } from "@kerby/contracts";
import {
  listMessageRows,
  readMessages,
  readTraceBetween,
  readTurnOutcome,
  type StoredMessage,
} from "@kerby/conversations";
import type { TenantContext } from "@kerby/db";
import type { WorkerDeps } from "../types/index.ts";

/** Messages one body read holds at once (`READ_MESSAGES`'s page cap). */
const MESSAGE_PAGE = 500;

export type Turn = {
  messages: StoredMessage[];
  trace: TraceEntry[];
  outcome: "completed" | "blocked" | "failed" | null;
};

type TurnRow = { seq: number; role: "user" | "assistant" | "tool"; createdAt: Date };

/** Read the turn that starts at `seq`: its messages, its trace and its outcome. */
export async function readTurn(
  deps: WorkerDeps,
  ctx: TenantContext,
  conversationId: string,
  seq: number,
): Promise<Turn> {
  const rows: TurnRow[] = [];
  let after = seq - 1;
  let nextUserAt: Date | null = null;
  for (;;) {
    const page = await listMessageRows(ctx.db, conversationId, { after, limit: 200 });
    for (const row of page) {
      if (rows.length > 0 && row.role === "user") {
        nextUserAt = row.createdAt;
        break;
      }
      rows.push(row);
      after = row.seq;
    }
    if (nextUserAt !== null || page.length < 200) break;
  }
  const first = rows[0];
  if (!first || first.seq !== seq || first.role !== "user") {
    throw new Error(`conversation ${conversationId} has no user message at seq ${seq}`);
  }
  // Bodies come a page at a time; the index rows above already found the turn's end.
  const messages: StoredMessage[] = [];
  for (let start = 0; start < rows.length; start += MESSAGE_PAGE) {
    const from = rows[start];
    if (!from) break;
    const page = await readMessages(ctx, deps.blobs, conversationId, {
      after: from.seq - 1,
      limit: Math.min(MESSAGE_PAGE, rows.length - start),
    });
    messages.push(...page.messages);
  }
  const firstAt = messages[0]?.createdAt ?? first.createdAt;
  const trace = await readTraceBetween(ctx, deps.blobs, conversationId, {
    from: firstAt,
    to: nextUserAt ?? new Date(),
  });
  return {
    messages,
    trace,
    outcome: await readTurnOutcome(ctx.db, conversationId, seq),
  };
}
