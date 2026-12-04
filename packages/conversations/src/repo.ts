import type {
  ConversationKind,
  Guardrail,
  PinnedPrompt,
  ReasoningLevel,
  Visibility,
} from "@kerby/contracts";
import { isUuid, type TenantDb, type TenantQueryable, type TenantTx } from "@kerby/db";
import { announceEvents, recordEvent } from "@kerby/events";
import { InvalidCursorError } from "./errors.ts";

export type ConversationRecord = {
  id: string;
  externalUserId: string | null;
  /** The integration that started it (ADR 0020); null for a person in the console. */
  integrationId: string | null;
  /** What it is for (ADR 0027): `chat`, `eval` or `reflection`. */
  kind: ConversationKind;
  /** A reflection's source turn (ADR 0028): the conversation and its user message; null for any other kind. */
  reflects: { conversationId: string; seq: number } | null;
  model: string;
  /** The reasoning level its turns run at (ADR 0027); null for the provider's default. */
  reasoning: ReasoningLevel | null;
  system: string;
  title: string | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
  guardrails: Guardrail[];
  /** The chat prompt version it was started from (ADR 0017), or null. */
  prompt: PinnedPrompt | null;
};

type ConversationRow = {
  id: string;
  external_user_id: string | null;
  integration_id: string | null;
  kind: ConversationKind;
  reflects_conversation_id: string | null;
  reflects_seq: number | null;
  model: string;
  reasoning: ReasoningLevel | null;
  system: string;
  title: string | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
  guardrails: Guardrail[];
  prompt_name: string | null;
  prompt_version: number | null;
};

const COLUMNS =
  "id, external_user_id, integration_id, kind, reflects_conversation_id, reflects_seq, model, reasoning, system, title, last_error, created_at, updated_at, guardrails, prompt_name, prompt_version";

/** The `$n` filter of a visibility: null sees the tenant, an id sees that integration's rows only. */
const visibleTo = (visibility: Visibility): string | null =>
  visibility === "tenant" ? null : visibility.integrationId;

const pinnedFromRow = (row: Pick<ConversationRow, "prompt_name" | "prompt_version">) =>
  row.prompt_name === null || row.prompt_version === null
    ? null
    : { name: row.prompt_name, version: row.prompt_version };

const fromRow = (row: ConversationRow): ConversationRecord => ({
  id: row.id,
  externalUserId: row.external_user_id,
  integrationId: row.integration_id,
  kind: row.kind,
  reflects:
    row.reflects_conversation_id === null || row.reflects_seq === null
      ? null
      : { conversationId: row.reflects_conversation_id, seq: row.reflects_seq },
  model: row.model,
  reasoning: row.reasoning,
  system: row.system,
  title: row.title,
  lastError: row.last_error,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  guardrails: row.guardrails,
  prompt: pinnedFromRow(row),
});

/** A conversation in a list: no system prompt (it may be 100 000 characters), with how many messages it holds. */
export type ConversationSummaryRecord = Omit<
  ConversationRecord,
  "system" | "lastError" | "guardrails" | "reasoning" | "reflects"
> & {
  messageCount: number;
};

/** How many characters a title keeps: the opening of the first message, enough to recognise the conversation by. */
const TITLE_CHARACTERS = 80;

/** A title from a message's text: whitespace and control characters (Postgres refuses NUL) collapsed, cut at 80. */
export function titleFrom(text: string): string | null {
  const flat = text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  if (flat === "") return null;
  const characters = Array.from(flat);
  return characters.length <= TITLE_CHARACTERS
    ? flat
    : `${characters.slice(0, TITLE_CHARACTERS).join("").trimEnd()}…`;
}

const CURSOR =
  /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * One page of the conversations `visibility` sees, most recently active first, however each began (API call or
 * console). A page's `nextCursor` goes back in as `cursor` for the page after it; null on the last page.
 * `externalUserId` keeps one end user's conversations. A cursor holds the last row's `updated_at` to the microsecond,
 * so a conversation that moves while paging is seen at most once more, never skipped.
 */
