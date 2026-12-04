// The tenant schema: conversations and messages, plus the order every tenant database is migrated in (ADR 0006).
import { join } from "node:path";
import { blobsMigrationsDir } from "@kerby/blobs";
import { durableMigrationsDir } from "@kerby/durable";
import { evalsMigrationsDir } from "@kerby/evals";
import { eventsMigrationsDir } from "@kerby/events";
import { experienceMigrationsDir } from "@kerby/experience";
import { promptsMigrationsDir } from "@kerby/prompts";
import { searchMigrationsDir } from "@kerby/search";
import { toolsMigrationsDir } from "@kerby/tools";

const conversationsMigrationsDir = join(import.meta.dirname, "..", "migrations", "tenant");

/**
 * Every tenant database's migrations, in apply order: Absurd and queues, the blob index, conversations, prompts, the
 * event log, the search index over conversations' messages (ADR 0021), the experience library (ADR 0026), then tools
 * (whose conversation tools reference conversations; ADR 0022).
 */
export const tenantMigrationDirs: readonly string[] = [
  durableMigrationsDir,
  blobsMigrationsDir,
  conversationsMigrationsDir,
  promptsMigrationsDir,
  evalsMigrationsDir,
  eventsMigrationsDir,
  searchMigrationsDir,
  experienceMigrationsDir,
  toolsMigrationsDir,
];

export {
  ConversationBusyError,
  ConversationFullError,
  ConversationNotFoundError,
  InvalidCursorError,
  LeaseLostError,
  SeqConflictError,
} from "./errors.ts";
export { conversationChannel, notifyLive, parseNotice } from "./events.ts";
export {
  blockMessage,
  MAX_CONVERSATION_BYTES,
  MAX_PAGE_MESSAGES,
  persistMessage,
  postUserMessage,
  readHistory,
  readMessages,
  type StoredMessage,
} from "./messages.ts";
export {
  type ConversationRecord,
  findConversation,
  findReflectionConversation,
  insertConversation,
  insertConversationInTx,
  isBusy,
  latestUserSeq,
  listConversations,
  listMessageRows,
  listReflectionConversationIds,
  recordToolExecution,
} from "./repo.ts";
export { appendTrace, readTrace, readTraceBetween } from "./trace.ts";
export {
  readTurnEnd,
  readTurnOutcome,
  recordTurnOutcome,
  recordTurnStarted,
  type TurnOutcome,
} from "./turns.ts";