export async function listConversations(
  db: TenantQueryable,
  page: {
    limit: number;
    cursor?: string | undefined;
    externalUserId?: string | undefined;
    /** One kind, or every kind; default `chat` (ADR 0027). */
    kind?: ConversationKind | "all" | undefined;
  },
  visibility: Visibility,
): Promise<{ conversations: ConversationSummaryRecord[]; nextCursor: string | null }> {
  let after: RegExpExecArray | null = null;
  if (page.cursor !== undefined) {
    after = CURSOR.exec(page.cursor);
    if (!after) throw new InvalidCursorError("cursor is not one this API returned");
  }
  const { rows } = await db.query<
    Omit<
      ConversationRow,
      "system" | "last_error" | "reasoning" | "reflects_conversation_id" | "reflects_seq"
    > & {
      cursor_at: string;
      message_count: number;
    }
  >(
    `select c.id, c.external_user_id, c.integration_id, c.kind, c.model, c.title, c.created_at, c.updated_at, c.prompt_name,
            c.prompt_version,
            to_char(c.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at,
            (select count(*)::int from messages m where m.conversation_id = c.id) as message_count
       from conversations c
      where ($1::text is null or c.external_user_id = $1)
        and ($2::timestamptz is null or (c.updated_at, c.id) < ($2::timestamptz, $3::uuid))
        and ($5::uuid is null or c.integration_id = $5)
        and ($6::text is null or c.kind = $6)
      order by c.updated_at desc, c.id desc
      limit $4`,
    [
      page.externalUserId ?? null,
      after?.[1] ?? null,
      after?.[2] ?? null,
      page.limit + 1,
      visibleTo(visibility),
      page.kind === "all" ? null : (page.kind ?? "chat"),
    ],
  );
  const rowsOfPage = rows.slice(0, page.limit);
  const last = rowsOfPage.at(-1);
  return {
    conversations: rowsOfPage.map((row) => ({
      id: row.id,
      externalUserId: row.external_user_id,
      integrationId: row.integration_id,
      kind: row.kind,
      model: row.model,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messageCount: row.message_count,
      prompt: pinnedFromRow(row),
    })),
    nextCursor: rows.length > page.limit && last ? `${last.cursor_at}_${last.id}` : null,
  };
}

type NewConversation = {
  /** Who starts it (ADR 0020): an integration, or null for a person in the console. */
  integrationId: string | null;
  externalUserId?: string | undefined;
  /** Default `chat`. */
  kind?: ConversationKind | undefined;
  /** A reflection's source turn (ADR 0028). */
  reflects?: { conversationId: string; seq: number } | undefined;
  model: string;
  reasoning?: ReasoningLevel | null | undefined;
  system: string;
  guardrails?: Guardrail[] | undefined;
  /** The chat prompt version `system`, `model`, `reasoning` and `guardrails` were taken from. */
  prompt?: PinnedPrompt | undefined;
};

/** Insert a conversation and its `conversation.created` event, in one transaction. */
export async function insertConversation(
  db: TenantDb,
  input: NewConversation,
): Promise<ConversationRecord> {
  const record = await db.transaction((tx) => insertConversationInTx(tx, input));
  await announceEvents(db);
  return record;
}

/**
 * Insert a conversation and its `conversation.created` event in the caller's transaction, with what else it stores
 * (its tools, ADR 0022). The caller announces the event (`announceEvents`) once it commits.
 */
export async function insertConversationInTx(
  tx: TenantTx,
  input: NewConversation,
): Promise<ConversationRecord> {
  const { rows } = await tx.query<ConversationRow>(
    `insert into conversations (integration_id, external_user_id, model, system, guardrails, prompt_name, prompt_version,
                                reasoning, kind, reflects_conversation_id, reflects_seq)
     values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11) returning ${COLUMNS}`,
    [
      input.integrationId,
      input.externalUserId ?? null,
      input.model,
      input.system,
      JSON.stringify(input.guardrails ?? []),
      input.prompt?.name ?? null,
      input.prompt?.version ?? null,
      input.reasoning ?? null,
      input.kind ?? "chat",
      input.reflects?.conversationId ?? null,
      input.reflects?.seq ?? null,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("conversation insert returned no row");
  await recordEvent(tx, {
    type: "conversation.created",
    integrationId: row.integration_id,
    dedupeKey: `conversation:${row.id}`,
    data: { conversationId: row.id, externalUserId: row.external_user_id },
  });
  return fromRow(row);
}

/** A conversation `visibility` sees, or undefined: another integration's is not found, like one that does not exist. */
export async function findConversation(
  db: TenantQueryable,
  id: string,
  visibility: Visibility,
): Promise<ConversationRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const { rows } = await db.query<ConversationRow>(
    `select ${COLUMNS} from conversations where id = $1 and ($2::uuid is null or integration_id = $2)`,
    [id, visibleTo(visibility)],
  );
  return rows[0] ? fromRow(rows[0]) : undefined;
}

export type MessageRowRecord = {
  seq: number;
  role: "user" | "assistant" | "tool";
  blobId: string;
  runId: string | null;
  createdAt: Date;
  /** The guardrails that blocked it, or null. A blocked message is never part of a turn's history. */
  blockedBy: string[] | null;
};

type MessageRow = {
  seq: number;
  role: "user" | "assistant" | "tool";
  blob_id: string;
  run_id: string | null;
  created_at: Date;
  blocked_by: string[] | null;
};

const fromMessageRow = (row: MessageRow): MessageRowRecord => ({
  seq: row.seq,
  role: row.role,
  blobId: row.blob_id,
  runId: row.run_id,
  createdAt: row.created_at,
  blockedBy: row.blocked_by,
});

/** Up to `limit` index rows of a conversation after seq `after`, oldest first. Bodies live in S3: see `readMessages`. */
export async function listMessageRows(
  db: TenantQueryable,
  conversationId: string,
  page: { after: number; limit: number },
): Promise<MessageRowRecord[]> {
  const { rows } = await db.query<MessageRow>(
    "select seq, role, blob_id, run_id, created_at, blocked_by from messages where conversation_id = $1 and seq > $2 order by seq limit $3",
    [conversationId, page.after, page.limit],
  );
  return rows.map(fromMessageRow);
}

/** The newest user message's seq, if the conversation has one: the turn `preview-experience` describes (Plan 0008 E4). */
export async function latestUserSeq(
  db: TenantQueryable,
  conversationId: string,
): Promise<number | undefined> {
  const { rows } = await db.query<{ seq: number }>(
    "select seq from messages where conversation_id = $1 and role = 'user' and blocked_by is null order by seq desc limit 1",
    [conversationId],
  );
  return rows[0]?.seq;
}

/** Every index row of a conversation with its body's size, newest first: what a history budget is cut from. */
export async function listMessageRowsNewestFirst(
  db: TenantQueryable,
  conversationId: string,
): Promise<(MessageRowRecord & { size: number })[]> {
  const { rows } = await db.query<MessageRow & { size: string }>(
    `select m.seq, m.role, m.blob_id, m.run_id, m.created_at, m.blocked_by, b.size::text as size
       from messages m join blobs b on b.id = m.blob_id
      where m.conversation_id = $1 order by m.seq desc`,
    [conversationId],
  );
  return rows.map((row) => ({ ...fromMessageRow(row), size: Number(row.size) }));
}

/**
 * Is a turn for this conversation queued, running or sleeping, and still without its outcome? A turn's outcome event
 * (`recordTurnOutcome`, ADR 0019) commits a moment before Absurd marks its task finished, and nothing is written after
 * it: from then the next message is welcome, so a client that acts on `turn.completed` at once is not refused.
 */
export async function isBusy(db: TenantQueryable, conversationId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from absurd.t_turns t
      where t.params->>'conversationId' = $1 and t.state in ('pending', 'running', 'sleeping')
        and not exists (
          select 1 from events e where e.dedupe_key = 'turn:' || $1 || ':' || (t.params->>'seq') || ':outcome'
        )
      limit 1`,
    [conversationId],
  );
  return rowCount > 0;
}

/**
 * Count one real execution of a tool call (call this inside the step that runs it). Returns the running count: 1 for a
 * call that ran once, more when a retry ran it again.
 */
export async function recordToolExecution(
  db: TenantQueryable,
  input: { conversationId: string; callId: string; name: string },
): Promise<number> {
  const { rows } = await db.query<{ executions: number }>(
    `insert into tool_executions (conversation_id, call_id, name) values ($1, $2, $3)
     on conflict (conversation_id, call_id) do update set executions = tool_executions.executions + 1, last_at = now()
     returning executions`,
    [input.conversationId, input.callId, input.name],
  );
  return rows[0]?.executions ?? 1;
}

/** The reflection conversation made for a turn, if one was (ADR 0028): a retried reflection finds the one it made. */
export async function findReflectionConversation(
  db: TenantQueryable,
  source: { conversationId: string; seq: number },
): Promise<ConversationRecord | undefined> {
  if (!isUuid(source.conversationId)) return undefined;
  const { rows } = await db.query<ConversationRow>(
    `select ${COLUMNS} from conversations
      where kind = 'reflection' and reflects_conversation_id = $1 and reflects_seq = $2
      order by created_at limit 1`,
    [source.conversationId, source.seq],
  );
  return rows[0] ? fromRow(rows[0]) : undefined;
}

/** The ids of the reflection conversations made since `since` (ADR 0028): what reflection spent is billed under them. */
export async function listReflectionConversationIds(
  db: TenantQueryable,
  since: Date,
): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    "select id from conversations where kind = 'reflection' and created_at >= $1",
    [since],
  );
  return rows.map((row) => row.id);
}
