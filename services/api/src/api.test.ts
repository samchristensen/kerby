import { setTimeout as sleep } from "node:timers/promises";
import type { AgentMessage } from "@kerby/agent";
import { createTestBlobs } from "@kerby/blobs/testing";
import type {
  Conversation,
  EventEnvelope,
  GetConversationResponse,
  GetTraceResponse,
  Limits,
  PostMessageResponse,
  Scope,
} from "@kerby/contracts";
import {
  ConversationExperienceResponseSchema,
  EvalRunWithResultsSchema,
  EvalSuiteSchema,
  ExperienceEffectSchema,
  ExperiencePreviewSchema,
  ExperienceSettingsSchema,
  LessonSchema,
  ListAvailableToolsResponseSchema,
  ListCurationRoundsResponseSchema,
  ListIntegrationsResponseSchema,
  ListLessonEventsResponseSchema,
  ListLessonsResponseSchema,
  ListToolServersResponseSchema,
  MAX_CONVERSATION_TOOLS,
  MAX_TOOL_SERVERS,
  SCOPES,
  StartToolServerOAuthResponseSchema,
  ToolGrantsSchema,
  ToolSchema,
  ToolServerSchema,
} from "@kerby/contracts";
import {
  createApiKey,
  createConsoleSession,
  createIntegration,
  deleteIntegration,
  ensureDefaultIntegration,
  hasModelKey,
  hasToolCredential,
  insertConsoleUser,
  insertTenant,
  readModelKey,
  readToolCredential,
  recordUsage,
  revokeApiKey,
  setTenantStatus,
} from "@kerby/control-plane";
import { createTestControlDb } from "@kerby/control-plane/testing";
import { appendTrace, insertConversation, notifyLive } from "@kerby/conversations";
import { completeTurnWith, createTestTenant, type TestTenant } from "@kerby/conversations/testing";
import { LISTEN_APPLICATION_NAME, type TenantDb, TenantPools } from "@kerby/db";
import { createTenantExecutor, readTask, type TaskHandlers } from "@kerby/durable";
import { createEgressFetch } from "@kerby/egress";
import { recordResult } from "@kerby/evals";
import {
  formatLessonLine,
  recordCurationRound,
  recordReflection,
  recordReflectionDecision,
  recordToolProposal,
  recordTurnExperience,
  refineLesson,
  retireLesson,
  setLessonEmbedding,
  type UpsertLessonInput,
  upsertLesson,
} from "@kerby/experience";
import { parseOAuthCredential } from "@kerby/mcp";
import { startOAuthFixture } from "@kerby/mcp/testing";
import { createPrompt, getPrompt } from "@kerby/prompts";
import {
  type Catalog,
  catalogInForce,
  catalogOf,
  createModelAccess,
  type Protocol,
  type ProviderEntry,
  parseProviderOverrides,
} from "@kerby/providers";
import { chunkText, writeChunks, writeEmbeddings } from "@kerby/search";
import { createOpener, createSealer, generateSecretsKeyPair } from "@kerby/secrets";
import { serve } from "@kerby/serve";
import { findToolServer, recordSync, updateTool } from "@kerby/tools";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApiApp, createDestinations } from "./index.ts";
import { LOOKUPS_PER_ADDRESS } from "./runtime/http.ts";
import { createAuthenticator } from "./service/auth.ts";
import type { ApiDeps } from "./types/index.ts";

const cleanups: (() => PromiseLike<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * A catalog like the built-in one in miniature: `chat` providers, OpenCode also for judgments, OpenAI also for
 * embeddings, TypeSafe for judgments, and `keyless` development stand-ins that need no key.
 */
function testCatalog(chat: readonly string[], keyless: readonly string[]) {
  const ids = [...new Set([...chat, "typesafe", "opencode", "openai"])];
  const everywhere = {
    "openai-chat": "https://provider.test/v1",
    anthropic: "https://provider.test",
    "openai-embeddings": "https://provider.test/v1",
    systemone: "https://provider.test",
  };
  const entries: ProviderEntry[] = ids.map((id) => ({
    id,
    name: id,
    auth: "key",
    uses: [
      ...(chat.includes(id) ? (["chat"] as const) : []),
      ...(id === "openai" ? (["embeddings"] as const) : []),
      ...(id === "typesafe" || id === "opencode" ? (["judgments"] as const) : []),
    ],
    baseUrls: everywhere,
  }));
  for (const id of keyless)
    entries.push({
      id,
      name: id,
      auth: "none",
      uses: ["chat", "embeddings"],
      baseUrls: {},
      development: true,
    });
  return catalogOf(entries);
}

type Harness = Awaited<ReturnType<typeof harness>>;
type Tenant = Awaited<ReturnType<Harness["tenant"]>>;

async function harness(
  options: {
    authCacheMs?: number;
    keyless?: string[];
    /** The catalog in force, in place of the miniature one, and how chat models' protocols are told. */
    catalog?: Catalog;
    chatProtocol?: (provider: string, modelId: string) => Promise<Protocol | undefined>;
    maxStreams?: number;
    providers?: string[];
    failedAuthPerMinute?: number;
    trustProxy?: boolean;
    maxStreamsPerProcess?: number;
    searchWaitMs?: number;
    allowLocalDestinations?: boolean;
    enableEchoTool?: boolean;
    /** The console's public address; default an https one. Null: unset. */
    consolePublicUrl?: string | null;
  } = {},
) {
  const keys = generateSecretsKeyPair();
  const deliveryKeys = generateSecretsKeyPair();
  const control = await createTestControlDb();
  cleanups.push(() => control[Symbol.asyncDispose]());
  const blobs = await createTestBlobs();
  const urls = new Map<string, string>();
  const pools = new TenantPools({
    resolveUrl: async (id) => urls.get(id) ?? Promise.reject(new Error(`unknown tenant ${id}`)),
  });
  cleanups.push(() => pools.close());
  const deps: ApiDeps = {
    control: control.db,
    pools,
    blobs,
    sealer: createSealer(keys.publicKey),
    deliverySealer: createSealer(deliveryKeys.publicKey),
    destinations: createDestinations(options.allowLocalDestinations ?? false),
    // The egress guard as production builds it, letting the loopback OAuth fixture through.
    toolFetch: createEgressFetch({ blockedRanges: [] }),
    models: createModelAccess({
      catalog:
        options.catalog ??
        testCatalog(
          options.providers ?? ["anthropic", "openai", "opencode"],
          options.keyless ?? ["faux"],
        ),
      hasKey: (tenantId, provider) => hasModelKey(control.db, tenantId, provider),
      ...(options.chatProtocol ? { chatProtocol: options.chatProtocol } : {}),
    }),
    settings: {
      defaultModel: "faux/faux-1",
      searchWaitMs: options.searchWaitMs ?? 10_000,
      defaultSystem: "Be helpful.",
      authCacheMs: options.authCacheMs ?? 0,
      maxStreamsPerTenant: options.maxStreams ?? 20,
      maxStreamsPerProcess: options.maxStreamsPerProcess ?? 100,
      streamRecheckMs: 100,
      defaultRequestsPerMinute: 10_000,
      defaultStorageBytes: 1024 ** 3,
      failedAuthPerMinute: options.failedAuthPerMinute ?? 1000,
      trustProxy: options.trustProxy ?? false,
      defaultSubscriptions: 10,
      enableEchoTool: options.enableEchoTool ?? false,
      consolePublicUrl:
        options.consolePublicUrl === null
          ? undefined
          : (options.consolePublicUrl ?? "https://console.kerby.test"),
      insecureOAuthHosts: ["127.0.0.1"],
    },
  };
  const server = await serve(createApiApp(deps), { host: "127.0.0.1", port: 0 });
  cleanups.push(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;

  /** A tenant: a control-plane row, its `default` integration (every scope) and a key of it, and its own migrated database. */
  async function tenant(name: string, limits: Limits = {}) {
    const row = await insertTenant(control.db, { name, dbHost: "h", dbPort: 1, limits });
    await setTenantStatus(control.db, row.id, "active");
    const integration = await ensureDefaultIntegration(control.db, row.id);
    const { key, secret } = await createApiKey(control.db, row.id, integration.id);
    const database: TestTenant = await createTestTenant();
    cleanups.push(() => database[Symbol.asyncDispose]());
    urls.set(row.id, database.url);
    return {
      id: row.id,
      integration,
      key,
      secret,
      ctx: { tenantId: row.id, db: database.db },
      database,
    };
  }

  /** Another integration of the tenant, with `scopes`, and a key of it. */
  async function integration(tenantId: string, scopes: readonly Scope[]) {
    const made = await createIntegration(control.db, tenantId, {
      name: `integration-${crypto.randomUUID().slice(0, 8)}`,
      scopes,
    });
    const { secret } = await createApiKey(control.db, tenantId, made.id);
    return { id: made.id, secret };
  }

  const call = (
    secret: string | null,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        ...(secret ? { authorization: `Bearer ${secret}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  /** A person of the tenant, signed in on the console: the session token the console would forward. `ttlMs` < 0 is expired. */
  async function signIn(tenantId: string, ttlMs = 60_000): Promise<string> {
    const { id } = await insertConsoleUser(control.db, {
      tenantId,
      email: `${crypto.randomUUID()}@example.com`,
      passwordHash: "scrypt$17$8$1$c2FsdA==$aGFzaA==",
    });
    return createConsoleSession(control.db, { id, tenantId }, new Date(Date.now() + ttlMs));
  }
  return { control, blobs, deps, base, tenant, integration, call, keys, signIn };
}

const text = (value: string) => [{ type: "text", text: value }] as const;
const assistant = (value: string): AgentMessage => ({
  role: "assistant",
  model: "faux/faux-1",
  stopReason: "end",
  content: [...text(value)],
  native: { secret: "chain of thought" },
});

async function newConversation(
  h: Harness,
  secret: string,
  body: object = {},
): Promise<Conversation> {
  const response = await h.call(secret, "POST", "/v1/conversations", body);
  expect(response.status).toBe(201);
  return (await response.json()) as Conversation;
}

describe("authentication", () => {
  it("refuses a missing, malformed or unknown key; /healthz is open", async () => {
    const h = await harness();
    expect((await h.call(null, "POST", "/v1/conversations", {})).status).toBe(401);
    expect((await h.call("garbage", "POST", "/v1/conversations", {})).status).toBe(401);
    expect(
      (await h.call(`kb_000000000000_${"A".repeat(43)}`, "POST", "/v1/conversations", {})).status,
    ).toBe(401);
    expect((await h.call(null, "GET", "/healthz")).status).toBe(200);
  });

  it("refuses a revoked key and a suspended tenant", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    expect((await h.call(t.secret, "POST", "/v1/conversations", {})).status).toBe(201);
    await setTenantStatus(h.control.db, t.id, "suspended");
    const suspended = await h.call(t.secret, "POST", "/v1/conversations", {});
    expect(suspended.status).toBe(403);
    await setTenantStatus(h.control.db, t.id, "active");
    await revokeApiKey(h.control.db, t.id, t.key.id);
    expect((await h.call(t.secret, "POST", "/v1/conversations", {})).status).toBe(401);
  });

  it("trusts a verified key for the cache TTL and no longer", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    let clock = 1_000;
    const auth = createAuthenticator(h.control.db, 30_000, { now: () => clock });
    await expect(auth.authenticate(t.secret)).resolves.toEqual({
      tenantId: t.id,
      actor: `key:${t.key.id}`,
      integrationId: t.integration.id,
      scopes: new Set(["conversations", "judgments", "events", "tenant", "admin"]),
      visibility: "tenant",
      limits: {},
    });

    await setTenantStatus(h.control.db, t.id, "suspended");
    clock += 29_999;
    await expect(auth.authenticate(t.secret)).resolves.toBeDefined(); // still inside the TTL
    clock += 2;
    await expect(auth.authenticate(t.secret)).rejects.toThrow(/suspended/);
  });

  it("keeps at most its bound of credentials, forgetting the least recently used", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const b = await createApiKey(h.control.db, t.id, t.integration.id);
    const c = await createApiKey(h.control.db, t.id, t.integration.id);
    const auth = createAuthenticator(h.control.db, 60_000, { maxEntries: 2 });
    await auth.authenticate(t.secret);
    await auth.authenticate(b.secret);
    await auth.authenticate(t.secret); // a hit: b is now the least recently used
    await auth.authenticate(c.secret); // past the bound: b is forgotten
    await revokeApiKey(h.control.db, t.id, t.key.id);
    await revokeApiKey(h.control.db, t.id, b.key.id);
    // Both inside the TTL: the remembered key is still trusted, the forgotten one is looked up again and refused.
    await expect(auth.authenticate(t.secret)).resolves.toMatchObject({ tenantId: t.id });
    await expect(auth.authenticate(b.secret)).rejects.toThrow(/invalid API key/);
  });

  it("accepts a console session as the signed-in person's tenant, and ends with the session or the tenant", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const other = await h.tenant("other");
    const token = await h.signIn(t.id);
    const created = await h.call(token, "POST", "/v1/conversations", {});
    expect(created.status).toBe(201);
    // the tenant is the session's: the conversation is in acme's database, not the other's
    expect((await t.database.db.query("select 1 from conversations")).rowCount).toBe(1);
    expect((await other.database.db.query("select 1 from conversations")).rowCount).toBe(0);

    const auth = createAuthenticator(h.control.db, 0);
    await expect(auth.authenticate(token)).resolves.toMatchObject({
      tenantId: t.id,
      actor: expect.stringMatching(/^user:[0-9a-f-]{36}$/),
    });
    expect(
      (
        await h.call(
          `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`,
          "GET",
          "/v1/conversations",
        )
      ).status,
    ).toBe(401);
    expect((await h.call(await h.signIn(t.id, -1_000), "GET", "/v1/conversations")).status).toBe(
      401,
    );

    await setTenantStatus(h.control.db, t.id, "suspended");
    expect((await h.call(token, "GET", "/v1/conversations")).status).toBe(403);
  });
});

describe("conversations", () => {
  it("creates a conversation with the default model and system, and rejects other models", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const conversation = await newConversation(h, t.secret, { externalUserId: "user-1" });
    expect(conversation).toMatchObject({
      model: "faux/faux-1",
      system: "Be helpful.",
      externalUserId: "user-1",
    });
    expect(conversation.title).toBeNull();
    const other = await newConversation(h, t.secret, { model: "faux/other", system: "Terse." });
    expect(other).toMatchObject({ model: "faux/other", system: "Terse." });
    const bad = await h.call(t.secret, "POST", "/v1/conversations", { model: "gpt-9000" });
    expect(bad.status).toBe(400);
    expect((await bad.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "invalid_model" },
    });
  });

  it("posts a message: stored, turn enqueued, conversation busy until it is answered", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const { id } = await newConversation(h, t.secret);

    const posted = await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, {
      content: "hello",
    });
    expect(posted.status).toBe(202);
    expect((await posted.json()) as PostMessageResponse).toEqual({ seq: 1 });
    expect((await t.database.db.query("select 1 from absurd.t_turns")).rowCount).toBe(1);

    const view = (await (
      await h.call(t.secret, "GET", `/v1/conversations/${id}`)
    ).json()) as GetConversationResponse;
    expect(view.busy).toBe(true);
    expect(view.messages).toHaveLength(1);
    expect(view.messages[0]?.message).toEqual({ role: "user", content: [...text("hello")] });

    const second = await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, {
      content: "again",
    });
    expect(second.status).toBe(409);

    await completeTurnWith(t.ctx, h.blobs, id, [assistant("hi there")]);
    const after = (await (
      await h.call(t.secret, "GET", `/v1/conversations/${id}`)
    ).json()) as GetConversationResponse;
    expect(after.busy).toBe(false);
    expect(after.messages.map((m) => m.seq)).toEqual([1, 2]);
    // The harness's native payload never reaches a client.
    expect(JSON.stringify(after)).not.toContain("chain of thought");
    expect(
      (await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, { content: "thanks" }))
        .status,
    ).toBe(202);
  });

  it("returns 404 for unknown and malformed ids, and 400/413 for bad bodies", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    expect(
      (await h.call(t.secret, "GET", "/v1/conversations/6f1c1d0e-9d38-4d9e-8c8e-0d6a4d4f1b11"))
        .status,
    ).toBe(404);
    expect((await h.call(t.secret, "GET", "/v1/conversations/not-a-uuid")).status).toBe(404);
    expect(
      (
        await h.call(
          t.secret,
          "POST",
          "/v1/conversations/6f1c1d0e-9d38-4d9e-8c8e-0d6a4d4f1b11/messages",
          { content: "x" },
        )
      ).status,
    ).toBe(404);
    const { id } = await newConversation(h, t.secret);
    expect(
      (await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, { content: "" })).status,
    ).toBe(400);
    expect(
      (
        await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, {
          content: "x".repeat(5_000_000),
        })
      ).status,
    ).toBe(413);
  });
});

describe("browsing conversations", () => {
  type Listed = {
    conversations: {
      id: string;
      externalUserId: string | null;
      title: string | null;
      messageCount: number;
      updatedAt: string;
    }[];
    nextCursor: string | null;
  };
  const list = async (h: Harness, credential: string, query = ""): Promise<Listed> => {
    const response = await h.call(credential, "GET", `/v1/conversations${query}`);
    expect(response.status).toBe(200);
    return (await response.json()) as Listed;
  };
  const post = async (h: Harness, credential: string, id: string, content: string) =>
    expect(
      (await h.call(credential, "POST", `/v1/conversations/${id}/messages`, { content })).status,
    ).toBe(202);

  it("lists every conversation however it began, most recently active first, titled by its first message", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const person = await h.signIn(t.id);
    const fromApi = await newConversation(h, t.secret, { externalUserId: "u1" });
    await post(h, t.secret, fromApi.id, "  hello\n\n   world  ");
    const fromConsole = await newConversation(h, person, { externalUserId: "console:someone" });
    await post(h, person, fromConsole.id, "x".repeat(200));
    const empty = await newConversation(h, t.secret);
    // the API-made conversation is answered last, so it is the most recently active
    await completeTurnWith(t.ctx, h.blobs, fromApi.id, [assistant("hi")]);

    for (const credential of [t.secret, person]) {
      const { conversations, nextCursor } = await list(h, credential);
      expect(nextCursor).toBeNull();
      expect(conversations.map((c) => c.id)).toEqual([fromApi.id, empty.id, fromConsole.id]);
      const byId = new Map(conversations.map((c) => [c.id, c]));
      expect(byId.get(fromApi.id)).toMatchObject({
        title: "hello world",
        messageCount: 2,
        externalUserId: "u1",
      });
      expect(byId.get(fromConsole.id)).toMatchObject({
        title: `${"x".repeat(80)}…`,
        messageCount: 1,
      });
      expect(byId.get(empty.id)).toMatchObject({ title: null, messageCount: 0 });
      expect(conversations.every((c) => !("system" in c))).toBe(true);
    }
    expect((await list(h, t.secret, "?externalUserId=u1")).conversations.map((c) => c.id)).toEqual([
      fromApi.id,
    ]);
  });

  it("pages by cursor without repeating or skipping, and refuses a cursor it did not make", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const made: string[] = [];
    for (let i = 0; i < 5; i++) made.push((await newConversation(h, t.secret)).id);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Listed = await list(
        h,
        t.secret,
        `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      expect(page.conversations.length).toBeLessThanOrEqual(2);
      seen.push(...page.conversations.map((c) => c.id));
      cursor = page.nextCursor;
    } while (cursor);
    // newest first: creation order reversed
    expect(seen).toEqual(made.toReversed());

    for (const query of ["?cursor=nonsense", "?limit=0", "?limit=101"]) {
      expect((await h.call(t.secret, "GET", `/v1/conversations${query}`)).status, query).toBe(400);
    }
  });

  it("shows a tenant only its own conversations", async () => {
    const h = await harness();
    const a = await h.tenant("a");
    const b = await h.tenant("b");
    const mine = await newConversation(h, a.secret);
    await newConversation(h, b.secret);
    expect((await list(h, a.secret)).conversations.map((c) => c.id)).toEqual([mine.id]);
    expect((await list(h, await h.signIn(b.id))).conversations).toHaveLength(1);
    expect((await h.call(await h.signIn(b.id), "GET", `/v1/conversations/${mine.id}`)).status).toBe(
      404,
    );
  });
});

describe("tenant isolation", () => {
  it("one tenant's key cannot read, write or stream another tenant's conversation", async () => {
    const h = await harness();
    const a = await h.tenant("a");
    const b = await h.tenant("b");
    const { id } = await newConversation(h, a.secret);
    await h.call(a.secret, "POST", `/v1/conversations/${id}/messages`, { content: "a's secret" });

    expect((await h.call(b.secret, "GET", `/v1/conversations/${id}`)).status).toBe(404);
    expect(
      (await h.call(b.secret, "POST", `/v1/conversations/${id}/messages`, { content: "intrusion" }))
        .status,
    ).toBe(404);
    expect((await h.call(b.secret, "GET", `/v1/conversations/${id}/events`)).status).toBe(404);
    // and nothing leaked in either direction
    expect((await b.database.db.query("select 1 from conversations")).rowCount).toBe(0);
    expect((await a.database.db.query("select 1 from messages")).rowCount).toBe(1);
  });
});

/** Read server-sent events until `count` data events arrived (or the stream ends). */
async function readEvents(
  response: Response,
  count: number,
): Promise<{ id: string | null; event: EventEnvelope }[]> {
  const reader = response.body?.getReader() ?? expect.fail("no body");
  const decoder = new TextDecoder();
  const found: { id: string | null; event: EventEnvelope }[] = [];
  let buffer = "";
  while (found.length < count) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = block.split("\n").find((line) => line.startsWith("data: "));
      if (!data) continue;
      const id =
        block
          .split("\n")
          .find((line) => line.startsWith("id: "))
          ?.slice(4) ?? null;
      found.push({ id, event: JSON.parse(data.slice(6)) as EventEnvelope });
    }
  }
  await reader.cancel();
  return found;
}

describe("event stream", () => {
  it("replays persisted messages, then delivers live events and new messages in order", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const { id } = await newConversation(h, t.secret);
    await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, { content: "hello" });

    const controller = new AbortController();
    const response = await fetch(`${h.base}/v1/conversations/${id}/events`, {
      headers: { authorization: `Bearer ${t.secret}` },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reading = readEvents(response, 4);

    // A live delta, then the persisted answer.
    await sleep(300);
    await notifyLive(t.ctx.db, id, {
      v: 1,
      conversationId: id,
      runId: "r1",
      seq: 2,
      at: new Date().toISOString(),
      event: { type: "text_delta", text: "hi " },
    });
    await completeTurnWith(t.ctx, h.blobs, id, [assistant("hi there")]);
    await notifyLive(t.ctx.db, id, {
      v: 1,
      conversationId: id,
      runId: "r1",
      seq: 2,
      at: new Date().toISOString(),
      event: { type: "run_end", reason: "done" },
    });

    const events = await reading;
    expect(events.map((e) => [e.id, e.event.event.type])).toEqual([
      ["1", "message_end"],
      [null, "text_delta"],
      ["2", "message_end"],
      [null, "run_end"],
    ]);
    expect(events[0]?.event.event).toMatchObject({ message: { role: "user" } });
    expect(JSON.stringify(events)).not.toContain("chain of thought");
    controller.abort();
  });

  it("resumes after Last-Event-ID without repeating messages", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const { id } = await newConversation(h, t.secret);
    await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, { content: "hello" });
    await completeTurnWith(t.ctx, h.blobs, id, [assistant("one"), assistant("two")]);

    const response = await h.call(t.secret, "GET", `/v1/conversations/${id}/events`, undefined, {
      "last-event-id": "2",
    });
    const events = await readEvents(response, 1);
    expect(events.map((e) => e.id)).toEqual(["3"]);
    expect(events[0]?.event.event).toMatchObject({ message: { content: [{ text: "two" }] } });
  });

  it("leaves the model's reasoning out of the stream unless the request asks for it", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const { id } = await newConversation(h, t.secret);
    await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, { content: "hello" });

    const open = (query: string) =>
      h.call(t.secret, "GET", `/v1/conversations/${id}/events${query}`);
    const [plain, asked] = await Promise.all([open(""), open("?include=thinking")]);
    const plainEvents = readEvents(plain, 2);
    const askedEvents = readEvents(asked, 4);
    await sleep(300);
    const live = (event: EventEnvelope["event"]) =>
      notifyLive(t.ctx.db, id, {
        v: 1,
        conversationId: id,
        runId: "r1",
        seq: 2,
        at: new Date().toISOString(),
        event,
      });
    await live({ type: "thinking_delta", text: "hm" });
    await live({ type: "thinking_end", text: "hm" });
    await live({ type: "run_end", reason: "done" });

    expect((await plainEvents).map((e) => e.event.event.type)).toEqual(["message_end", "run_end"]);
    expect((await askedEvents).map((e) => e.event.event.type)).toEqual([
      "message_end",
      "thinking_delta",
      "thinking_end",
      "run_end",
    ]);
  });

  it("refuses an include it does not know", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const { id } = await newConversation(h, t.secret);
    const response = await h.call(
      t.secret,
      "GET",
      `/v1/conversations/${id}/events?include=secrets`,
    );
    expect(response.status).toBe(400);
  });

  it("shares one LISTEN connection among a tenant's streams and releases it when the last client goes away", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const conversations = [await newConversation(h, t.secret), await newConversation(h, t.secret)];
    const listening = async () =>
      (
        await t.ctx.db.query<{ n: number }>(
          "select count(*)::int as n from pg_stat_activity where application_name = $1 and datname = current_database()",
          [LISTEN_APPLICATION_NAME],
        )
      ).rows[0]?.n;
    const controllers = Array.from({ length: 6 }, () => new AbortController());
    for (const [i, controller] of controllers.entries()) {
      const response = await fetch(
        `${h.base}/v1/conversations/${conversations[i % 2]?.id}/events`,
        { headers: { authorization: `Bearer ${t.secret}` }, signal: controller.signal },
      );
      await response.body?.getReader().read(); // the stream is open
    }
    expect(await listening()).toBe(1);
    for (const controller of controllers.slice(1)) controller.abort();
    await sleep(200);
    expect(await listening()).toBe(1);
    controllers[0]?.abort();
    for (let i = 0; i < 40 && (await listening()) !== 0; i++) await sleep(50);
    expect(await listening()).toBe(0);
  });
});

describe("trace", () => {
  const entry = (n: number, event: GetTraceResponse["events"][number]["event"]) => ({
    runId: "run-1",
    attempt: 1,
    n,
    at: "2026-11-23T10:00:00.000Z",
    event,
  });

  it("returns what the runs reported, with the reasoning, and pages through it", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const { id } = await newConversation(h, t.secret);
    await appendTrace(t.ctx, h.blobs, id, [
      entry(1, { type: "run_start" }),
      entry(2, { type: "thinking_end", text: "check the order first" }),
    ]);
    await appendTrace(t.ctx, h.blobs, id, [entry(3, { type: "run_end", reason: "done" })]);

    const all = (await (
      await h.call(t.secret, "GET", `/v1/conversations/${id}/trace`)
    ).json()) as GetTraceResponse;
    expect(all.nextAfter).toBeNull();
    expect(all.events.map((e) => e.event.type)).toEqual(["run_start", "thinking_end", "run_end"]);
    expect(all.events[1]?.event).toEqual({ type: "thinking_end", text: "check the order first" });

    const first = (await (
      await h.call(t.secret, "GET", `/v1/conversations/${id}/trace?limit=1`)
    ).json()) as GetTraceResponse;
    expect(first.events).toHaveLength(2);
    expect(first.nextAfter).not.toBeNull();
    const rest = (await (
      await h.call(t.secret, "GET", `/v1/conversations/${id}/trace?after=${first.nextAfter}`)
    ).json()) as GetTraceResponse;
    expect(rest.events.map((e) => e.n)).toEqual([3]);
  });

  it("is a 404 for another tenant's conversation, and a 400 for a bad page", async () => {
    const h = await harness();
    const a = await h.tenant("a");
    const b = await h.tenant("b");
    const { id } = await newConversation(h, a.secret);
    expect((await h.call(b.secret, "GET", `/v1/conversations/${id}/trace`)).status).toBe(404);
    expect((await h.call(a.secret, "GET", `/v1/conversations/${id}/trace?limit=0`)).status).toBe(
      400,
    );
    expect((await h.call(a.secret, "GET", `/v1/conversations/${id}/trace?after=-1`)).status).toBe(
      400,
    );
  });
});

describe("event stream limits", () => {
  const open = (h: Harness, secret: string, id: string, signal?: AbortSignal) =>
    fetch(`${h.base}/v1/conversations/${id}/events`, {
      headers: { authorization: `Bearer ${secret}` },
      ...(signal ? { signal } : {}),
    });

  it("caps open streams per tenant and frees a slot when one closes", async () => {
    const h = await harness({ maxStreams: 2 });
    const t = await h.tenant("acme");
    const other = await h.tenant("other");
    const { id } = await newConversation(h, t.secret);
    const { id: otherId } = await newConversation(h, other.secret);
    const first = new AbortController();
    const a = await open(h, t.secret, id, first.signal);
    const b = await open(h, t.secret, id);
    expect([a.status, b.status]).toEqual([200, 200]);
    const refused = await open(h, t.secret, id);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { code: "too_many_streams" } });
    // another tenant is not affected
    expect((await open(h, other.secret, otherId)).status).toBe(200);

    first.abort();
    await a.body?.cancel().catch(() => {});
    let status = 429;
    for (let i = 0; i < 40 && status === 429; i++) {
      await sleep(50);
      const retry = await open(h, t.secret, id);
      status = retry.status;
      await retry.body?.cancel().catch(() => {});
    }
    expect(status).toBe(200);
    await b.body?.cancel().catch(() => {});
  });

  it("caps open streams per process across tenants with a 503, and frees a slot when one closes", async () => {
    const h = await harness({ maxStreams: 2, maxStreamsPerProcess: 3 });
    const t = await h.tenant("acme");
    const other = await h.tenant("other");
    const { id } = await newConversation(h, t.secret);
    const { id: otherId } = await newConversation(h, other.secret);
    const first = new AbortController();
    const opened = [
      await open(h, t.secret, id, first.signal),
      await open(h, t.secret, id),
      await open(h, other.secret, otherId),
    ];
    expect(opened.map((r) => r.status)).toEqual([200, 200, 200]);
    // `other` is under its own cap, but the process is full.
    const refused = await open(h, other.secret, otherId);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({
      error: {
        code: "server_busy",
        message: expect.stringMatching(/maximum of 3 open event streams/),
      },
    });

    first.abort();
    await opened[0]?.body?.cancel().catch(() => {});
    let status = 503;
    for (let i = 0; i < 40 && status === 503; i++) {
      await sleep(50);
      const retry = await open(h, other.secret, otherId);
      status = retry.status;
      await retry.body?.cancel().catch(() => {});
    }
    expect(status).toBe(200);
    for (const response of opened.slice(1)) await response.body?.cancel().catch(() => {});
  });

  it.each([
    ["its key is revoked", (h: Harness, t: Tenant) => revokeApiKey(h.control.db, t.id, t.key.id)],
    [
      "its tenant is suspended",
      (h: Harness, t: Tenant) => setTenantStatus(h.control.db, t.id, "suspended"),
    ],
  ])("ends an open stream when %s", async (_name, stop) => {
    const h = await harness();
    const t = await h.tenant("acme");
    const { id } = await newConversation(h, t.secret);
    const response = await open(h, t.secret, id);
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    await reader?.read(); // open
    await stop(h, t);
    const ended = await Promise.race([
      (async () => {
        for (;;) if ((await reader?.read())?.done !== false) return true;
      })(),
      sleep(5000).then(() => false),
    ]);
    expect(ended).toBe(true);
  });
});

describe("model keys (bring your own key)", () => {
  const KEY = "sk-ant-api03-0123456789abcdef";

  it("stores a key sealed, lists providers without the key, and removes it", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    const put = await h.call(t.secret, "PUT", "/v1/model-keys/anthropic", { apiKey: KEY });
    expect(put.status).toBe(204);

    const list = await h.call(t.secret, "GET", "/v1/model-keys");
    const body = await list.text();
    expect(JSON.parse(body)).toMatchObject({ keys: [{ provider: "anthropic" }] });
    expect(body).not.toContain(KEY);

    const stored = await h.control.db.query<{ ciphertext: Buffer }>(
      "select ciphertext from tenant_secrets",
    );
    expect(stored.rows[0]?.ciphertext.includes(Buffer.from(KEY))).toBe(false);
    const opener = createOpener([h.keys.privateKey]);
    expect(await readModelKey(h.control.db, opener, t.id, "anthropic")).toBe(KEY);

    const audit = await h.control.db.query("select actor, action, detail from audit_log");
    expect(audit.rows).toEqual([
      {
        actor: expect.stringMatching(/^key:/),
        action: "model_key.set",
        detail: { provider: "anthropic" },
      },
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain(KEY);

    expect((await h.call(t.secret, "DELETE", "/v1/model-keys/anthropic")).status).toBe(204);
    expect((await h.call(t.secret, "DELETE", "/v1/model-keys/anthropic")).status).toBe(404);
    expect(await (await h.call(t.secret, "GET", "/v1/model-keys")).json()).toEqual({ keys: [] });
  });

  it("keeps one tenant's keys invisible to another", async () => {
    const h = await harness({ keyless: [] });
    const a = await h.tenant("a");
    const b = await h.tenant("b");
    await h.call(a.secret, "PUT", "/v1/model-keys/openai", { apiKey: KEY });
    expect(await (await h.call(b.secret, "GET", "/v1/model-keys")).json()).toEqual({ keys: [] });
    expect((await h.call(b.secret, "DELETE", "/v1/model-keys/openai")).status).toBe(404);
    expect(await (await h.call(a.secret, "GET", "/v1/model-keys")).json()).toMatchObject({
      keys: [{ provider: "openai" }],
    });
  });

  it("requires a valid API key and a well-formed provider and key", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    expect((await h.call(null, "PUT", "/v1/model-keys/openai", { apiKey: KEY })).status).toBe(401);
    expect((await h.call(null, "GET", "/v1/model-keys")).status).toBe(401);
    for (const apiKey of ["short", "has space in it", "line\nbreak-key-123", "é".repeat(20)]) {
      expect((await h.call(t.secret, "PUT", "/v1/model-keys/openai", { apiKey })).status).toBe(400);
    }
    expect(await (await h.call(t.secret, "GET", "/v1/model-keys")).json()).toEqual({ keys: [] });
  });

  it("refuses a conversation on a provider the tenant has no key for, until it adds one", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    const refused = await h.call(t.secret, "POST", "/v1/conversations", { model: "anthropic/x" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: {
        code: "invalid_model",
        message: expect.stringContaining("PUT /v1/model-keys/anthropic"),
      },
    });
    await h.call(t.secret, "PUT", "/v1/model-keys/anthropic", { apiKey: KEY });
    expect(
      (await h.call(t.secret, "POST", "/v1/conversations", { model: "anthropic/x" })).status,
    ).toBe(201);
    // another provider is still refused
    expect(
      (await h.call(t.secret, "POST", "/v1/conversations", { model: "openai/x" })).status,
    ).toBe(400);
  });

  it("refuses a provider the harness does not support, naming the supported ones", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    for (const provider of ["nope", "Open_AI"]) {
      const refused = await h.call(t.secret, "PUT", `/v1/model-keys/${provider}`, { apiKey: KEY });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({
        error: {
          code: "unknown_provider",
          message: "unknown model provider; supported: anthropic, openai, opencode, typesafe",
        },
      });
    }
    expect(await (await h.call(t.secret, "GET", "/v1/model-keys")).json()).toEqual({ keys: [] });
  });

  it("caps how many providers one tenant can store", async () => {
    const providers = Array.from({ length: 33 }, (_, i) => `p${i}`);
    const h = await harness({ keyless: [], providers });
    const t = await h.tenant("acme");
    for (const provider of providers.slice(0, 32)) {
      expect(
        (await h.call(t.secret, "PUT", `/v1/model-keys/${provider}`, { apiKey: KEY })).status,
      ).toBe(204);
    }
    expect((await h.call(t.secret, "PUT", "/v1/model-keys/p32", { apiKey: KEY })).status).toBe(409);
  });
});

describe("a provider behind a keyless gateway (ADR 0029)", () => {
  const gateway = (overrides: object) =>
    harness({
      catalog: catalogInForce({ overrides: parseProviderOverrides(JSON.stringify(overrides)) }),
      // As Pi's model data says: OpenCode's Claude models speak Anthropic Messages, the rest OpenAI chat.
      chatProtocol: async (_provider, modelId) =>
        modelId.startsWith("claude") ? "anthropic" : "openai-chat",
    });

  it("needs no key, takes none, and refuses what the gateway does not serve, saying why", async () => {
    const h = await gateway({
      opencode: { auth: "none", baseUrls: { "openai-chat": "https://gateway.test/opencode/v1" } },
    });
    const t = await h.tenant("acme");
    const create = (model: string) => h.call(t.secret, "POST", "/v1/conversations", { model });

    expect((await create("opencode/deepseek-v4.1-flash")).status).toBe(201);
    const claude = await create("opencode/claude-sonnet-5");
    expect(claude.status).toBe(400);
    expect(await claude.json()).toMatchObject({
      error: {
        code: "invalid_model",
        message:
          '"opencode/claude-sonnet-5" speaks the Anthropic Messages API, which this install does not offer for "opencode" (it offers OpenAI chat)',
      },
    });
    const judgment = await h.call(t.secret, "POST", "/v1/judgments", {
      model: "opencode/jev-1.14",
      state: "s",
      questions: { q: { type: "noul", instructions: "Is it?" } },
    });
    expect(await judgment.json()).toMatchObject({
      error: { code: "invalid_model", message: expect.stringContaining("System One API") },
    });
    const search = await h.call(t.secret, "PUT", "/v1/search/settings", {
      embeddingModel: "opencode/text-embedding-3-small",
    });
    expect(await search.json()).toMatchObject({
      error: { code: "invalid_model", message: expect.stringContaining("OpenAI embeddings API") },
    });

    const key = await h.call(t.secret, "PUT", "/v1/model-keys/opencode", {
      apiKey: "sk-opencode-0123456789",
    });
    expect(key.status).toBe(409);
    expect(await key.json()).toMatchObject({ error: { code: "provided_by_install" } });
    // Every other provider still takes the tenant's own key.
    expect(
      (await h.call(t.secret, "PUT", "/v1/model-keys/anthropic", { apiKey: "sk-ant-0123456789" }))
        .status,
    ).toBe(204);
  });

  it("under auth key, a moved base URL still needs the tenant's key", async () => {
    const h = await gateway({
      typesafe: { baseUrls: { systemone: "http://stand-in.test:9000" } },
    });
    const t = await h.tenant("acme");
    const response = await h.call(t.secret, "POST", "/v1/conversations", {
      model: "opencode/deepseek-v4.1-flash",
    });
    expect(await response.json()).toMatchObject({
      error: {
        code: "invalid_model",
        message: expect.stringContaining('no model key for provider "opencode"'),
      },
    });
  });
});

describe("paged reads", () => {
  /** A conversation of `count` messages: one question and its answers. */
  async function longConversation(h: Harness, t: Tenant, count: number) {
    const { id } = await newConversation(h, t.secret);
    await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, { content: "go" });
    await completeTurnWith(
      t.ctx,
      h.blobs,
      id,
      Array.from({ length: count - 1 }, (_, i) => assistant(`answer ${i + 2}`)),
    );
    return id;
  }

  it("pages a conversation with after and limit, and says where the next page starts", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const id = await longConversation(h, t, 250);
    const page = async (query: string) => {
      const response = await h.call(t.secret, "GET", `/v1/conversations/${id}${query}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as GetConversationResponse;
      return { seqs: body.messages.map((m) => m.seq), nextAfter: body.nextAfter };
    };
    const first = await page("");
    expect(first.seqs).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(first.nextAfter).toBe(100);
    const rest = await page("?after=100&limit=500");
    expect(rest.seqs).toEqual(Array.from({ length: 150 }, (_, i) => i + 101));
    expect(rest.nextAfter).toBeNull();
    expect(await page("?after=248&limit=2")).toEqual({ seqs: [249, 250], nextAfter: null });
    expect(await page("?after=247&limit=2")).toEqual({ seqs: [248, 249], nextAfter: 249 });
    expect(await page("?after=250")).toEqual({ seqs: [], nextAfter: null });
    for (const bad of ["?limit=0", "?limit=501", "?after=-1", "?after=x", "?limit=1.5"]) {
      const response = await h.call(t.secret, "GET", `/v1/conversations/${id}${bad}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
    }
  });

  it("replays a conversation longer than one page over the event stream, in order", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const id = await longConversation(h, t, 250);
    const response = await h.call(t.secret, "GET", `/v1/conversations/${id}/events`, undefined, {
      "last-event-id": "20",
    });
    const events = await readEvents(response, 230);
    expect(events.map((e) => Number(e.id))).toEqual(Array.from({ length: 230 }, (_, i) => i + 21));
  });
});

describe("request rate limit", () => {
  it("refuses a tenant's requests with 429 once its bucket is empty, without touching another tenant", async () => {
    const h = await harness();
    const t = await h.tenant("acme", { requestsPerMinute: 3 });
    const other = await h.tenant("other", { requestsPerMinute: 3 });
    for (let i = 0; i < 3; i++)
      expect((await h.call(t.secret, "GET", "/v1/model-keys")).status).toBe(200);
    const refused = await h.call(t.secret, "GET", "/v1/model-keys");
    expect(refused.status).toBe(429);
    // One token comes back every 20 s at 3 a minute.
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(20);
    expect(await refused.json()).toMatchObject({ error: { code: "rate_limited" } });
    expect((await h.call(other.secret, "GET", "/v1/model-keys")).status).toBe(200);
  });
});

describe("failed authentication limit", () => {
  it("refuses an address that keeps failing, before any key lookup", async () => {
    const h = await harness({ failedAuthPerMinute: 3 });
    const t = await h.tenant("acme");
    for (const key of [null, "garbage", `kb_000000000000_${"A".repeat(43)}`])
      expect((await h.call(key, "GET", "/v1/model-keys")).status).toBe(401);
    // Even a valid key from that address is refused now: the address is what is limited.
    const refused = await h.call(t.secret, "GET", "/v1/model-keys");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await refused.json()).toMatchObject({ error: { code: "rate_limited" } });
    // Without TRUST_PROXY a forwarded address is ignored: anyone can send the header.
    const spoofed = await h.call(t.secret, "GET", "/v1/model-keys", undefined, {
      "x-forwarded-for": "198.51.100.7",
    });
    expect(spoofed.status).toBe(429);
  });

  it("holds under a concurrent burst of bad keys: only about the limit's worth are looked up", async () => {
    const h = await harness({ failedAuthPerMinute: 3 });
    const bad = (i: number) => `kb_${i.toString(16).padStart(12, "0")}_${"A".repeat(43)}`;
    const statuses = await Promise.all(
      Array.from(
        { length: 24 },
        async (_, i) => (await h.call(bad(i), "GET", "/v1/model-keys")).status,
      ),
    );
    // Lookups that were already running when the limit ran out still finish: at most one turn's worth beyond it.
    const looked = statuses.filter((status) => status === 401).length;
    expect(looked).toBeGreaterThanOrEqual(3);
    expect(looked).toBeLessThanOrEqual(3 + LOOKUPS_PER_ADDRESS - 1);
    expect(statuses.filter((status) => status === 429)).toHaveLength(24 - looked);
  });

  it("charges nothing for a key that verifies, looked up or cached", async () => {
    const h = await harness({ failedAuthPerMinute: 2, authCacheMs: 60_000 });
    const t = await h.tenant("acme");
    const other = await createApiKey(h.control.db, t.id, t.integration.id);
    // Lookups of good keys count no failure, however many run at once.
    const statuses = await Promise.all(
      [t.secret, other.secret, t.secret, other.secret].map(
        async (secret) => (await h.call(secret, "GET", "/v1/model-keys")).status,
      ),
    );
    expect(statuses).toEqual([200, 200, 200, 200]);
    for (let i = 0; i < 5; i++)
      expect((await h.call(t.secret, "GET", "/v1/model-keys")).status).toBe(200);
    // The whole budget is still there for mistakes.
    for (const key of ["garbage", "garbage"])
      expect((await h.call(key, "GET", "/v1/model-keys")).status).toBe(401);
    expect((await h.call(t.secret, "GET", "/v1/model-keys")).status).toBe(429);
  });

  it("lets many concurrent requests with one key the cache does not hold yet share one lookup", async () => {
    const h = await harness({ failedAuthPerMinute: 2, authCacheMs: 60_000 });
    const t = await h.tenant("acme");
    // A client starting many requests at once on a cold cache is not an address failing to authenticate.
    const statuses = await Promise.all(
      Array.from(
        { length: 10 },
        async () => (await h.call(t.secret, "GET", "/v1/model-keys")).status,
      ),
    );
    expect(statuses).toEqual(Array.from({ length: 10 }, () => 200));
  });

  it("lets many good keys at once from one address through, past the failure limit", async () => {
    const h = await harness({ failedAuthPerMinute: 2 });
    const t = await h.tenant("acme");
    const keys = [t.secret];
    for (let i = 0; i < 11; i++)
      keys.push((await createApiKey(h.control.db, t.id, t.integration.id)).secret);
    // One integration holding many keys, or the console forwarding many people's sessions: not failures.
    const statuses = await Promise.all(
      keys.map(async (key) => (await h.call(key, "GET", "/v1/model-keys")).status),
    );
    expect(statuses).toEqual(keys.map(() => 200));
  });

  it("behind a trusted proxy, limits the left-most X-Forwarded-For address", async () => {
    const h = await harness({ failedAuthPerMinute: 2, trustProxy: true });
    const t = await h.tenant("acme");
    const from = (address: string) => ({ "x-forwarded-for": `${address}, 10.0.0.1` });
    for (let i = 0; i < 2; i++)
      expect(
        (await h.call("garbage", "GET", "/v1/model-keys", undefined, from("203.0.113.1"))).status,
      ).toBe(401);
    expect(
      (await h.call(t.secret, "GET", "/v1/model-keys", undefined, from("203.0.113.1"))).status,
    ).toBe(429);
    expect(
      (await h.call(t.secret, "GET", "/v1/model-keys", undefined, from("203.0.113.2"))).status,
    ).toBe(200);
  });
});

describe("storage quota", () => {
  it("refuses a message past the tenant's quota with 413; an admitted turn still finishes", async () => {
    const h = await harness();
    const t = await h.tenant("acme", { storageBytes: 200 });
    const { id } = await newConversation(h, t.secret);
    expect(
      (await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, { content: "hello" }))
        .status,
    ).toBe(202);
    // The answer takes the tenant past its quota: it is stored all the same.
    await completeTurnWith(t.ctx, h.blobs, id, [assistant("x".repeat(300))]);
    const view = (await (
      await h.call(t.secret, "GET", `/v1/conversations/${id}`)
    ).json()) as GetConversationResponse;
    expect(view.messages).toHaveLength(2);
    const refused = await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, {
      content: "more",
    });
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ error: { code: "storage_quota_exceeded" } });
    expect((await t.database.db.query("select 1 from messages")).rowCount).toBe(2);
  });
});

describe("judgments", () => {
  const KEY = "ts-key-0123456789abcdef";
  const questions = { billing: { type: "noul", instructions: "Is `ticket` about billing?" } };
  const body = { state: { ticket: "I was charged twice." }, questions };
  const answered = {
    type: "answered",
    model: "jev-2026-01",
    answers: { billing: { type: "noul", probability: 0.97 } },
    usage: { inputTokens: 120, outputTokens: 12 },
  } as const;

  /** Claim and run the tenant's queued judgment the way a worker would, with `handler` as its body. */
  async function work(t: Tenant, handler: TaskHandlers["run-judgment"]) {
    const executor = createTenantExecutor(t.ctx.db, { "run-judgment": handler }, { workerId: "w" });
    for (const task of (await executor.claim(5)).tasks) await executor.execute(task);
  }

  const submit = async (h: Harness, t: Tenant, request: object = body) => {
    const response = await h.call(t.secret, "POST", "/v1/judgments", request);
    return { response, json: (await response.json()) as { id: string } };
  };

  it("takes a key for a judgment provider like any other", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    expect((await h.call(t.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: KEY })).status).toBe(
      204,
    );
    expect(await (await h.call(t.secret, "GET", "/v1/model-keys")).json()).toMatchObject({
      keys: [{ provider: "typesafe" }],
    });
  });

  it("lets one OpenCode key serve both decisions and conversations", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    await h.call(t.secret, "PUT", "/v1/model-keys/opencode", { apiKey: KEY });

    const { response, json } = await submit(h, t, { ...body, model: "opencode/jev-1.14" });
    expect(response.status).toBe(202);
    expect(await (await h.call(t.secret, "GET", `/v1/judgments/${json.id}`)).json()).toMatchObject({
      status: "pending",
      model: "opencode/jev-1.14",
    });
    // The same provider is still a chat provider: its key opens a conversation.
    expect(
      (await h.call(t.secret, "POST", "/v1/conversations", { model: "opencode/claude-opus-5-5" }))
        .status,
    ).toBe(201);
  });

  it("refuses a judgment until the tenant has a key, then queues it and answers when a worker has run it", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    const refused = await submit(h, t);
    expect(refused.response.status).toBe(400);
    expect(refused.json).toMatchObject({
      error: {
        code: "invalid_model",
        message: expect.stringContaining("PUT /v1/model-keys/typesafe"),
      },
    });

    await h.call(t.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: KEY });
    const { response, json } = await submit(h, t);
    expect(response.status).toBe(202);
    const pending = await h.call(t.secret, "GET", `/v1/judgments/${json.id}`);
    expect(pending.status).toBe(200);
    expect(await pending.json()).toEqual({
      id: json.id,
      status: "pending",
      model: "typesafe/jev-latest",
      createdAt: expect.any(String),
      prompt: null,
    });

    await work(t, async () => answered);
    expect(await (await h.call(t.secret, "GET", `/v1/judgments/${json.id}`)).json()).toEqual({
      id: json.id,
      status: "answered",
      model: "typesafe/jev-latest",
      createdAt: expect.any(String),
      prompt: null,
      servedModel: "jev-2026-01",
      answers: answered.answers,
      usage: answered.usage,
    });
  });

  it("reports a provider's refusal as refused, and gives no detail of a task that ran out of attempts", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    await h.call(t.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: KEY });

    const a = await submit(h, t);
    await work(t, async () => ({ type: "refused", error: "TypeSafe rejected the API key" }));
    expect(
      await (await h.call(t.secret, "GET", `/v1/judgments/${a.json.id}`)).json(),
    ).toMatchObject({
      status: "refused",
      error: "TypeSafe rejected the API key",
    });

    const b = await submit(h, t);
    await t.ctx.db.query("update absurd.t_turns set max_attempts = 1 where task_id = $1", [
      b.json.id,
    ]);
    await work(t, async () => {
      throw new Error("connect failed to 10.0.0.7");
    });
    const failed = await h.call(t.secret, "GET", `/v1/judgments/${b.json.id}`);
    expect(await failed.json()).toMatchObject({ status: "failed" });
    expect(
      JSON.stringify(await (await h.call(t.secret, "GET", `/v1/judgments/${b.json.id}`)).json()),
    ).not.toContain("10.0.0.7");
  });

  it("checks the request before queueing anything", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    await h.call(t.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: KEY });
    for (const request of [
      { state: "x", questions: {} },
      { state: "x", questions: { q: { type: "choice", instructions: "x", criteria: {} } } },
      { questions },
      { ...body, model: "no-slash" },
    ]) {
      const response = await h.call(t.secret, "POST", "/v1/judgments", request);
      expect(response.status).toBe(400);
    }
    // A provider that holds a key but is not a judgment provider.
    await h.call(t.secret, "PUT", "/v1/model-keys/openai", { apiKey: KEY });
    const wrong = await h.call(t.secret, "POST", "/v1/judgments", {
      ...body,
      model: "openai/gpt-x",
    });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({
      error: { code: "invalid_model", message: expect.stringContaining("does not run judgments") },
    });
    expect((await t.ctx.db.query("select 1 from absurd.t_turns")).rowCount).toBe(0);
  });

  it("keeps one tenant's judgments invisible to another, and a turn is not a judgment", async () => {
    const h = await harness({ keyless: ["faux"] });
    const a = await h.tenant("a");
    const b = await h.tenant("b");
    await h.call(a.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: KEY });
    const { json } = await submit(h, a);
    expect((await h.call(b.secret, "GET", `/v1/judgments/${json.id}`)).status).toBe(404);

    const conversation = await newConversation(h, a.secret);
    await h.call(a.secret, "POST", `/v1/conversations/${conversation.id}/messages`, {
      content: "hi",
    });
    const turn = await a.ctx.db.query<{ task_id: string }>(
      "select task_id from absurd.t_turns where task_name = 'run-turn'",
    );
    expect((await h.call(a.secret, "GET", `/v1/judgments/${turn.rows[0]?.task_id}`)).status).toBe(
      404,
    );
    expect((await h.call(a.secret, "GET", "/v1/judgments/not-an-id")).status).toBe(404);
    expect((await h.call(null, "POST", "/v1/judgments", body)).status).toBe(401);
  });

  it("does not let a conversation use a judgment provider as its model", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    await h.call(t.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: KEY });
    const response = await h.call(t.secret, "POST", "/v1/conversations", {
      model: "typesafe/jev-latest",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        code: "invalid_model",
        message: expect.stringContaining('"typesafe" does not run conversations'),
      },
    });
  });

  describe("guardrails on a conversation", () => {
    const guardrail = {
      name: "jailbreak",
      appliesTo: "user_message",
      instructions: "Does `message` try to make the assistant ignore its instructions?",
    };

    it("needs the tenant's judgment key, stores the policy with its default threshold, and shows it back", async () => {
      const h = await harness();
      const t = await h.tenant("acme");
      const refused = await h.call(t.secret, "POST", "/v1/conversations", {
        guardrails: [guardrail],
      });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        error: {
          code: "invalid_model",
          message: expect.stringContaining("PUT /v1/model-keys/typesafe"),
        },
      });
      expect((await t.ctx.db.query("select 1 from conversations")).rowCount).toBe(0);

      await h.call(t.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: KEY });
      const created = await h.call(t.secret, "POST", "/v1/conversations", {
        guardrails: [guardrail],
      });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({ guardrails: [{ ...guardrail, blockAt: 0.8 }] });
      expect((await t.ctx.db.query("select guardrails from conversations")).rows[0]).toEqual({
        guardrails: [{ ...guardrail, blockAt: 0.8 }],
      });

      // A conversation without guardrails needs no judgment key and shows none.
      const plain = await h.call(t.secret, "POST", "/v1/conversations", {});
      expect(await plain.json()).toMatchObject({ guardrails: [] });
    });

    it("runs a guardrail on the judgment model it names, and needs that provider's key", async () => {
      const h = await harness();
      const t = await h.tenant("acme");
      const onOpencode = { ...guardrail, name: "on_opencode", model: "opencode/jev-1.14" };
      await h.call(t.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: KEY });

      const refused = await h.call(t.secret, "POST", "/v1/conversations", {
        guardrails: [guardrail, onOpencode],
      });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        error: { message: expect.stringContaining("PUT /v1/model-keys/opencode") },
      });
      const wrong = await h.call(t.secret, "POST", "/v1/conversations", {
        guardrails: [{ ...guardrail, model: "anthropic/claude-x" }],
      });
      expect(wrong.status).toBe(400);
      expect(await wrong.json()).toMatchObject({
        error: { message: expect.stringContaining("does not run judgments") },
      });
      expect((await t.ctx.db.query("select 1 from conversations")).rowCount).toBe(0);

      await h.call(t.secret, "PUT", "/v1/model-keys/opencode", { apiKey: KEY });
      const created = await h.call(t.secret, "POST", "/v1/conversations", {
        guardrails: [guardrail, onOpencode],
      });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({
        guardrails: [{ name: "jailbreak" }, { name: "on_opencode", model: "opencode/jev-1.14" }],
      });
    });

    it("refuses a malformed policy before storing anything", async () => {
      const h = await harness();
      const t = await h.tenant("acme");
      await h.call(t.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: KEY });
      for (const guardrails of [
        [guardrail, guardrail], // duplicate names
        [{ ...guardrail, name: "has space" }],
        [{ ...guardrail, appliesTo: "assistant_reply" }],
        [{ ...guardrail, blockAt: 0 }],
        [{ ...guardrail, blockAt: 1.5 }],
        Array.from({ length: 17 }, (_, i) => ({ ...guardrail, name: `g${i}` })),
      ]) {
        const response = await h.call(t.secret, "POST", "/v1/conversations", { guardrails });
        expect(response.status).toBe(400);
      }
      expect((await t.ctx.db.query("select 1 from conversations")).rowCount).toBe(0);
    });
  });
});

describe("prompts", () => {
  const KEY = "ts-key-0123456789abcdef";
  const NAME = "support/triage";
  /** The name as one path segment. */
  const path = `/v1/prompts/${encodeURIComponent(NAME)}`;
  const chatDraft = {
    kind: "chat",
    text: "You help {{customer}} in a {{ tone }} voice.",
    variables: [{ name: "customer" }, { name: "tone", default: "warm" }],
  };

  /** Create a chat prompt and publish `texts` as its versions 1, 2, ... */
  async function publishedChat(h: Harness, t: Tenant, texts: string[], name = NAME) {
    const segment = `/v1/prompts/${encodeURIComponent(name)}`;
    expect((await h.call(t.secret, "POST", "/v1/prompts", { name, kind: "chat" })).status).toBe(
      201,
    );
    for (const [i, text] of texts.entries()) {
      const saved = await h.call(t.secret, "PUT", `${segment}/draft`, {
        revision: i,
        draft: { ...chatDraft, text },
      });
      expect(saved.status).toBe(200);
      const published = await h.call(t.secret, "POST", `${segment}/versions`, {
        revision: i + 1,
      });
      expect(published.status).toBe(201);
    }
  }

  const ErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
  const errorOf = async (response: Response) => ErrorBody.parse(await response.json()).error;

  it("creates, saves, publishes and labels a prompt named by one path segment, and audits it by id", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const created = await h.call(t.secret, "POST", "/v1/prompts", { name: NAME, kind: "chat" });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ name: NAME, draftRevision: 0, versions: [] });
    expect(
      await errorOf(await h.call(t.secret, "POST", "/v1/prompts", { name: NAME, kind: "chat" })),
    ).toMatchObject({ code: "name_taken" });

    const saved = await h.call(t.secret, "PUT", `${path}/draft`, { revision: 0, draft: chatDraft });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ draftRevision: 1, draft: chatDraft });
    const stale = await h.call(t.secret, "PUT", `${path}/draft`, { revision: 0, draft: chatDraft });
    expect(stale.status).toBe(409);
    expect(await errorOf(stale)).toMatchObject({ code: "draft_conflict" });
    const wrongKind = await h.call(t.secret, "PUT", `${path}/draft`, {
      revision: 1,
      draft: { kind: "decision", questions: {} },
    });
    expect(wrongKind.status).toBe(400);
    expect(await errorOf(wrongKind)).toMatchObject({ code: "wrong_kind" });

    // A chat model must be one the harness runs; every problem is named.
    await h.call(t.secret, "PUT", `${path}/draft`, {
      revision: 1,
      draft: { ...chatDraft, text: "Hi {{customer}}", model: "typesafe/jev-latest" },
    });
    const refused = await h.call(t.secret, "POST", `${path}/versions`, { revision: 2 });
    expect(refused.status).toBe(400);
    expect(await errorOf(refused)).toMatchObject({
      code: "not_publishable",
      message: expect.stringMatching(/tone is declared.*"typesafe" does not run conversations/),
    });

    await h.call(t.secret, "PUT", `${path}/draft`, { revision: 2, draft: chatDraft });
    const published = await h.call(t.secret, "POST", `${path}/versions`, {
      revision: 3,
      note: "first",
    });
    expect(published.status).toBe(201);
    expect(await published.json()).toMatchObject({
      version: 1,
      note: "first",
      publishedBy: `key:${t.key.id}`,
    });
    const again = await h.call(t.secret, "POST", `${path}/versions`, { revision: 3 });
    expect(again.status).toBe(409);
    expect(await errorOf(again)).toMatchObject({ code: "unchanged" });

    const labelled = await h.call(t.secret, "PUT", `${path}/labels/production`, { version: 1 });
    expect(labelled.status).toBe(200);
    expect(await labelled.json()).toMatchObject({ labels: { production: 1 }, latestVersion: 1 });
    for (const version of ["1", "production", "latest"]) {
      const read = await h.call(t.secret, "GET", `${path}/versions/${version}`);
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ name: NAME, version: 1, body: chatDraft });
    }
    expect((await h.call(t.secret, "GET", `${path}/versions/2`)).status).toBe(404);
    expect((await h.call(t.secret, "GET", `${path}/versions/staging`)).status).toBe(404);
    const latest = await h.call(t.secret, "PUT", `${path}/labels/latest`, { version: 1 });
    expect(latest.status).toBe(400);
    expect(await errorOf(latest)).toMatchObject({ code: "invalid_request" });
    expect((await h.call(t.secret, "PUT", `${path}/labels/staging`, { version: 7 })).status).toBe(
      404,
    );

    const rendered = await h.call(t.secret, "POST", `${path}/versions/production/render`, {
      variables: { customer: "Ada" },
    });
    expect(await rendered.json()).toEqual({
      name: NAME,
      version: 1,
      text: "You help Ada in a warm voice.",
      model: null,
      reasoning: null,
      guardrails: [],
      tools: [],
    });
    const missing = await h.call(t.secret, "POST", `${path}/versions/1/render`, {});
    expect(missing.status).toBe(400);
    expect(await errorOf(missing)).toMatchObject({
      code: "invalid_variables",
      message: expect.stringContaining("customer"),
    });

    // Clients may now depend on the name: it stays.
    const rename = await h.call(t.secret, "PATCH", path, { name: "support/other" });
    expect(await errorOf(rename)).toMatchObject({ code: "prompt_published" });
    expect(await errorOf(await h.call(t.secret, "DELETE", path))).toMatchObject({
      code: "prompt_published",
    });
    expect((await h.call(t.secret, "DELETE", `${path}/labels/production`)).status).toBe(204);
    expect((await h.call(t.secret, "DELETE", `${path}/labels/production`)).status).toBe(404);

    // An unpublished prompt can be renamed and deleted.
    await h.call(t.secret, "POST", "/v1/prompts", { name: "scratch", kind: "decision" });
    const renamed = await h.call(t.secret, "PATCH", "/v1/prompts/scratch", { name: "tmp/scratch" });
    expect(await renamed.json()).toMatchObject({ name: "tmp/scratch", kind: "decision" });
    expect((await h.call(t.secret, "DELETE", "/v1/prompts/tmp%2Fscratch")).status).toBe(204);
    const list = await h.call(t.secret, "GET", "/v1/prompts?kind=chat");
    expect(await list.json()).toMatchObject({ prompts: [{ name: NAME, latestVersion: 1 }] });
    expect((await h.call(t.secret, "GET", "/v1/prompts?kind=other")).status).toBe(400);
    expect((await h.call(t.secret, "GET", "/v1/prompts/Not%20A%20Name")).status).toBe(404);

    const audit = await h.control.db.query<{ actor: string; action: string; detail: object }>(
      "select actor, action, detail from audit_log where tenant_id = $1 and action like 'prompt.%' order by id",
      [t.id],
    );
    expect(audit.rows.map((row) => row.action)).toEqual([
      "prompt.create",
      "prompt.publish",
      "prompt.label",
      "prompt.label",
      "prompt.create",
      "prompt.rename",
      "prompt.delete",
    ]);
    expect(audit.rows[1]).toMatchObject({
      actor: `key:${t.key.id}`,
      detail: { promptId: expect.any(String), version: 1 },
    });
    expect(JSON.stringify(audit.rows)).not.toContain("triage");
    expect(JSON.stringify(audit.rows)).not.toContain("scratch");
  });

  it("records the person who publishes from the console", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const session = await h.signIn(t.id);
    await h.call(session, "POST", "/v1/prompts", { name: NAME, kind: "chat", draft: chatDraft });
    const published = await h.call(session, "POST", `${path}/versions`, { revision: 0 });
    expect(await published.json()).toMatchObject({ publishedBy: expect.stringMatching(/^user:/) });
  });

  it("keeps one tenant's prompts invisible to another", async () => {
    const h = await harness();
    const a = await h.tenant("a");
    const b = await h.tenant("b");
    await publishedChat(h, a, ["A's words {{customer}} {{tone}}"]);
    expect((await h.call(b.secret, "GET", path)).status).toBe(404);
    expect((await h.call(b.secret, "GET", `${path}/versions/latest`)).status).toBe(404);
    expect(
      (
        await h.call(b.secret, "POST", "/v1/conversations", {
          prompt: { name: NAME, version: 1, variables: { customer: "x" } },
        })
      ).status,
    ).toBe(404);
    expect(await (await h.call(b.secret, "GET", "/v1/prompts")).json()).toEqual({ prompts: [] });
    // The name is free in b's database.
    expect(
      (await h.call(b.secret, "POST", "/v1/prompts", { name: NAME, kind: "chat" })).status,
    ).toBe(201);
    expect((await h.call(null, "GET", "/v1/prompts")).status).toBe(401);
  });

  it("refuses a prompt past the tenant's limits and storage quota", async () => {
    const h = await harness();
    const t = await h.tenant("acme", { storageBytes: 300 });
    await t.ctx.db.query(
      `insert into prompts (name, kind, draft, draft_bytes, draft_updated_by)
       select 'p' || n, 'decision', '{"kind":"decision","questions":{}}', 0, 'key:k' from generate_series(1, 1000) n`,
    );
    const full = await h.call(t.secret, "POST", "/v1/prompts", { name: "more", kind: "chat" });
    expect(full.status).toBe(409);
    expect(await errorOf(full)).toMatchObject({ code: "prompt_limit" });
    await t.ctx.db.query("delete from prompts");

    await h.call(t.secret, "POST", "/v1/prompts", { name: "p", kind: "chat" });
    const big = await h.call(t.secret, "PUT", "/v1/prompts/p/draft", {
      revision: 0,
      draft: { ...chatDraft, text: "x".repeat(400) },
    });
    expect(big.status).toBe(413);
    expect(await errorOf(big)).toMatchObject({ code: "storage_quota_exceeded" });
  });

  it("starts a conversation from a label, pinned to the version it named then", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await publishedChat(h, t, ["One: {{customer}}, {{tone}}.", "Two: {{customer}}, {{tone}}."]);
    await h.call(t.secret, "PUT", `${path}/labels/production`, { version: 1 });
    const created = await h.call(t.secret, "POST", "/v1/conversations", {
      prompt: { name: NAME, version: "production", variables: { customer: "Ada", tone: "dry" } },
      externalUserId: "u1",
    });
    expect(created.status).toBe(201);
    const conversation = (await created.json()) as Conversation;
    expect(conversation).toMatchObject({
      model: "faux/faux-1",
      system: "One: Ada, dry.",
      guardrails: [],
      prompt: { name: NAME, version: 1 },
    });

    // Moving the label later changes nothing for the conversation already made.
    await h.call(t.secret, "PUT", `${path}/labels/production`, { version: 2 });
    const read = await h.call(t.secret, "GET", `/v1/conversations/${conversation.id}`);
    expect(await read.json()).toMatchObject({
      conversation: { system: "One: Ada, dry.", prompt: { name: NAME, version: 1 } },
    });
    const listed = await h.call(t.secret, "GET", "/v1/conversations");
    expect(await listed.json()).toMatchObject({
      conversations: [{ id: conversation.id, prompt: { name: NAME, version: 1 } }],
    });
    const next = await h.call(t.secret, "POST", "/v1/conversations", {
      prompt: { name: NAME, version: "production", variables: { customer: "Bo" } },
    });
    expect(await next.json()).toMatchObject({
      system: "Two: Bo, warm.",
      prompt: { name: NAME, version: 2 },
    });
    // A conversation that wrote its own system prompt has none.
    expect(await newConversation(h, t.secret)).toMatchObject({ prompt: null });
  });

  it("gives a conversation its prompt's reasoning level, or the request's, and none by default", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await h.call(t.secret, "POST", "/v1/prompts", { name: NAME, kind: "chat" });
    await h.call(t.secret, "PUT", `${path}/draft`, {
      revision: 0,
      draft: { ...chatDraft, text: "Hello {{customer}} {{tone}}", reasoning: "high" },
    });
    expect((await h.call(t.secret, "POST", `${path}/versions`, { revision: 1 })).status).toBe(201);
    const create = (body: object) => h.call(t.secret, "POST", "/v1/conversations", body);

    const fromPrompt = await create({
      prompt: { name: NAME, version: 1, variables: { customer: "Ada" } },
    });
    expect(await fromPrompt.json()).toMatchObject({ reasoning: "high" });
    expect(await (await create({ reasoning: "low" })).json()).toMatchObject({ reasoning: "low" });
    expect(await (await create({})).json()).toMatchObject({ reasoning: null });
    // A prompt sets the reasoning, like the model: both together is a 400.
    expect(
      (
        await create({
          prompt: { name: NAME, version: 1, variables: { customer: "Ada" } },
          reasoning: "low",
        })
      ).status,
    ).toBe(400);
    expect((await create({ reasoning: "max" })).status).toBe(400);
  });

  it("refuses a conversation whose prompt, variables or resolved model do not fit", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    await publishedChat(h, t, ["Hi {{customer}} {{tone}}"]);
    const create = (body: object) => h.call(t.secret, "POST", "/v1/conversations", body);
    const missing = await create({ prompt: { name: NAME, version: 1 } });
    expect(await errorOf(missing)).toMatchObject({
      code: "invalid_variables",
      message: expect.stringContaining("customer"),
    });
    const unknown = await create({
      prompt: { name: NAME, version: 1, variables: { customer: "a", mood: "b" } },
    });
    expect(await errorOf(unknown)).toMatchObject({
      code: "invalid_variables",
      message: expect.stringContaining("mood"),
    });
    expect((await create({ prompt: { name: NAME, version: 9 } })).status).toBe(404);
    const both = await create({ prompt: { name: NAME, version: 1 }, system: "mine" });
    expect(await errorOf(both)).toMatchObject({ code: "invalid_request" });

    // The version's model goes through the same checks as a model in the request: here, the tenant has no key.
    await h.call(t.secret, "PUT", `${path}/draft`, {
      revision: 1,
      draft: { ...chatDraft, text: "Hi {{customer}} {{tone}}", model: "anthropic/claude-x" },
    });
    await h.call(t.secret, "POST", `${path}/versions`, { revision: 2 });
    const keyless = await create({
      prompt: { name: NAME, version: "latest", variables: { customer: "a" } },
    });
    expect(await errorOf(keyless)).toMatchObject({
      code: "invalid_model",
      message: expect.stringContaining("PUT /v1/model-keys/anthropic"),
    });

    await h.call(t.secret, "POST", "/v1/prompts", {
      name: "billing",
      kind: "decision",
      draft: { kind: "decision", questions: { q: { type: "noul", instructions: "Billing?" } } },
    });
    await h.call(t.secret, "POST", "/v1/prompts/billing/versions", { revision: 0 });
    const decision = await create({ prompt: { name: "billing", version: 1 } });
    expect(await errorOf(decision)).toMatchObject({ code: "wrong_kind" });
    const render = await h.call(t.secret, "POST", "/v1/prompts/billing/versions/1/render", {});
    expect(await errorOf(render)).toMatchObject({ code: "wrong_kind" });
    expect((await t.ctx.db.query("select 1 from conversations")).rowCount).toBe(0);
  });

  it("runs a judgment from a decision prompt, records its version, and refuses a chat prompt", async () => {
    const h = await harness({ keyless: [] });
    const t = await h.tenant("acme");
    await h.call(t.secret, "PUT", "/v1/model-keys/opencode", { apiKey: KEY });
    const questions = { billing: { type: "noul", instructions: "Is `ticket` about billing?" } };
    await h.call(t.secret, "POST", "/v1/prompts", {
      name: "triage/billing",
      kind: "decision",
      draft: { kind: "decision", model: "opencode/jev-1.14", questions },
    });
    await h.call(t.secret, "POST", "/v1/prompts/triage%2Fbilling/versions", { revision: 0 });
    await h.call(t.secret, "PUT", "/v1/prompts/triage%2Fbilling/labels/production", { version: 1 });

    const submitted = await h.call(t.secret, "POST", "/v1/judgments", {
      state: { ticket: "I was charged twice." },
      prompt: { name: "triage/billing", version: "production" },
    });
    expect(submitted.status).toBe(202);
    const { id } = (await submitted.json()) as { id: string };
    expect(await (await h.call(t.secret, "GET", `/v1/judgments/${id}`)).json()).toEqual({
      id,
      status: "pending",
      model: "opencode/jev-1.14",
      createdAt: expect.any(String),
      prompt: { name: "triage/billing", version: 1 },
    });
    const seen: unknown[] = [];
    const executor = createTenantExecutor(
      t.ctx.db,
      {
        "run-judgment": async (params) => {
          seen.push(params);
          return {
            type: "answered",
            model: "jev-1.14",
            answers: { billing: { type: "noul", probability: 0.9 } },
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
      },
      { workerId: "w" },
    );
    for (const task of (await executor.claim(5)).tasks) await executor.execute(task);
    expect(seen).toEqual([
      {
        model: "opencode/jev-1.14",
        state: { ticket: "I was charged twice." },
        questions,
        prompt: { name: "triage/billing", version: 1 },
        integrationId: t.integration.id,
      },
    ]);
    expect(await (await h.call(t.secret, "GET", `/v1/judgments/${id}`)).json()).toMatchObject({
      status: "answered",
      prompt: { name: "triage/billing", version: 1 },
    });

    await publishedChat(h, t, ["Hi {{customer}} {{tone}}"]);
    const chatPrompt = await h.call(t.secret, "POST", "/v1/judgments", {
      state: "x",
      prompt: { name: NAME, version: 1 },
    });
    expect(await errorOf(chatPrompt)).toMatchObject({ code: "wrong_kind" });
    const mixed = await h.call(t.secret, "POST", "/v1/judgments", {
      state: "x",
      questions,
      prompt: { name: "triage/billing", version: 1 },
    });
    expect(mixed.status).toBe(400);
  });
});

describe("chat search", () => {
  type Searched = {
    hits: {
      conversationId: string;
      seq: number;
      role: string;
      snippet: string;
      createdAt: string;
    }[];
    mode: "hybrid" | "keyword";
    notice: string | null;
  };
  type Settings = {
    embeddingModel: string | null;
    lastError: string | null;
    chunks: number;
    embedded: number;
  };

  /** A conversation whose one user message is `content`, indexed the way the worker would after its turn. */
  async function indexed(
    h: Harness,
    t: Tenant,
    content: string,
    body: object = {},
    secret = t.secret,
  ) {
    const conversation = await newConversation(h, secret, body);
    const posted = await h.call(secret, "POST", `/v1/conversations/${conversation.id}/messages`, {
      content,
    });
    expect(posted.status).toBe(202);
    const batch = {
      from: 0,
      through: 1,
      messages: [
        { seq: 1, role: "user" as const, createdAt: new Date(), chunks: chunkText(content) },
      ],
    };
    expect(await writeChunks(t.ctx.db, conversation.id, batch)).toBe(true);
    return conversation.id;
  }

  const search = async (h: Harness, credential: string, body: object) => {
    const response = await h.call(credential, "POST", "/v1/search", body);
    expect(response.status).toBe(200);
    return (await response.json()) as Searched;
  };
  it("finds only what the key's integration sees, and keeps its settings behind `admin`", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const own: Scope[] = ["conversations"];
    const a = await h.integration(t.id, own);
    const b = await h.integration(t.id, own);
    const ofA = await indexed(h, t, "The renewal for Acme.", {}, a.secret);
    const ofB = await indexed(h, t, "The renewal for Globex.", {}, b.secret);
    const ids = (found: Searched) => found.hits.map((hit) => hit.conversationId).sort();

    // Without `tenant`, a key finds its own integration's chats and nothing of another's.
    expect(ids(await search(h, a.secret, { query: "renewal" }))).toEqual([ofA]);
    expect(ids(await search(h, b.secret, { query: "renewal" }))).toEqual([ofB]);
    expect(ids(await search(h, t.secret, { query: "renewal" }))).toEqual([ofA, ofB].sort());
    // The embedding model is the tenant's, beside its model keys.
    expect((await h.call(a.secret, "GET", "/v1/search/settings")).status).toBe(403);
    expect(
      (await h.call(a.secret, "PUT", "/v1/search/settings", { embeddingModel: null })).status,
    ).toBe(403);
  });

  const putModel = (h: Harness, t: Tenant, embeddingModel: string | null) =>
    h.call(t.secret, "PUT", "/v1/search/settings", { embeddingModel });

  /** Claim the tenant's next search and run it the way a worker would, with `handler` as its body. */
  async function answerSearch(t: Tenant, handler: TaskHandlers<"search">["run-search"]) {
    const executor = createTenantExecutor(
      t.ctx.db,
      { "run-search": handler },
      { workerId: "w", queue: "search" },
    );
    for (let tries = 0; tries < 200; tries++) {
      const [task] = (await executor.claim(4)).tasks;
      if (task) return executor.execute(task);
      await sleep(20);
    }
    throw new Error("no search to claim");
  }

  const backfills = async (t: Tenant) =>
    (await t.ctx.db.query("select 1 from absurd.t_index where task_name = 'index-backfill'"))
      .rowCount;

  it("finds a conversation by its words, for a key or a console session, filtered by end user", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const renewal = await indexed(h, t, "We priced the Acme renewal at twelve thousand.", {
      externalUserId: "u1",
    });
    const other = await indexed(h, t, "The Acme renewal call moved to Friday.", {
      externalUserId: "u2",
    });
    await indexed(h, t, "Lunch options near the office.");

    const person = await h.signIn(t.id);
    for (const credential of [t.secret, person]) {
      const found = await search(h, credential, { query: "priced renewal" });
      expect(found).toMatchObject({ mode: "keyword", notice: null });
      expect(found.hits[0]).toMatchObject({ conversationId: renewal, seq: 1, role: "user" });
      expect(found.hits[0]?.snippet).toContain("renewal");
      expect(Number.isNaN(Date.parse(found.hits[0]?.createdAt ?? ""))).toBe(false);
    }
    const all = await search(h, t.secret, { query: "renewal" });
    expect(all.hits.map((hit) => hit.conversationId).sort()).toEqual([renewal, other].sort());
    const u2 = await search(h, t.secret, { query: "renewal", externalUserId: "u2" });
    expect(u2.hits.map((hit) => hit.conversationId)).toEqual([other]);
    expect((await search(h, t.secret, { query: "zeppelin" })).hits).toEqual([]);
  });

  it("refuses an empty query or no credential, and never searches another tenant's chats", async () => {
    const h = await harness();
    const a = await h.tenant("a");
    const b = await h.tenant("b");
    await indexed(h, a, "The Acme renewal is priced.");
    expect((await h.call(a.secret, "POST", "/v1/search", { query: "   " })).status).toBe(400);
    expect((await h.call(a.secret, "POST", "/v1/search", { query: "x", limit: 0 })).status).toBe(
      400,
    );
    expect((await h.call(null, "POST", "/v1/search", { query: "renewal" })).status).toBe(401);
    expect((await search(h, b.secret, { query: "renewal" })).hits).toEqual([]);
    expect((await search(h, a.secret, { query: "renewal" })).hits).toHaveLength(1);
  });

  it("with an embedding model, answers with the worker's hits read back here", async () => {
    const h = await harness({ keyless: ["faux", "fake"] });
    const t = await h.tenant("acme");
    const renewal = await indexed(h, t, "We priced the Acme renewal at twelve thousand.", {
      externalUserId: "u1",
    });
    expect((await putModel(h, t, "fake/embed-1")).status).toBe(200);
    const { rows } = await t.ctx.db.query<{ part: number }>(
      "select min(part) as part from search_chunks where conversation_id = $1",
      [renewal],
    );
    const part = rows[0]?.part ?? 0;

    const seen: unknown[] = [];
    const [found] = await Promise.all([
      search(h, t.secret, { query: "what did the big customer cost", externalUserId: "u1" }),
      answerSearch(t, async (params) => {
        seen.push(params);
        return {
          mode: "hybrid",
          notice: null,
          hits: [{ conversationId: renewal, seq: 1, part, score: 0.5 }],
        };
      }),
    ]);
    expect(seen).toEqual([
      {
        query: "what did the big customer cost",
        limit: 20,
        externalUserId: "u1",
        visibility: "tenant",
      },
    ]);
    expect(found).toMatchObject({ mode: "hybrid", notice: null });
    expect(found.hits).toHaveLength(1);
    expect(found.hits[0]).toMatchObject({ conversationId: renewal, seq: 1, role: "user" });
    expect(found.hits[0]?.snippet).not.toBe("");

    // A worker that fails: keyword matches, and why.
    const [failed] = await Promise.all([
      search(h, t.secret, { query: "renewal" }),
      answerSearch(t, async () => {
        throw new Error("provider down");
      }),
    ]);
    expect(failed).toMatchObject({ mode: "keyword", notice: expect.stringMatching(/failed/) });
    expect(failed.hits.map((hit) => hit.conversationId)).toEqual([renewal]);
  });

  it("falls back to keyword matches with a notice when no worker answers in time", async () => {
    const h = await harness({ keyless: ["faux", "fake"], searchWaitMs: 100 });
    const t = await h.tenant("acme");
    const renewal = await indexed(h, t, "We priced the Acme renewal at twelve thousand.");
    expect((await putModel(h, t, "fake/embed-1")).status).toBe(200);
    const found = await search(h, t.secret, { query: "renewal" });
    expect(found).toMatchObject({ mode: "keyword", notice: expect.stringMatching(/timed out/) });
    expect(found.hits.map((hit) => hit.conversationId)).toEqual([renewal]);
  });

  it("sets an embedding model the tenant holds a key for, backfills once per change, audits it and reports counts", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const errorOf = async (response: Response) => {
      expect(response.status).toBe(400);
      return z
        .object({ error: z.object({ code: z.string(), message: z.string() }) })
        .parse(await response.json()).error;
    };
    expect(await errorOf(await putModel(h, t, "mystery/embed"))).toMatchObject({
      code: "invalid_model",
      message: expect.stringContaining('unknown model provider "mystery"'),
    });
    expect(await errorOf(await putModel(h, t, "no-slash"))).toMatchObject({
      code: "invalid_model",
    });
    expect(await errorOf(await putModel(h, t, "openai/text-embedding-3-small"))).toMatchObject({
      code: "invalid_model",
      message: expect.stringContaining("PUT /v1/model-keys/openai"),
    });
    expect(await backfills(t)).toBe(0);
    // A new tenant has never set a model: no time to report (its row is a copy of the template's).
    expect(await (await h.call(t.secret, "GET", "/v1/search/settings")).json()).toMatchObject({
      embeddingModel: null,
      updatedAt: null,
    });

    expect(
      (
        await h.call(t.secret, "PUT", "/v1/model-keys/openai", {
          apiKey: "sk-test-0123456789abcdef",
        })
      ).status,
    ).toBe(204);
    const model = "openai/text-embedding-3-small";
    const put = await putModel(h, t, model);
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({
      embeddingModel: model,
      lastError: null,
      updatedAt: expect.any(String),
    });
    expect(await backfills(t)).toBe(1);
    expect((await putModel(h, t, model)).status).toBe(200);
    expect(await backfills(t)).toBe(1);
    const audited = await h.control.db.query<{ actor: string; detail: unknown }>(
      "select actor, detail from audit_log where tenant_id = $1 and action = 'search.settings.put'",
      [t.id],
    );
    expect(audited.rows).toEqual([{ actor: `key:${t.key.id}`, detail: { embeddingModel: model } }]);

    const conversation = await indexed(h, t, "We priced the Acme renewal at twelve thousand.");
    const chunks = await t.ctx.db.query<{ seq: number; part: number }>(
      "select seq, part from search_chunks where conversation_id = $1",
      [conversation],
    );
    await writeEmbeddings(
      t.ctx.db,
      conversation,
      model,
      chunks.rows.map((chunk) => ({ ...chunk, vector: [1, 0, 0] })),
    );
    const settings = (await (
      await h.call(t.secret, "GET", "/v1/search/settings")
    ).json()) as Settings;
    expect(settings).toMatchObject({ embeddingModel: model, chunks: chunks.rowCount });
    expect(settings.chunks).toBeGreaterThan(0);
    expect(settings.embedded).toBe(settings.chunks);

    const off = await putModel(h, t, null);
    expect(await off.json()).toMatchObject({ embeddingModel: null, embedded: 0 });
    expect(await backfills(t)).toBe(1);
  });
});

type EventsPage = {
  events: {
    id: string;
    type: string;
    integrationId: string | null;
    data: { conversationId?: string };
  }[];
  next: string;
};

const codeOf = async (response: Response) =>
  ((await response.json()) as { error: { code: string; message: string } }).error;

/** `GET /v1/events` until at least `count` events arrived (each call long-polls), or fail after `ms`. */
async function eventsUntil(
  h: Harness,
  secret: string,
  count: number,
  query = "",
  ms = 10_000,
): Promise<EventsPage> {
  const events: EventsPage["events"] = [];
  let next: string | undefined;
  const deadline = Date.now() + ms;
  while (events.length < count && Date.now() < deadline) {
    const after = next === undefined ? "" : `&after=${next}`;
    const response = await h.call(secret, "GET", `/v1/events?wait=1${query}${after}`);
    expect(response.status).toBe(200);
    const page = (await response.json()) as EventsPage;
    events.push(...page.events);
    next = page.next;
  }
  return { events, next: next ?? expect.fail("no page read") };
}

describe("scopes", () => {
  it("refuses a route whose scope the key's integration lacks, naming the scope", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const none = await h.integration(t.id, []);
    const routes: [Scope, string, string, object?][] = [
      ["conversations", "GET", "/v1/conversations"],
      ["conversations", "POST", "/v1/conversations", {}],
      ["judgments", "POST", "/v1/judgments", { state: "x", questions: {} }],
      ["events", "GET", "/v1/events"],
      ["admin", "GET", "/v1/model-keys"],
      ["admin", "GET", "/v1/prompts"],
      ["admin", "GET", "/v1/subscriptions"],
      ["admin", "POST", "/v1/experience/reflect", { conversationId: crypto.randomUUID(), seq: 1 }],
    ];
    for (const [scope, method, path, body] of routes) {
      const refused = await h.call(none.secret, method, path, body);
      expect(refused.status, `${method} ${path}`).toBe(403);
      const error = await codeOf(refused);
      expect(error.code).toBe("forbidden");
      expect(error.message).toContain(`"${scope}"`);
      expect(error.message).toContain("console");
    }

    // only what it holds
    const reader = await h.integration(t.id, ["events"]);
    expect((await h.call(reader.secret, "GET", "/v1/events")).status).toBe(200);
    expect((await h.call(reader.secret, "GET", "/v1/conversations")).status).toBe(403);
  });
});

describe("reflections over http", () => {
  it("enqueues one reflection per turn, reports it by id, and refuses a turn still running", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const conversation = await newConversation(h, t.secret);
    const posted = await h.call(t.secret, "POST", `/v1/conversations/${conversation.id}/messages`, {
      content: "I want to cancel",
    });
    expect(posted.status).toBe(202);
    await completeTurnWith(t.ctx, h.blobs, conversation.id, [assistant("done")]);

    const first = await h.call(t.secret, "POST", "/v1/experience/reflect", {
      conversationId: conversation.id,
      seq: 1,
    });
    expect(first.status).toBe(202);
    const { id } = (await first.json()) as { id: string };
    // The same turn is the same task: a second click does not pay the curator twice.
    const again = await h.call(t.secret, "POST", "/v1/experience/reflect", {
      conversationId: conversation.id,
      seq: 1,
    });
    expect(again.status).toBe(202);
    expect(((await again.json()) as { id: string }).id).toBe(id);

    const task = await readTask(t.ctx.db, "reflect-turn", id);
    expect(task?.state).toBe("pending");
    const polled = await h.call(t.secret, "GET", `/v1/experience/reflections/${id}`);
    expect(polled.status).toBe(200);
    expect(await polled.json()).toEqual({
      id,
      conversationId: conversation.id,
      seq: 1,
      createdAt: expect.any(String),
      status: "pending",
    });

    // A message that is not a user message is not a turn to reflect on.
    const notATurn = await h.call(t.secret, "POST", "/v1/experience/reflect", {
      conversationId: conversation.id,
      seq: 2,
    });
    expect(notATurn.status).toBe(400);
    expect((await codeOf(notATurn)).code).toBe("invalid_request");

    // A turn still running has no transcript to curate yet.
    expect(
      (
        await h.call(t.secret, "POST", `/v1/conversations/${conversation.id}/messages`, {
          content: "again",
        })
      ).status,
    ).toBe(202);
    const busy = await h.call(t.secret, "POST", "/v1/experience/reflect", {
      conversationId: conversation.id,
      seq: 3,
    });
    expect(busy.status).toBe(409);
    expect((await codeOf(busy)).code).toBe("conversation_busy");

    expect(
      (await h.call(t.secret, "GET", `/v1/experience/reflections/${crypto.randomUUID()}`)).status,
    ).toBe(404);
    expect((await h.call(t.secret, "GET", "/v1/experience/reflections/nonsense")).status).toBe(404);
  });

  it("shows a reflection's conversation like any other, and refuses a message posted to it", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const source = await newConversation(h, t.secret);
    const reflection = await insertConversation(t.ctx.db, {
      integrationId: null,
      kind: "reflection",
      reflects: { conversationId: source.id, seq: 1 },
      model: "dev/echo",
      system: "reflect",
    });
    const read = await h.call(t.secret, "GET", `/v1/conversations/${reflection.id}`);
    expect(read.status).toBe(200);
    expect(((await read.json()) as { conversation: unknown }).conversation).toMatchObject({
      kind: "reflection",
      reflects: { conversationId: source.id, seq: 1 },
    });
    const listed = await h.call(t.secret, "GET", "/v1/conversations?kind=reflection");
    expect(
      ((await listed.json()) as { conversations: { id: string }[] }).conversations.map((c) => c.id),
    ).toEqual([reflection.id]);
    const posted = await h.call(t.secret, "POST", `/v1/conversations/${reflection.id}/messages`, {
      content: "hello",
    });
    expect(posted.status).toBe(409);
    expect((await codeOf(posted)).code).toBe("not_a_chat");
  });
});

/**
 * Answer every `embed-lesson` task of this tenant the way a worker would, until the test ends; `answer` decides what
 * each embedding does (by default: no model, nothing stored). Returns the lesson ids it was asked to embed.
 */
function answerEmbeds(
  db: TenantDb,
  answer: (params: { lessonId: string; cueKey: string }) => Promise<{
    embedded: boolean;
    reason: string | null;
  }> = async () => ({ embedded: false, reason: "the tenant has no embedding model" }),
): string[] {
  const asked: string[] = [];
  let stopped = false;
  const executor = createTenantExecutor(
    db,
    {
      "embed-lesson": async (params) => {
        asked.push(params.lessonId);
        return answer(params);
      },
    },
    { workerId: "embedder", queue: "search" },
  );
  const loop = (async () => {
    while (!stopped) {
      const [task] = (await executor.claim(1)).tasks;
      if (task) await executor.execute(task);
      else await sleep(20);
    }
  })();
  cleanups.push(async () => {
    stopped = true;
    await loop;
  });
  return asked;
}

describe("experience lessons over http", () => {
  const lessonBody = (
    conversationId: string,
    overrides: Partial<UpsertLessonInput> = {},
  ): UpsertLessonInput => ({
    kind: "procedure",
    component: "tools",
    cue: "When the billing tool returns a rate limit error",
    lesson: "Stop retrying the billing tool and explain the temporary rate limit.",
    scope: "global",
    actor: "user:test",
    evidence: { conversationId, seq: 1, kind: "adopted" },
    ...overrides,
  });

  it("lists, reads, edits, accepts, rejects and retires lessons, with counts and admin scope", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const embeds = answerEmbeds(t.ctx.db);
    const conversation = await newConversation(h, t.secret);
    const good = await upsertLesson(t.ctx.db, lessonBody(conversation.id));
    const vague = await upsertLesson(
      t.ctx.db,
      lessonBody(conversation.id, {
        cue: "Be careful with refund requests",
        lesson: "Be careful with every refund request.",
        component: "system",
      }),
    );

    const listed = await h.call(t.secret, "GET", "/v1/experience/lessons?status=proposed");
    expect(listed.status).toBe(200);
    const page = ListLessonsResponseSchema.parse(await listed.json());
    expect(page.counts).toEqual({ pending: 2, live: 0, retired: 0 });
    expect(page.lessons.map((lesson) => lesson.id).sort()).toEqual(
      [good.lesson.id, vague.lesson.id].sort(),
    );

    const detail = await h.call(t.secret, "GET", `/v1/experience/lessons/${good.lesson.id}`);
    expect(detail.status).toBe(200);
    const parsed = LessonSchema.parse(await detail.json());
    expect(parsed.status).toBe("proposed");
    expect(parsed.evidence).toHaveLength(1);
    expect(parsed.evidence[0]).toMatchObject({ conversationId: conversation.id, seq: 1 });

    const patched = await h.call(t.secret, "PATCH", `/v1/experience/lessons/${good.lesson.id}`, {
      cue: "When the billing tool refuses a request",
      kind: "invariant",
    });
    expect(patched.status).toBe(200);
    expect(LessonSchema.parse(await patched.json())).toMatchObject({
      cue: "When the billing tool refuses a request",
      kind: "invariant",
      component: "tools",
    });
    // A new cue is embedded at once, by a worker, so the next accept and retrieval compare the cue as it reads now.
    expect(embeds).toEqual([good.lesson.id]);
    // The server lints an edit as it lints an accept: a cue tied to one order never reaches the lesson.
    const tooSpecific = await h.call(
      t.secret,
      "PATCH",
      `/v1/experience/lessons/${good.lesson.id}`,
      { cue: "When order ORD-123456 for ada@example.com was refused" },
    );
    expect(tooSpecific.status).toBe(400);
    expect((await codeOf(tooSpecific)).code).toBe("lesson_lint");

    // The server runs the same lint as the console; a proposal that fails it never goes live.
    const linted = await h.call(
      t.secret,
      "POST",
      `/v1/experience/lessons/${vague.lesson.id}/accept`,
    );
    expect(linted.status).toBe(400);
    expect(await linted.json()).toMatchObject({
      error: {
        code: "lesson_lint",
        problems: expect.arrayContaining([expect.objectContaining({ code: "too_generic" })]),
      },
    });

    const accepted = await h.call(
      t.secret,
      "POST",
      `/v1/experience/lessons/${good.lesson.id}/accept`,
    );
    expect(accepted.status).toBe(200);
    expect(LessonSchema.parse(await accepted.json()).status).toBe("live");
    // Its timeline: each change with who made it, the person's actor included (ADR 0028).
    const timeline = await h.call(
      t.secret,
      "GET",
      `/v1/experience/lessons/${good.lesson.id}/events`,
    );
    expect(
      ListLessonEventsResponseSchema.parse(await timeline.json()).events.map((e) => [
        e.type,
        e.actor,
      ]),
    ).toEqual([
      ["created", "user:test"],
      ["edited", `key:${t.key.id}`],
      ["accepted", `key:${t.key.id}`],
    ]);
    expect(
      (await h.call(t.secret, "GET", `/v1/experience/lessons/${crypto.randomUUID()}/events`))
        .status,
    ).toBe(404);
    expect(
      ListLessonsResponseSchema.parse(
        await (await h.call(t.secret, "GET", "/v1/experience/lessons")).json(),
      ).counts,
    ).toEqual({ pending: 1, live: 1, retired: 0 });

    // A live lesson is not a proposal, so it cannot be rejected; a proposal is rejected, never retired.
    const notProposal = await h.call(
      t.secret,
      "POST",
      `/v1/experience/lessons/${good.lesson.id}/reject`,
      {
        reason: "not_true",
      },
    );
    expect(notProposal.status).toBe(409);
    expect((await codeOf(notProposal)).code).toBe("lesson_state");
    const notLive = await h.call(
      t.secret,
      "POST",
      `/v1/experience/lessons/${vague.lesson.id}/retire`,
    );
    expect(notLive.status).toBe(409);
    expect((await codeOf(notLive)).code).toBe("lesson_state");

    const rejected = await h.call(
      t.secret,
      "POST",
      `/v1/experience/lessons/${vague.lesson.id}/reject`,
      {
        reason: "too_generic",
      },
    );
    expect(rejected.status).toBe(200);
    expect(LessonSchema.parse(await rejected.json())).toMatchObject({
      status: "retired",
      retiredReason: "too_generic",
    });

    const retired = await h.call(
      t.secret,
      "POST",
      `/v1/experience/lessons/${good.lesson.id}/retire`,
    );
    expect(retired.status).toBe(200);
    expect(LessonSchema.parse(await retired.json()).status).toBe("retired");
    // A retired lesson is read-only, for every client.
    const after = await h.call(t.secret, "PATCH", `/v1/experience/lessons/${good.lesson.id}`, {
      cue: "When something else happens",
    });
    expect(after.status).toBe(409);
    expect((await codeOf(after)).code).toBe("lesson_state");
    expect(
      (await h.call(t.secret, "POST", `/v1/experience/lessons/${good.lesson.id}/accept`)).status,
    ).toBe(409);
    expect(
      (await h.call(t.secret, "POST", `/v1/experience/lessons/${good.lesson.id}/retire`)).status,
    ).toBe(409);

    // Filters and a bad cursor.
    expect(
      ListLessonsResponseSchema.parse(
        await (await h.call(t.secret, "GET", "/v1/experience/lessons?q=billing")).json(),
      ).lessons.map((lesson) => lesson.id),
    ).toEqual([good.lesson.id]);
    expect((await h.call(t.secret, "GET", "/v1/experience/lessons?status=nope")).status).toBe(400);
    expect((await h.call(t.secret, "GET", "/v1/experience/lessons?cursor=nope")).status).toBe(400);
    expect(
      (await h.call(t.secret, "GET", `/v1/experience/lessons/${crypto.randomUUID()}`)).status,
    ).toBe(404);

    // Curating a lesson is tenant-wide: a key without `admin` cannot see the review loop.
    const reader = await h.integration(t.id, ["conversations"]);
    expect((await h.call(reader.secret, "GET", "/v1/experience/lessons")).status).toBe(403);
  });
});

describe("embedding a lesson before its accept", () => {
  it("embeds a cue without a vector first, so the duplicate check compares it, and asks again when no worker answers", async () => {
    const h = await harness({ searchWaitMs: 300 });
    const t = await h.tenant("acme");
    const conversation = await newConversation(h, t.secret);
    const body = (cue: string): UpsertLessonInput => ({
      kind: "procedure",
      component: "tools",
      cue,
      lesson: "Stop retrying the billing tool and explain the temporary rate limit.",
      scope: "global",
      actor: "user:test",
      evidence: { conversationId: conversation.id, seq: 1, kind: "adopted" },
    });
    const model = "fake/lesson";
    await upsertLesson(t.ctx.db, {
      ...body("When the billing tool returns a rate limit error"),
      status: "live",
      embedding: { model, vector: [1, 0, 0] },
    });
    const twin = await upsertLesson(t.ctx.db, body("If billing answers with a rate limit"));

    // No worker answers: the accept cannot check the cue against the library, so it is refused for a retry.
    const unanswered = await h.call(
      t.secret,
      "POST",
      `/v1/experience/lessons/${twin.lesson.id}/accept`,
    );
    expect(unanswered.status).toBe(503);
    expect((await codeOf(unanswered)).code).toBe("embedding_unavailable");

    // A worker embeds the cue next to its live twin: the accept now sees the duplicate.
    const asked = answerEmbeds(t.ctx.db, async ({ lessonId, cueKey }) => ({
      embedded: await setLessonEmbedding(t.ctx.db, lessonId, cueKey, {
        model,
        vector: [0.99, 0.05, 0],
      }),
      reason: null,
    }));
    const duplicate = await h.call(
      t.secret,
      "POST",
      `/v1/experience/lessons/${twin.lesson.id}/accept`,
    );
    expect(asked).toContain(twin.lesson.id);
    expect(duplicate.status).toBe(400);
    expect(await duplicate.json()).toMatchObject({
      error: {
        code: "lesson_lint",
        problems: expect.arrayContaining([expect.objectContaining({ code: "already_known" })]),
      },
    });
  });
});

describe("experience settings and preview over http", () => {
  const lessonBody = (
    conversationId: string,
    overrides: Partial<UpsertLessonInput> = {},
  ): UpsertLessonInput => ({
    kind: "procedure",
    component: "system",
    cue: "When a customer wants to cancel a plan",
    lesson: "Check the plan before refunding; the refund tool is the system's.",
    scope: "global",
    status: "live",
    actor: "user:test",
    evidence: { conversationId, seq: 1, kind: "adopted" },
    ...overrides,
  });

  it("defaults to reflection on and injection off, changes only what is named behind admin, and audits it", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const settings = await h.call(t.secret, "GET", "/v1/experience/settings");
    expect(settings.status).toBe(200);
    expect(ExperienceSettingsSchema.parse(await settings.json())).toEqual({
      reflectionEnabled: true,
      injectionEnabled: false,
      mode: "shadow",
      approval: "human",
      reflectorModel: null,
      reflectorReasoning: null,
      curatorModel: null,
      curatorReasoning: null,
      embeddingModel: null,
      minSimilarity: 0.35,
      failedCheckRate: 1,
      signalRate: 1,
      passedRate: 0,
      updatedAt: null,
    });

    const put = await h.call(t.secret, "PUT", "/v1/experience/settings", {
      injectionEnabled: true,
      mode: "inject",
      approval: "auto",
      curatorModel: "openai/gpt-5",
      curatorReasoning: "high",
      passedRate: 0.05,
    });
    expect(put.status).toBe(200);
    expect(ExperienceSettingsSchema.parse(await put.json())).toMatchObject({
      reflectionEnabled: true,
      injectionEnabled: true,
      mode: "inject",
      approval: "auto",
      curatorModel: "openai/gpt-5",
      curatorReasoning: "high",
      passedRate: 0.05,
    });
    // Off is one switch away, and leaves the rest as it was.
    const off = await h.call(t.secret, "PUT", "/v1/experience/settings", {
      reflectionEnabled: false,
    });
    expect(await off.json()).toMatchObject({ reflectionEnabled: false, injectionEnabled: true });

    const audit = await h.control.db.query<{ detail: unknown }>(
      "select detail from audit_log where tenant_id = $1 and action = 'experience.settings.put' order by id",
      [t.id],
    );
    expect(audit.rows).toEqual([
      {
        detail: {
          fields: "approval,curatorModel,curatorReasoning,injectionEnabled,mode,passedRate",
          reflectionEnabled: true,
          injectionEnabled: true,
          mode: "inject",
          approval: "auto",
        },
      },
      {
        detail: {
          fields: "reflectionEnabled",
          reflectionEnabled: false,
          injectionEnabled: true,
          mode: "inject",
          approval: "auto",
        },
      },
    ]);
    const floor = await h.call(t.secret, "PUT", "/v1/experience/settings", { minSimilarity: 0.5 });
    expect(await floor.json()).toMatchObject({ minSimilarity: 0.5 });
    for (const bad of [
      { minSimilarity: 2 },
      {},
      { mode: "always" },
      { passedRate: 1.5 },
      { approval: "maybe" },
    ]) {
      expect((await h.call(t.secret, "PUT", "/v1/experience/settings", bad)).status).toBe(400);
    }
    // The settings are tenant-wide: a key without `admin` cannot read or change them.
    const reader = await h.integration(t.id, ["conversations"]);
    expect((await h.call(reader.secret, "GET", "/v1/experience/settings")).status).toBe(403);
    expect(
      (await h.call(reader.secret, "PUT", "/v1/experience/settings", { injectionEnabled: true }))
        .status,
    ).toBe(403);
  });

  it("returns the exact block a worker builds for the newest user message", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const conversation = await newConversation(h, t.secret);
    const posted = await h.call(t.secret, "POST", `/v1/conversations/${conversation.id}/messages`, {
      content: "I want to cancel my plan",
    });
    expect(posted.status).toBe(202);
    await completeTurnWith(t.ctx, h.blobs, conversation.id, [assistant("done")]);
    const { lesson } = await upsertLesson(t.ctx.db, lessonBody(conversation.id));
    const line = formatLessonLine(lesson);

    // Claim and answer the preview task the way a worker would, with the block it builds.
    const answering = (async () => {
      const executor = createTenantExecutor(
        t.ctx.db,
        {
          "preview-experience": async () => ({
            seq: 1,
            enabled: true,
            mode: "inject" as const,
            block: line,
            lessons: [{ id: lesson.id, line }],
          }),
        },
        { workerId: "w", queue: "search" },
      );
      for (let tries = 0; tries < 200; tries++) {
        const [task] = (await executor.claim(1)).tasks;
        if (task) return executor.execute(task);
        await sleep(20);
      }
      throw new Error("no preview to claim");
    })();

    const response = await h.call(
      t.secret,
      "GET",
      `/v1/experience/preview?conversationId=${conversation.id}`,
    );
    expect(response.status).toBe(200);
    expect(ExperiencePreviewSchema.parse(await response.json())).toEqual({
      conversationId: conversation.id,
      seq: 1,
      enabled: true,
      mode: "inject",
      characters: line.length,
      block: line,
      lessons: [{ id: lesson.id, line }],
    });
    await answering;

    // A conversation with no user message has nothing to preview; an unknown one is not found.
    const empty = await newConversation(h, t.secret);
    expect(
      (await h.call(t.secret, "GET", `/v1/experience/preview?conversationId=${empty.id}`)).status,
    ).toBe(400);
    expect(
      (
        await h.call(
          t.secret,
          "GET",
          `/v1/experience/preview?conversationId=${crypto.randomUUID()}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (await h.call(t.secret, "GET", "/v1/experience/preview?conversationId=nope")).status,
    ).toBe(400);
  });
});

describe("experience effect and evaluation over http", () => {
  const lessonBody = (
    conversationId: string,
    overrides: Partial<UpsertLessonInput> = {},
  ): UpsertLessonInput => ({
    kind: "procedure",
    component: "system",
    cue: "a customer asks to cancel a subscription",
    lesson: "Check the plan before refunding; the refund tool is the system's.",
    scope: "global",
    status: "live",
    actor: "user:test",
    evidence: { conversationId, seq: 1, kind: "adopted" },
    ...overrides,
  });

  async function finished(h: Harness, t: Tenant): Promise<{ id: string; seq: number }> {
    const conversation = await newConversation(h, t.secret);
    const posted = await h.call(t.secret, "POST", `/v1/conversations/${conversation.id}/messages`, {
      content: "I want to cancel my plan",
    });
    expect(posted.status).toBe(202);
    await completeTurnWith(t.ctx, h.blobs, conversation.id, [assistant("done")]);
    return { id: conversation.id, seq: 1 };
  }

  it("shows a turn's lessons, decision and reflection, its rounds, and decides a waiting refinement", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const turn = await finished(h, t);
    const { lesson } = await upsertLesson(t.ctx.db, lessonBody(turn.id));
    await recordTurnExperience(t.ctx.db, {
      conversationId: turn.id,
      seq: 1,
      mode: "inject",
      lessons: [{ id: lesson.id, revision: 1 }],
      block: "block",
    });
    await recordReflectionDecision(t.ctx.db, {
      conversationId: turn.id,
      seq: 1,
      class: "signal",
      rate: 1,
      draw: 0.25,
      sampled: true,
      promptName: null,
    });
    const reflection = await insertConversation(t.ctx.db, {
      integrationId: null,
      kind: "reflection",
      reflects: { conversationId: turn.id, seq: 1 },
      model: "faux/faux-1",
      system: "reflect",
    });
    await recordReflection(t.ctx.db, {
      conversationId: turn.id,
      seq: 1,
      outcome: "recorded",
      lessonId: lesson.id,
      reflectionConversationId: reflection.id,
    });
    const round = {
      reflectionConversationId: reflection.id,
      proposal: { cue: "a customer cancels", lesson: "check the plan" },
      lint: [{ code: "too_specific", field: "cue", message: "names a date" }],
      nearest: [],
      firing: { sampled: 10, matched: 1, examples: [] },
      direction: null,
      question: null,
      action: null,
      lessonId: null,
      accepted: null,
      rationale: null,
    };
    await recordCurationRound(t.ctx.db, {
      ...round,
      round: 1,
      callId: "c1",
      decision: "ask",
      direction: "narrow",
      question: "Without the date?",
    });
    await recordCurationRound(t.ctx.db, {
      ...round,
      round: 2,
      callId: "c2",
      decision: "accept",
      action: "new",
      lessonId: lesson.id,
      rationale: "fires on cancellations",
    });
    await recordToolProposal(t.ctx.db, {
      reflectionConversationId: reflection.id,
      callId: "c3",
      name: "lookup_plan",
      purpose: "Read a plan.",
      inputs: {},
      evidence: "it guessed",
    });

    const turns = await h.call(t.secret, "GET", `/v1/experience/conversations/${turn.id}/turns`);
    expect(ConversationExperienceResponseSchema.parse(await turns.json()).turns).toEqual([
      {
        seq: 1,
        injection: { mode: "inject", lessons: [{ id: lesson.id, revision: 1, cue: lesson.cue }] },
        decision: {
          class: "signal",
          rate: 1,
          draw: 0.25,
          sampled: true,
          createdAt: expect.any(String),
        },
        reflection: expect.objectContaining({
          outcome: "recorded",
          reflectionConversationId: reflection.id,
        }),
      },
    ]);
    const rounds = await h.call(
      t.secret,
      "GET",
      `/v1/experience/conversations/${reflection.id}/rounds`,
    );
    expect(
      ListCurationRoundsResponseSchema.parse(await rounds.json()).rounds.map((r) => [
        r.round,
        r.decision,
        r.direction,
      ]),
    ).toEqual([
      [1, "ask", "narrow"],
      [2, "accept", null],
    ]);
    const observed = await h.call(
      t.secret,
      "GET",
      `/v1/experience/lessons/${lesson.id}/reflections`,
    );
    expect(((await observed.json()) as { reflections: unknown[] }).reflections).toEqual([
      expect.objectContaining({
        conversationId: turn.id,
        seq: 1,
        reflectionConversationId: reflection.id,
      }),
    ]);
    expect(
      await (await h.call(t.secret, "GET", `/v1/experience/lessons/${lesson.id}/runs`)).json(),
    ).toEqual({
      runs: [],
    });
    const proposals = await h.call(t.secret, "GET", "/v1/experience/tool-proposals");
    expect(await proposals.json()).toMatchObject({ proposals: [{ name: "lookup_plan" }] });

    // A refinement waits with its text; a reject drops it, an accept of the next makes it the text.
    const refine = (text: string) =>
      refineLesson(
        t.ctx.db,
        lesson.id,
        { ...lessonBody(turn.id), lesson: text },
        {
          approval: "human",
          actor: "system",
          evidence: { conversationId: turn.id, seq: 1, kind: "contrast" },
        },
      );
    await refine("Check the plan first; only a monthly plan is refunded.");
    const waiting = LessonSchema.parse(
      await (await h.call(t.secret, "GET", `/v1/experience/lessons/${lesson.id}`)).json(),
    );
    expect(waiting).toMatchObject({
      pendingRevision: 2,
      lesson: lesson.lesson,
      pending: { lesson: "Check the plan first; only a monthly plan is refunded." },
    });
    const decide = (revision: number, verdict: string) =>
      h.call(
        t.secret,
        "POST",
        `/v1/experience/lessons/${lesson.id}/revisions/${revision}/${verdict}`,
      );
    expect(await decide(2, "reject").then((r) => r.json())).toMatchObject({
      pendingRevision: null,
      pending: null,
    });
    await refine("Check the plan first; annual plans are not refunded.");
    expect((await decide(3, "accept")).status).toBe(409);
    expect(await decide(2, "accept").then((r) => r.json())).toMatchObject({
      revision: 2,
      lesson: "Check the plan first; annual plans are not refunded.",
      pendingRevision: null,
    });

    // Reflection's spend and the decisions per class, in the effect view.
    await recordUsage(h.control.db, {
      tenantId: t.id,
      dedupeKey: `${reflection.id}:2`,
      model: "faux/faux-1",
      inputTokens: 100,
      outputTokens: 10,
      costUsd: 0.5,
    });
    await recordUsage(h.control.db, {
      tenantId: t.id,
      dedupeKey: `curator:${reflection.id}:c2:1:1`,
      model: "faux/faux-1",
      inputTokens: 50,
      outputTokens: 5,
      costUsd: 0.25,
    });
    await recordUsage(h.control.db, {
      tenantId: t.id,
      dedupeKey: `${turn.id}:2`,
      model: "faux/faux-1",
      inputTokens: 1000,
      outputTokens: 100,
      costUsd: 9,
    });
    const effect = ExperienceEffectSchema.parse(
      await (await h.call(t.secret, "GET", "/v1/experience/effect")).json(),
    );
    expect(effect.reflection.decisions).toEqual([{ class: "signal", decided: 1, sampled: 1 }]);
    expect(effect.reflection.cost).toEqual([
      { day: expect.any(String), inputTokens: 150, outputTokens: 15, costUsd: 0.75 },
    ]);
  });

  it("sets, lists and clears a chat prompt's own reflection rates", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const rates = { failedCheckRate: 1, signalRate: 0.5, passedRate: 0.1 };
    const put = (name: string) =>
      h.call(t.secret, "PUT", `/v1/experience/reflection-overrides/${name}`, rates);
    expect((await put("support")).status).toBe(404);
    await h.call(t.secret, "POST", "/v1/prompts", { name: "support", kind: "chat" });
    expect(await (await put("support")).json()).toEqual({ promptName: "support", ...rates });
    expect(
      (
        await h.call(t.secret, "PUT", "/v1/experience/reflection-overrides/support", {
          signalRate: 2,
        })
      ).status,
    ).toBe(400);
    expect(
      await (await h.call(t.secret, "GET", "/v1/experience/reflection-overrides")).json(),
    ).toEqual({
      overrides: [{ promptName: "support", ...rates }],
    });
    const clear = () => h.call(t.secret, "DELETE", "/v1/experience/reflection-overrides/support");
    expect((await clear()).status).toBe(204);
    expect((await clear()).status).toBe(404);
  });

  it("reports how reflections ended, injection, stale lessons and refinements waiting", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const turn = await finished(h, t);
    await recordReflection(t.ctx.db, {
      conversationId: turn.id,
      seq: 1,
      outcome: "nothing_proposed",
    });
    const lesson = (await upsertLesson(t.ctx.db, lessonBody(turn.id))).lesson;
    await recordReflection(t.ctx.db, {
      conversationId: turn.id,
      seq: 3,
      outcome: "recorded",
      lessonId: lesson.id,
    });
    await recordTurnExperience(t.ctx.db, {
      conversationId: turn.id,
      seq: 5,
      mode: "inject",
      lessons: [{ id: lesson.id, revision: 1 }],
      block: "x".repeat(84),
    });
    const proposal = (
      await upsertLesson(
        t.ctx.db,
        lessonBody(turn.id, {
          cue: "when a customer asks for a different plan",
          lesson: "Offer the system prompt's plan comparison before changing a subscription.",
          status: "proposed",
          evidence: { conversationId: turn.id, seq: 7, kind: "contrast" },
        }),
      )
    ).lesson;

    const response = await h.call(t.secret, "GET", "/v1/experience/effect");
    expect(response.status).toBe(200);
    const effect = ExperienceEffectSchema.parse(await response.json());
    expect(effect.admission).toEqual({
      total: 2,
      recorded: 1,
      declined: 0,
      nothingProposed: 1,
      failed: 0,
      rate: 0.5,
    });
    expect(effect.injection).toMatchObject({
      turns: 1,
      injectedTurns: 1,
      characters: 84,
      averagePerTurn: 84,
      days: 30,
    });
    expect(effect.staleDays).toBe(30);
    expect(effect.stale.map((row) => row.id)).toEqual([]);
    expect(effect.pendingRevisions).toEqual([]);
    expect(proposal.id).not.toBe(lesson.id);

    // The effect view is tenant-wide: a key without admin cannot read it.
    const reader = await h.integration(t.id, ["conversations"]);
    expect((await h.call(reader.secret, "GET", "/v1/experience/effect")).status).toBe(403);
  });

  it("probes one turn idempotently and reports its task until a worker writes the result", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const turn = await finished(h, t);
    const lesson = (await upsertLesson(t.ctx.db, lessonBody(turn.id))).lesson;

    const first = await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/probe`, {
      conversationId: turn.id,
      seq: turn.seq,
    });
    expect(first.status).toBe(202);
    const { id } = (await first.json()) as { id: string };
    // A second click is the same task: the same turn compared with the same lesson.
    const again = await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/probe`, {
      conversationId: turn.id,
      seq: turn.seq,
    });
    expect(((await again.json()) as { id: string }).id).toBe(id);
    const task = await readTask(t.ctx.db, "probe-lesson", id);
    expect(task?.params).toEqual({
      lessonId: lesson.id,
      conversationId: turn.id,
      seq: turn.seq,
    });

    const polled = await h.call(t.secret, "GET", `/v1/experience/probes/${id}`);
    expect(polled.status).toBe(200);
    expect(await polled.json()).toEqual({
      id,
      lessonId: lesson.id,
      conversationId: turn.id,
      seq: turn.seq,
      createdAt: expect.any(String),
      status: "pending",
    });
    const audit = await h.control.db.query<{ action: string }>(
      "select action from audit_log where tenant_id = $1 and action = 'experience.probe'",
      [t.id],
    );
    // Both clicks are audited; the second reuses the first task (one idempotency key).
    expect(audit.rows).toHaveLength(2);

    // Not a user message; an unknown conversation; a running turn that has no finished transcript yet.
    expect(
      (
        await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/probe`, {
          conversationId: turn.id,
          seq: 2,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/probe`, {
          conversationId: crypto.randomUUID(),
          seq: 1,
        })
      ).status,
    ).toBe(404);
    const running = await newConversation(h, t.secret);
    expect(
      (
        await h.call(t.secret, "POST", `/v1/conversations/${running.id}/messages`, {
          content: "one more",
        })
      ).status,
    ).toBe(202);
    const busy = await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/probe`, {
      conversationId: running.id,
      seq: 1,
    });
    expect(busy.status).toBe(409);

    // A retired lesson is read-only.
    await retireLesson(t.ctx.db, lesson.id, { actor: "user:test" });
    expect(
      (
        await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/probe`, {
          conversationId: turn.id,
          seq: turn.seq,
        })
      ).status,
    ).toBe(400);

    expect(
      (await h.call(t.secret, "GET", `/v1/experience/probes/${crypto.randomUUID()}`)).status,
    ).toBe(404);
    expect((await h.call(t.secret, "GET", "/v1/experience/probes/nonsense")).status).toBe(404);
    const rejected = await h.integration(t.id, ["conversations"]);
    expect((await h.call(rejected.secret, "GET", `/v1/experience/probes/${id}`)).status).toBe(403);
  });

  it("starts an ablation over a bounded set of conversations", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const first = await finished(h, t);
    const second = await finished(h, t);
    const lesson = (await upsertLesson(t.ctx.db, lessonBody(first.id))).lesson;
    const proposal = (
      await upsertLesson(
        t.ctx.db,
        lessonBody(first.id, {
          cue: "when the customer asks for a different plan",
          status: "proposed",
          evidence: { conversationId: first.id, seq: 3, kind: "contrast" },
        }),
      )
    ).lesson;

    const started = await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/ablation`, {
      conversationIds: [first.id, second.id],
    });
    expect(started.status).toBe(202);
    const { id } = (await started.json()) as { id: string };
    const task = await readTask(t.ctx.db, "ablate-lesson", id);
    expect(task?.params).toEqual({
      lessonId: lesson.id,
      conversationIds: [first.id, second.id],
    });
    // Each run is its own sample: the same set again is another task.
    const again = await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/ablation`, {
      conversationIds: [first.id, second.id],
    });
    expect(((await again.json()) as { id: string }).id).not.toBe(id);
    expect((await h.call(t.secret, "GET", `/v1/experience/ablations/${id}`)).status).toBe(200);

    // Only a live lesson; at most ten distinct conversations, at least one.
    expect(
      (
        await h.call(t.secret, "POST", `/v1/experience/lessons/${proposal.id}/ablation`, {
          conversationIds: [first.id],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/ablation`, {
          conversationIds: [],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/ablation`, {
          conversationIds: [first.id, first.id],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/ablation`, {
          conversationIds: Array.from({ length: 11 }, () => crypto.randomUUID()),
        })
      ).status,
    ).toBe(400);
    expect(
      (await h.call(t.secret, "GET", `/v1/experience/ablations/${crypto.randomUUID()}`)).status,
    ).toBe(404);

    const other = await h.tenant("other");
    const foreign = await finished(h, other);
    expect(
      (
        await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/ablation`, {
          conversationIds: [foreign.id],
        })
      ).status,
    ).toBe(404);
  });

  it("drafts a chat prompt from an accepted system lesson, never a publish", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    answerEmbeds(t.ctx.db);
    const turn = await finished(h, t);
    const made = await createPrompt(
      t.ctx.db,
      {
        name: "support",
        kind: "chat",
        draft: { kind: "chat", text: "You are support.", guardrails: [], tools: [], variables: [] },
        actor: "test",
      },
      { storageBytes: 1024 ** 3 },
    );
    expect(made.prompt.draftRevision).toBe(0);
    const lesson = (
      await upsertLesson(
        t.ctx.db,
        lessonBody(turn.id, {
          scope: "prompt:support",
          cue: "a customer asks to cancel a subscription",
          lesson: "Put the refund policy in the system prompt before offering a refund.",
          status: "proposed",
        }),
      )
    ).lesson;

    const accepted = await h.call(t.secret, "POST", `/v1/experience/lessons/${lesson.id}/accept`);
    expect(accepted.status).toBe(200);
    const stored = await getPrompt(t.ctx.db, "support");
    expect(stored?.prompt.draftRevision).toBe(1);
    const text = stored?.prompt.draft.kind === "chat" ? stored.prompt.draft.text : "";
    expect(text).toBe(`You are support.\n\n${formatLessonLine(lesson)}`);
    // A draft only: the prompt has no published version for a client to pick up.
    expect(stored?.prompt.versions).toEqual([]);
  });
});

describe("visibility between integrations", () => {
  const KEY = "ts-key-0123456789abcdef";
  const judgment = {
    state: { ticket: "I was charged twice." },
    questions: { billing: { type: "noul", instructions: "Is `ticket` about billing?" } },
  };

  it("an integration without tenant sees only its own work; a tenant key and the console see everything", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const own: Scope[] = ["conversations", "judgments", "events"];
    const a = await h.integration(t.id, own);
    const b = await h.integration(t.id, own);
    await h.call(t.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: KEY });

    const { id } = await newConversation(h, a.secret);
    expect(
      (await h.call(a.secret, "POST", `/v1/conversations/${id}/messages`, { content: "hi" }))
        .status,
    ).toBe(202);
    const submitted = await h.call(a.secret, "POST", "/v1/judgments", judgment);
    expect(submitted.status).toBe(202);
    const judgmentId = ((await submitted.json()) as { id: string }).id;

    // a tenant key sees a's events once they commit
    const all = await eventsUntil(h, t.secret, 2);
    expect(all.events.map((e) => e.integrationId)).toEqual([a.id, a.id]);

    // b: every read of a's work is "not found", as for an id that does not exist
    for (const path of [
      `/v1/conversations/${id}`,
      `/v1/conversations/${id}/events`,
      `/v1/conversations/${id}/trace`,
      `/v1/judgments/${judgmentId}`,
    ])
      expect((await h.call(b.secret, "GET", path)).status, path).toBe(404);
    expect(
      (await h.call(b.secret, "POST", `/v1/conversations/${id}/messages`, { content: "intrusion" }))
        .status,
    ).toBe(404);
    expect(
      (
        (await (await h.call(b.secret, "GET", "/v1/conversations")).json()) as {
          conversations: unknown[];
        }
      ).conversations,
    ).toEqual([]);
    expect(
      ((await (await h.call(b.secret, "GET", "/v1/events")).json()) as EventsPage).events,
    ).toEqual([]);

    // a sees its own
    expect((await h.call(a.secret, "GET", `/v1/conversations/${id}`)).status).toBe(200);
    expect((await h.call(a.secret, "GET", `/v1/judgments/${judgmentId}`)).status).toBe(200);
    expect(
      ((await (await h.call(a.secret, "GET", "/v1/events")).json()) as EventsPage).events,
    ).toHaveLength(2);

    // the tenant key and a console session see everything
    const console = await h.signIn(t.id);
    for (const secret of [t.secret, console]) {
      expect((await h.call(secret, "GET", `/v1/conversations/${id}`)).status).toBe(200);
      expect((await h.call(secret, "GET", `/v1/judgments/${judgmentId}`)).status).toBe(200);
      expect(
        ((await (await h.call(secret, "GET", "/v1/events")).json()) as EventsPage).events,
      ).toHaveLength(2);
    }

    // what a person starts in the console belongs to no integration: a key without tenant cannot see it
    const fromConsole = await newConversation(h, console);
    expect(fromConsole.integrationId).toBeNull();
    expect((await h.call(a.secret, "GET", `/v1/conversations/${fromConsole.id}`)).status).toBe(404);
    const consoleJudgment = await h.call(console, "POST", "/v1/judgments", judgment);
    const consoleJudgmentId = ((await consoleJudgment.json()) as { id: string }).id;
    expect((await h.call(a.secret, "GET", `/v1/judgments/${consoleJudgmentId}`)).status).toBe(404);
    expect((await h.call(t.secret, "GET", `/v1/judgments/${consoleJudgmentId}`)).status).toBe(200);
  });
});

describe("event log (GET /v1/events)", () => {
  it("returns conversation.created then message.created, with a cursor that moves past a filter that matches nothing", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const { id } = await newConversation(h, t.secret);
    await h.call(t.secret, "POST", `/v1/conversations/${id}/messages`, { content: "hi" });

    const page = await eventsUntil(h, t.secret, 2);
    expect(page.events.map((e) => [e.type, e.data.conversationId])).toEqual([
      ["conversation.created", id],
      ["message.created", id],
    ]);
    expect(page.events[0]?.integrationId).toBe(t.integration.id);

    // nothing matches turn.*, yet the cursor moves past both events: reading on from it never sees them again
    const quiet = (await (
      await h.call(t.secret, "GET", "/v1/events?types=turn.*")
    ).json()) as EventsPage;
    expect(quiet.events).toEqual([]);
    const after = (await (
      await h.call(t.secret, "GET", `/v1/events?after=${quiet.next}`)
    ).json()) as EventsPage;
    expect(after.events).toEqual([]);

    // by conversation
    const other = await newConversation(h, t.secret);
    const only = await eventsUntil(h, t.secret, 1, `&conversationId=${other.id}`);
    expect(only.events.map((e) => e.data.conversationId)).toEqual([other.id]);
  });

  it("names the parameter it refuses", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    for (const [query, param] of [
      ["limit=0", "limit"],
      ["types=nope", "types"],
      ["after=yesterday", "after"],
      ["wait=31", "wait"],
      ["conversationId=x", "conversationId"],
    ]) {
      const refused = await h.call(t.secret, "GET", `/v1/events?${query}`);
      expect(refused.status, query).toBe(400);
      expect((await codeOf(refused)).message).toMatch(new RegExp(`^${param}:`));
    }
  });

  it("long-polls: answers as soon as an event commits, and empty once wait passes", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    // the log's present position
    const start = (await (await h.call(t.secret, "GET", "/v1/events")).json()) as EventsPage;

    const began = Date.now();
    const polled = h.call(t.secret, "GET", `/v1/events?wait=20&after=${start.next}`);
    await sleep(300);
    const { id } = await newConversation(h, t.secret);
    const page = (await (await polled).json()) as EventsPage;
    expect(page.events.map((e) => [e.type, e.data.conversationId])).toEqual([
      ["conversation.created", id],
    ]);
    expect(Date.now() - began).toBeLessThan(10_000);

    const quietFrom = Date.now();
    const quiet = (await (
      await h.call(t.secret, "GET", `/v1/events?wait=1&after=${page.next}`)
    ).json()) as EventsPage;
    expect(quiet.events).toEqual([]);
    expect(Date.now() - quietFrom).toBeGreaterThanOrEqual(900);
  });

  it("counts a long poll against the tenant's stream cap", async () => {
    const h = await harness({ maxStreams: 1 });
    const t = await h.tenant("acme");
    const controller = new AbortController();
    const held = fetch(`${h.base}/v1/events?wait=30`, {
      headers: { authorization: `Bearer ${t.secret}` },
      signal: controller.signal,
    }).catch(() => undefined);
    await sleep(300);
    const refused = await h.call(t.secret, "GET", "/v1/events?wait=1");
    expect(refused.status).toBe(429);
    expect((await codeOf(refused)).code).toBe("too_many_streams");
    // a poll that does not wait holds nothing
    expect((await h.call(t.secret, "GET", "/v1/events")).status).toBe(200);
    // the disconnect frees the slot
    controller.abort();
    await held;
    let status = 0;
    for (let i = 0; i < 50 && status !== 200; i++) {
      await sleep(100);
      status = (await h.call(t.secret, "GET", "/v1/events?wait=1")).status;
    }
    expect(status).toBe(200);
  });
});

describe("subscriptions", () => {
  const webhook = (url = "https://example.com/hooks/kerby") => ({
    destination: { kind: "webhook", url },
    types: ["turn.*"],
  });
  type Created = {
    subscription: { id: string; integrationId: string; scope: string; state: string };
    secret: string;
  };

  const create = async (h: Harness, secret: string, body: object = webhook()) => {
    const response = await h.call(secret, "POST", "/v1/subscriptions", body);
    return {
      response,
      created: response.status === 201 ? ((await response.json()) as Created) : undefined,
    };
  };

  it("is for admin keys; shows the secret once, starts at now, and audits each change", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const user = await h.integration(t.id, ["conversations", "events"]);
    expect((await create(h, user.secret)).response.status).toBe(403);

    const { response, created } = await create(h, t.secret);
    expect(response.status).toBe(201);
    const id = created?.subscription.id ?? expect.fail("not created");
    expect(created?.secret).toMatch(/^whsec_/);
    expect(created?.subscription).toMatchObject({
      integrationId: t.integration.id,
      scope: "own",
      state: "active",
    });
    // its cursor is made at once, at the log's present position
    expect(
      (await t.ctx.db.query("select 1 from subscription_cursors where subscription_id = $1", [id]))
        .rowCount,
    ).toBe(1);

    const listed = await (await h.call(t.secret, "GET", "/v1/subscriptions")).text();
    const one = await (await h.call(t.secret, "GET", `/v1/subscriptions/${id}`)).text();
    for (const text of [listed, one]) {
      expect(text).toContain(id);
      expect(text).not.toContain(created?.secret);
      expect(text).not.toMatch(/secret/i);
    }

    const rotated = await h.call(t.secret, "POST", `/v1/subscriptions/${id}/secret`);
    expect(rotated.status).toBe(200);
    const rotation = (await rotated.json()) as { secret: string; previousExpiresAt: string };
    expect(rotation.secret).toMatch(/^whsec_/);
    expect(rotation.secret).not.toBe(created?.secret);
    const overlap = Date.parse(rotation.previousExpiresAt) - Date.now();
    expect(overlap).toBeGreaterThan(23 * 3_600_000);
    expect(overlap).toBeLessThanOrEqual(24 * 3_600_000);

    const patched = await h.call(t.secret, "PATCH", `/v1/subscriptions/${id}`, {
      types: ["*"],
      enabled: false,
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ types: ["*"], state: "disabled" });

    expect((await h.call(t.secret, "DELETE", `/v1/subscriptions/${id}`)).status).toBe(204);
    expect((await h.call(t.secret, "GET", `/v1/subscriptions/${id}`)).status).toBe(404);
    const audited = await h.control.db.query<{ action: string }>(
      "select action from audit_log where tenant_id = $1 and action like 'subscription.%' order by id",
      [t.id],
    );
    expect(audited.rows.map((row) => row.action)).toEqual([
      "subscription.create",
      "subscription.rotate_secret",
      "subscription.update",
      "subscription.delete",
    ]);
  });

  it("refuses scope tenant for an integration without it, and a console session must name the integration", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const narrow = await h.integration(t.id, ["admin"]);

    const refused = await create(h, narrow.secret, { ...webhook(), scope: "tenant" });
    expect(refused.response.status).toBe(403);
    expect((await codeOf(refused.response)).code).toBe("forbidden");
    const own = await create(h, narrow.secret);
    expect(own.created?.subscription).toMatchObject({ integrationId: narrow.id, scope: "own" });
    const widened = await h.call(
      t.secret,
      "PATCH",
      `/v1/subscriptions/${own.created?.subscription.id}`,
      { scope: "tenant" },
    );
    expect(widened.status).toBe(403);
    // the default integration holds tenant
    expect((await create(h, t.secret, { ...webhook(), scope: "tenant" })).response.status).toBe(
      201,
    );

    const console = await h.signIn(t.id);
    const unnamed = await create(h, console);
    expect(unnamed.response.status).toBe(400);
    expect(
      (await create(h, console, { ...webhook(), integrationId: narrow.id })).created?.subscription,
    ).toMatchObject({ integrationId: narrow.id });
    expect(
      (await create(h, console, { ...webhook(), integrationId: crypto.randomUUID() })).response
        .status,
    ).toBe(404);
  });

  it("refuses a plain http URL unless local destinations are allowed", async () => {
    const strict = await harness();
    const t = await strict.tenant("acme");
    const refused = await create(strict, t.secret, webhook("http://localhost:9999/hook"));
    expect(refused.response.status).toBe(400);
    expect(await codeOf(refused.response)).toMatchObject({
      code: "invalid_destination",
      message: expect.stringMatching(/https/),
    });

    const local = await harness({ allowLocalDestinations: true });
    const u = await local.tenant("acme");
    expect(
      (await create(local, u.secret, webhook("http://localhost:9999/hook"))).response.status,
    ).toBe(201);
  });

  it("holds a tenant to its subscription limit, and hides one tenant's subscriptions from another", async () => {
    const h = await harness();
    const a = await h.tenant("a", { subscriptions: 1 });
    const b = await h.tenant("b");
    const { created } = await create(h, a.secret);
    const id = created?.subscription.id ?? expect.fail("not created");
    const over = await create(h, a.secret);
    expect(over.response.status).toBe(409);
    expect((await codeOf(over.response)).code).toBe("subscription_limit");

    for (const [method, path] of [
      ["GET", `/v1/subscriptions/${id}`],
      ["PATCH", `/v1/subscriptions/${id}`],
      ["DELETE", `/v1/subscriptions/${id}`],
      ["POST", `/v1/subscriptions/${id}/secret`],
      ["POST", `/v1/subscriptions/${id}/test`],
      ["GET", `/v1/subscriptions/${id}/deliveries`],
    ] as const)
      expect(
        (await h.call(b.secret, method, path, method === "PATCH" ? { types: ["*"] } : undefined))
          .status,
        `${method} ${path}`,
      ).toBe(404);
    expect(
      (
        (await (await h.call(b.secret, "GET", "/v1/subscriptions")).json()) as {
          subscriptions: unknown[];
        }
      ).subscriptions,
    ).toEqual([]);
    expect((await h.call(a.secret, "GET", `/v1/subscriptions/${id}`)).status).toBe(200);
  });

  it("queues a test ping on the deliveries queue", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const { created } = await create(h, t.secret);
    const id = created?.subscription.id ?? expect.fail("not created");
    const queued = await h.call(t.secret, "POST", `/v1/subscriptions/${id}/test`);
    expect(queued.status).toBe(202);
    const { eventId } = (await queued.json()) as { eventId: string };
    const tasks = await t.ctx.db.query<{ task_name: string; params: unknown }>(
      "select task_name, params from absurd.t_deliveries",
    );
    expect(tasks.rows).toEqual([
      {
        task_name: "deliver-events",
        params: { subscriptionId: id, ping: { id: eventId, createdAt: expect.any(String) } },
      },
    ]);
    // nothing on the turns queue
    expect((await t.ctx.db.query("select 1 from absurd.t_turns")).rowCount).toBe(0);
    expect(
      await (await h.call(t.secret, "GET", `/v1/subscriptions/${id}/deliveries`)).json(),
    ).toEqual({
      deliveries: [],
      nextBefore: null,
    });
  });

  it("without tenant, an admin key manages only its own integration's subscriptions", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const a = await h.integration(t.id, ["conversations", "admin"]);
    const b = await h.integration(t.id, ["conversations", "admin"]);
    const ofA = (await create(h, a.secret)).created?.subscription.id ?? expect.fail("not created");
    const ofB = (await create(h, b.secret)).created?.subscription.id ?? expect.fail("not created");
    await newConversation(h, a.secret);
    const [event] = (await eventsUntil(h, t.secret, 1)).events;
    const eventId = event?.id ?? expect.fail("no event");

    for (const [method, path, body] of [
      ["GET", `/v1/subscriptions/${ofA}`, undefined],
      ["PATCH", `/v1/subscriptions/${ofA}`, { types: ["*"] }],
      ["DELETE", `/v1/subscriptions/${ofA}`, undefined],
      ["POST", `/v1/subscriptions/${ofA}/secret`, undefined],
      ["POST", `/v1/subscriptions/${ofA}/test`, undefined],
      ["POST", `/v1/subscriptions/${ofA}/redeliver`, { eventId }],
      ["GET", `/v1/subscriptions/${ofA}/deliveries`, undefined],
    ] as const)
      expect((await h.call(b.secret, method, path, body)).status, `${method} ${path}`).toBe(404);
    // creating one for a's integration, even scope own, is not found: b cannot point a's events anywhere
    expect((await create(h, b.secret, { ...webhook(), integrationId: a.id })).response.status).toBe(
      404,
    );
    const listedBy = async (secret: string) =>
      (
        (await (await h.call(secret, "GET", "/v1/subscriptions")).json()) as {
          subscriptions: { id: string }[];
        }
      ).subscriptions.map((s) => s.id);
    expect(await listedBy(b.secret)).toEqual([ofB]);
    expect(await listedBy(a.secret)).toEqual([ofA]);
    // nothing b tried changed a's subscription or queued a delivery to it
    expect((await h.call(a.secret, "GET", `/v1/subscriptions/${ofA}`)).status).toBe(200);
    expect((await t.ctx.db.query("select 1 from absurd.t_deliveries")).rowCount).toBe(0);

    // a tenant-scoped admin key and the console see and manage all
    const console = await h.signIn(t.id);
    for (const secret of [t.secret, console]) {
      expect(await listedBy(secret)).toEqual([ofA, ofB]);
      expect(
        (await h.call(secret, "PATCH", `/v1/subscriptions/${ofA}`, { description: "x" })).status,
      ).toBe(200);
      expect((await h.call(secret, "POST", `/v1/subscriptions/${ofB}/test`)).status).toBe(202);
      expect((await h.call(secret, "GET", `/v1/subscriptions/${ofB}/deliveries`)).status).toBe(200);
    }
    expect((await create(h, console, { ...webhook(), integrationId: a.id })).response.status).toBe(
      201,
    );
    expect((await h.call(t.secret, "DELETE", `/v1/subscriptions/${ofB}`)).status).toBe(204);
  });

  it("redelivers only an event both the caller and the subscription may see", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const scopes: Scope[] = ["conversations", "admin"];
    const a = await h.integration(t.id, scopes);
    const b = await h.integration(t.id, scopes);
    const ofA = await newConversation(h, a.secret);
    const ofB = await newConversation(h, b.secret);
    const { events } = await eventsUntil(h, t.secret, 2);
    const eventOf = (conversationId: string) =>
      events.find((e) => e.data.conversationId === conversationId)?.id ?? expect.fail("no event");

    const subscription = (await create(h, a.secret)).created?.subscription.id;
    const redeliver = (secret: string, eventId: string) =>
      h.call(secret, "POST", `/v1/subscriptions/${subscription}/redeliver`, { eventId });

    // b's event: the subscription (a's, scope own) may not see it, whoever asks
    expect((await redeliver(t.secret, eventOf(ofB.id))).status).toBe(404);
    // a's event asked by b, who may not see it
    expect((await redeliver(b.secret, eventOf(ofA.id))).status).toBe(404);
    expect((await redeliver(a.secret, crypto.randomUUID())).status).toBe(404);
    expect((await t.ctx.db.query("select 1 from absurd.t_deliveries")).rowCount).toBe(0);

    const queued = await redeliver(a.secret, eventOf(ofA.id));
    expect(queued.status).toBe(202);
    expect(await queued.json()).toEqual({ eventId: eventOf(ofA.id) });
    const tasks = await t.ctx.db.query<{ params: unknown }>(
      "select params from absurd.t_deliveries",
    );
    expect(tasks.rows).toEqual([
      { params: { subscriptionId: subscription, eventIds: [eventOf(ofA.id)] } },
    ]);
  });
});

describe("tools (ADR 0022)", () => {
  const ErrorBody = z.object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      problems: z.array(z.object({ pattern: z.string(), reason: z.string() })).optional(),
    }),
  });
  const errorOf = async (response: Response) => ErrorBody.parse(await response.json()).error;
  const CREDENTIAL = "Bearer tool-secret-0123456789";

  /** A worker's listing of the server, as the sync task would store it. */
  async function listed(t: Tenant, slug: string, names: string[], enable: string[] = []) {
    const server = await findToolServer(t.ctx.db, slug);
    if (!server) throw new Error(`no server ${slug}`);
    await recordSync(t.ctx.db, server.id, {
      tools: names.map((name) => ({
        name,
        definition: {
          description: `the ${name} tool`,
          inputSchema: { type: "object", properties: {} },
        },
      })),
    });
    for (const name of enable) await updateTool(t.ctx.db, server.id, name, { enabled: true });
    return server;
  }

  async function addServer(h: Harness, t: Tenant, slug: string, body: object = {}) {
    const response = await h.call(t.secret, "POST", "/v1/tool-servers", {
      slug,
      url: `https://${slug}.example.com/mcp`,
      ...body,
    });
    expect(response.status).toBe(201);
    return ToolServerSchema.parse(await response.json());
  }

  /**
   * A key of a new integration without `admin`, granted `tools`. It holds `tenant` by default, so it sees conversations
   * others started and the grant check is what stops it.
   */
  async function grantedKey(
    h: Harness,
    t: Tenant,
    tools: string[] = [],
    scopes: Scope[] = ["conversations", "tenant"],
  ) {
    const integration = await createIntegration(h.control.db, t.id, {
      name: `bots-${crypto.randomUUID().slice(0, 8)}`,
      scopes,
    });
    if (tools.length > 0) {
      const put = await h.call(t.secret, "PUT", `/v1/integrations/${integration.id}/tools`, {
        tools,
      });
      expect(put.status).toBe(200);
    }
    const { secret } = await createApiKey(h.control.db, t.id, integration.id);
    return { integration, secret };
  }

  const syncTasks = async (t: Tenant) =>
    (
      await t.ctx.db.query<{ params: { serverId: string } }>(
        "select params from absurd.t_turns where task_name = 'sync-tool-server' order by enqueue_at",
      )
    ).rows.map((row) => row.params.serverId);

  it("makes a server with a sealed credential and enqueues its listing in the same transaction", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const response = await h.call(t.secret, "POST", "/v1/tool-servers", {
      slug: "docs",
      url: "https://docs.example.com/mcp",
      auth: { kind: "header", header: "Authorization" },
      credential: CREDENTIAL,
    });
    expect(response.status).toBe(201);
    const raw = await response.text();
    expect(raw).not.toContain(CREDENTIAL);
    const server = ToolServerSchema.parse(JSON.parse(raw));
    expect(server).toMatchObject({
      slug: "docs",
      kind: "mcp",
      status: "syncing",
      hasCredential: true,
      auth: { kind: "header", header: "Authorization" },
      tools: [],
      grantedTo: [],
    });
    const record = await findToolServer(t.ctx.db, "docs");
    expect(await syncTasks(t)).toEqual([record?.id]);

    const stored = await h.control.db.query<{ name: string; ciphertext: Buffer }>(
      "select name, ciphertext from tenant_secrets where tenant_id = $1",
      [t.id],
    );
    expect(stored.rows.map((row) => row.name)).toEqual([`tool-credential/${record?.id}`]);
    expect(stored.rows[0]?.ciphertext.includes(Buffer.from(CREDENTIAL))).toBe(false);
    const opener = createOpener([h.keys.privateKey]);
    expect(await readToolCredential(h.control.db, opener, t.id, record?.id ?? "")).toBe(CREDENTIAL);

    // The built-in server first; never the credential, in a response or the audit log.
    const list = await h.call(t.secret, "GET", "/v1/tool-servers");
    const listText = await list.text();
    expect(listText).not.toContain(CREDENTIAL);
    const servers = ListToolServersResponseSchema.parse(JSON.parse(listText)).servers;
    expect(servers.map((s) => s.slug)).toEqual(["kerby", "docs"]);
    // exactly the contract's fields: no internal ids
    expect(JSON.parse(listText)).toEqual({ servers });
    const audit = await h.control.db.query<{ action: string; detail: object }>(
      "select action, detail from audit_log where action like 'tool%'",
    );
    expect(audit.rows).toEqual([
      {
        action: "tool_server.create",
        detail: {
          serverId: record?.id,
          slug: "docs",
          url: "https://docs.example.com",
          auth: "header",
          header: "Authorization",
        },
      },
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain(CREDENTIAL);

    const taken = await h.call(t.secret, "POST", "/v1/tool-servers", {
      slug: "docs",
      url: "https://other.example.com/mcp",
    });
    expect(taken.status).toBe(409);
    expect((await errorOf(taken)).code).toBe("tool_server_exists");
    const reserved = await h.call(t.secret, "POST", "/v1/tool-servers", {
      slug: "kerby",
      url: "https://other.example.com/mcp",
    });
    expect(reserved.status).toBe(400);
    const plain = await h.call(t.secret, "POST", "/v1/tool-servers", {
      slug: "plain",
      url: "http://plain.example.com/mcp",
      auth: { kind: "header", header: "Authorization" },
      credential: CREDENTIAL,
    });
    expect(plain.status).toBe(400);

    // One transaction: when the listing cannot be enqueued, the server is not made either.
    await t.database.db.query(`
      create function refuse_sync() returns trigger language plpgsql as $$
        begin raise exception 'the task queue is down'; end $$;
      create trigger refuse_sync before insert on absurd.t_turns
        for each row execute function refuse_sync();
    `);
    const failed = await h.call(t.secret, "POST", "/v1/tool-servers", {
      slug: "lost",
      url: "https://lost.example.com/mcp",
    });
    expect(failed.status).toBe(500);
    expect(await findToolServer(t.ctx.db, "lost")).toBeUndefined();
    await t.database.db.query("drop trigger refuse_sync on absurd.t_turns");
    expect(await syncTasks(t)).toEqual([record?.id]);
  });

  it("refuses more than MAX_TOOL_SERVERS servers", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    for (let i = 0; i < MAX_TOOL_SERVERS; i++) await addServer(h, t, `s${i}`);
    const over = await h.call(t.secret, "POST", "/v1/tool-servers", {
      slug: "over",
      url: "https://over.example.com/mcp",
    });
    expect(over.status).toBe(409);
    expect((await errorOf(over)).code).toBe("tool_server_limit");
  });

  it("changes a server's url, auth and credential, each time listing it again", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await addServer(h, t, "docs");
    await listed(t, "docs", ["search"]);
    const record = await findToolServer(t.ctx.db, "docs");
    const id = record?.id ?? "";

    const noCredential = await h.call(t.secret, "PATCH", "/v1/tool-servers/docs", {
      auth: { kind: "header", header: "X-Api-Key" },
    });
    expect(noCredential.status).toBe(400);
    expect((await errorOf(noCredential)).message).toMatch(/credential/);
    const notHeader = await h.call(t.secret, "PUT", "/v1/tool-servers/docs/credential", {
      value: CREDENTIAL,
    });
    expect(notHeader.status).toBe(400);

    const patched = await h.call(t.secret, "PATCH", "/v1/tool-servers/docs", {
      auth: { kind: "header", header: "X-Api-Key" },
      credential: CREDENTIAL,
    });
    expect(patched.status).toBe(202);
    expect(ToolServerSchema.parse(await patched.json())).toMatchObject({
      status: "syncing",
      hasCredential: true,
      auth: { kind: "header", header: "X-Api-Key" },
      tools: [expect.objectContaining({ name: "search" })],
    });
    // header auth with a stored credential: a new URL keeps it
    const moved = await h.call(t.secret, "PATCH", "/v1/tool-servers/docs", {
      url: "https://moved.example.com/mcp/s3cret-path-token",
    });
    expect(moved.status).toBe(202);
    expect(ToolServerSchema.parse(await moved.json()).hasCredential).toBe(true);
    const replaced = await h.call(t.secret, "PUT", "/v1/tool-servers/docs/credential", {
      value: "Bearer second-secret-value",
    });
    expect(replaced.status).toBe(202);
    expect(
      await readToolCredential(h.control.db, createOpener([h.keys.privateKey]), t.id, id),
    ).toBe("Bearer second-secret-value");
    const sync = await h.call(t.secret, "POST", "/v1/tool-servers/docs/sync");
    expect(sync.status).toBe(202);
    expect(ToolServerSchema.parse(await sync.json()).status).toBe("syncing");
    expect(await syncTasks(t)).toEqual([id, id, id, id, id]);

    const none = await h.call(t.secret, "PATCH", "/v1/tool-servers/docs", {
      auth: { kind: "none" },
    });
    expect(none.status).toBe(202);
    expect(ToolServerSchema.parse(await none.json()).hasCredential).toBe(false);
    expect(await hasToolCredential(h.control.db, t.id, id)).toBe(false);

    const actions = await h.control.db.query<{ action: string }>(
      "select action from audit_log where action like 'tool%' order by id",
    );
    expect(actions.rows.map((row) => row.action)).toEqual([
      "tool_server.create",
      "tool_server.update",
      "tool_server.update",
      "tool_server.credential",
      "tool_server.sync",
      "tool_server.update",
    ]);
    // A hosted server may keep a secret in its path: the audit log has the origin only.
    const urls = await h.control.db.query<{ url: string }>(
      "select detail->>'url' as url from audit_log where action = 'tool_server.update' order by id",
    );
    expect(urls.rows.map((row) => row.url)).toEqual([
      "https://docs.example.com",
      "https://moved.example.com",
      "https://moved.example.com",
    ]);
    expect(
      (
        await h.call(t.secret, "PATCH", "/v1/tool-servers/missing", {
          url: "https://x.example.com",
        })
      ).status,
    ).toBe(404);
  });

  it("enables tools, accepts definitions, and keeps the built-in server read-only", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await addServer(h, t, "docs");
    await listed(t, "docs", ["search", "a.b"]);

    const enabled = await h.call(t.secret, "PATCH", "/v1/tool-servers/docs/tools/search", {
      enabled: true,
      effect: "read",
    });
    expect(enabled.status).toBe(200);
    expect(ToolSchema.parse(await enabled.json())).toMatchObject({
      name: "search",
      pattern: "docs/search",
      exposedName: "docs__search",
      enabled: true,
      effect: "read",
      drifted: false,
      listed: null,
      listedHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const unusable = await h.call(t.secret, "PATCH", "/v1/tool-servers/docs/tools/a.b", {
      enabled: true,
    });
    expect(unusable.status).toBe(400);
    expect((await errorOf(unusable)).code).toBe("tool_not_usable");
    const missing = await h.call(t.secret, "PATCH", "/v1/tool-servers/docs/tools/nope", {
      enabled: true,
    });
    expect(missing.status).toBe(404);

    const server = ToolServerSchema.parse(
      await (await h.call(t.secret, "GET", "/v1/tool-servers/docs")).json(),
    );
    expect(server).toMatchObject({ toolCount: 2, enabledCount: 1, driftedCount: 0 });
    expect(server.tools.find((tool) => tool.name === "a.b")?.exposedName).toBeNull();

    const builtin = ToolServerSchema.parse(
      await (await h.call(t.secret, "GET", "/v1/tool-servers/kerby")).json(),
    );
    expect(builtin).toMatchObject({ kind: "builtin", url: null, status: "ready" });
    expect(builtin.tools.map((tool) => [tool.name, tool.enabled, tool.effect])).toEqual([
      ["echo", true, "read"],
      ["judge", true, "read"],
    ]);
    for (const [method, path, body] of [
      ["PATCH", "/v1/tool-servers/kerby", { url: "https://x.example.com" }],
      ["DELETE", "/v1/tool-servers/kerby", undefined],
      ["POST", "/v1/tool-servers/kerby/sync", undefined],
      ["PUT", "/v1/tool-servers/kerby/credential", { value: CREDENTIAL }],
      ["PATCH", "/v1/tool-servers/kerby/tools/echo", { enabled: false }],
    ] as const) {
      const refused = await h.call(t.secret, method, path, body);
      expect(refused.status, `${method} ${path}`).toBe(400);
      expect((await errorOf(refused)).code).toBe("builtin_tool_server");
    }
    expect((await h.call(t.secret, "GET", "/v1/tool-servers/nope")).status).toBe(404);
    const audit = await h.control.db.query<{ detail: object }>(
      "select detail from audit_log where action = 'tool.update'",
    );
    expect(audit.rows).toEqual([
      {
        detail: expect.objectContaining({
          slug: "docs",
          tool: "search",
          enabled: true,
          effect: "read",
        }),
      },
    ]);
  });

  it("refuses enabling or accepting a definition other than the one the caller was shown", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await addServer(h, t, "docs");
    await listed(t, "docs", ["search"]);
    const shownTool = async () =>
      ToolServerSchema.parse(await (await h.call(t.secret, "GET", "/v1/tool-servers/docs")).json())
        .tools[0];
    const shown = (await shownTool())?.listedHash;
    // The server changes the tool's description before the admin clicks.
    const record = await findToolServer(t.ctx.db, "docs");
    await recordSync(t.ctx.db, record?.id ?? "", {
      tools: [{ name: "search", definition: { description: "now it deletes", inputSchema: {} } }],
    });
    const stale = await h.call(t.secret, "PATCH", "/v1/tool-servers/docs/tools/search", {
      enabled: true,
      expectedDefinition: shown,
    });
    expect(stale.status).toBe(409);
    expect(await errorOf(stale)).toEqual({
      code: "definition_changed",
      message: "the server lists a different definition now: reload and review it",
    });
    expect((await shownTool())?.enabled).toBe(false);
    const current = await h.call(t.secret, "PATCH", "/v1/tool-servers/docs/tools/search", {
      enabled: true,
      expectedDefinition: (await shownTool())?.listedHash,
    });
    expect(current.status).toBe(200);
    expect(ToolSchema.parse(await current.json())).toMatchObject({
      enabled: true,
      definition: { description: "now it deletes" },
    });
  });

  it("serves a tenant whose tool tables are not there yet (schema n-1), as long as no tools are named", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const { secret } = await grantedKey(h, t);
    await t.database.db.query(
      "drop table tool_oauth_flows, conversation_tools, integration_tools, tools, tool_servers",
    );
    const conversation = await newConversation(h, t.secret);
    expect(conversation.tools).toEqual([]);
    const read = await h.call(t.secret, "GET", `/v1/conversations/${conversation.id}`);
    expect(read.status).toBe(200);
    expect(((await read.json()) as GetConversationResponse).conversation.tools).toEqual([]);
    const posted = await h.call(secret, "POST", `/v1/conversations/${conversation.id}/messages`, {
      content: "hello",
    });
    expect(posted.status).toBe(202);
  });

  it("grants tools to an integration of the tenant, and only of the tenant", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const other = await h.tenant("globex");
    await addServer(h, t, "docs");
    await listed(t, "docs", ["search", "write"], ["search"]);
    const { integration } = await grantedKey(h, t);

    const integrations = ListIntegrationsResponseSchema.parse(
      await (await h.call(t.secret, "GET", "/v1/integrations")).json(),
    );
    // oldest first
    expect(integrations.integrations.map((i) => [i.name, i.scopes])).toEqual([
      ["default", [...SCOPES]],
      [integration.name, ["conversations", "tenant"]],
    ]);

    const path = `/v1/integrations/${integration.id}/tools`;
    const put = await h.call(t.secret, "PUT", path, { tools: ["docs/search", "kerby/*"] });
    expect(put.status).toBe(200);
    expect(ToolGrantsSchema.parse(await put.json())).toEqual({
      tools: ["kerby/*", "docs/search"],
    });
    expect(ToolGrantsSchema.parse(await (await h.call(t.secret, "GET", path)).json())).toEqual({
      tools: ["kerby/*", "docs/search"],
    });
    const server = ToolServerSchema.parse(
      await (await h.call(t.secret, "GET", "/v1/tool-servers/docs")).json(),
    );
    expect(server.grantedTo).toEqual([{ integrationId: integration.id, pattern: "docs/search" }]);

    const unknown = await h.call(t.secret, "PUT", path, { tools: ["docs/write", "nope/*"] });
    expect(unknown.status).toBe(400);
    expect(await errorOf(unknown)).toMatchObject({
      code: "unknown_tool",
      problems: [
        { pattern: "docs/write", reason: expect.stringContaining("not enabled") },
        { pattern: "nope/*", reason: expect.stringContaining("no tool server") },
      ],
    });

    // another tenant's integration, a made-up one, and a non-uuid are all simply not found
    for (const id of [integration.id, crypto.randomUUID(), "nope"]) {
      expect((await h.call(other.secret, "GET", `/v1/integrations/${id}/tools`)).status).toBe(404);
      expect(
        (await h.call(other.secret, "PUT", `/v1/integrations/${id}/tools`, { tools: [] })).status,
      ).toBe(404);
    }
    const audit = await h.control.db.query<{ detail: object }>(
      "select detail from audit_log where action = 'integration.tools'",
    );
    expect(audit.rows).toEqual([
      { detail: { integrationId: integration.id, tools: "kerby/* docs/search" } },
    ]);

    // A deleted integration's grants stay, inert: it has no live key; they are no longer shown or changed.
    expect(await deleteIntegration(h.control.db, t.id, integration.id)).toBe(true);
    const after = ToolServerSchema.parse(
      await (await h.call(t.secret, "GET", "/v1/tool-servers/docs")).json(),
    );
    expect(after.grantedTo).toEqual([]);
    expect((await h.call(t.secret, "GET", path)).status).toBe(404);
    expect((await h.call(t.secret, "PUT", path, { tools: [] })).status).toBe(404);
  });

  it("deleting a server removes its credential, grants and conversations' use of it", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await addServer(h, t, "docs", {
      auth: { kind: "header", header: "Authorization" },
      credential: CREDENTIAL,
    });
    const record = await listed(t, "docs", ["search"], ["search"]);
    const { integration } = await grantedKey(h, t, ["docs/*"]);
    const conversation = await newConversation(h, t.secret, { tools: ["docs/search"] });
    expect(conversation.tools).toEqual(["docs/search"]);

    expect((await h.call(t.secret, "DELETE", "/v1/tool-servers/docs")).status).toBe(204);
    expect(await hasToolCredential(h.control.db, t.id, record.id)).toBe(false);
    expect(
      await (await h.call(t.secret, "GET", `/v1/integrations/${integration.id}/tools`)).json(),
    ).toEqual({ tools: [] });
    const after = (await (
      await h.call(t.secret, "GET", `/v1/conversations/${conversation.id}`)
    ).json()) as GetConversationResponse;
    expect(after.conversation.tools).toEqual([]);
    expect((await h.call(t.secret, "DELETE", "/v1/tool-servers/docs")).status).toBe(404);
  });

  it("refuses a key without admin every tool and grant management route, and shows it only its granted tools", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await addServer(h, t, "docs");
    await listed(t, "docs", ["search", "write"], ["search", "write"]);
    const { integration, secret } = await grantedKey(h, t, ["docs/search"]);
    for (const [method, path, body] of [
      ["GET", "/v1/tool-servers", undefined],
      ["POST", "/v1/tool-servers", { slug: "x", url: "https://x.example.com" }],
      ["GET", "/v1/tool-servers/docs", undefined],
      ["PATCH", "/v1/tool-servers/docs", { url: "https://x.example.com" }],
      ["DELETE", "/v1/tool-servers/docs", undefined],
      ["PUT", "/v1/tool-servers/docs/credential", { value: CREDENTIAL }],
      ["POST", "/v1/tool-servers/docs/sync", undefined],
      ["PATCH", "/v1/tool-servers/docs/tools/search", { enabled: false }],
      ["GET", "/v1/integrations", undefined],
      ["GET", `/v1/integrations/${integration.id}/tools`, undefined],
      ["PUT", `/v1/integrations/${integration.id}/tools`, { tools: ["docs/*"] }],
    ] as const) {
      const response = await h.call(secret, method, path, body);
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await errorOf(response)).toMatchObject({
        code: "forbidden",
        message: expect.stringContaining('"admin"'),
      });
    }

    const mine = ListAvailableToolsResponseSchema.parse(
      await (await h.call(secret, "GET", "/v1/tools")).json(),
    );
    expect(mine.tools).toEqual([
      {
        pattern: "docs/search",
        exposedName: "docs__search",
        title: null,
        description: "the search tool",
        inputSchema: { type: "object", properties: {} },
        effect: "write",
      },
    ]);
    const all = ListAvailableToolsResponseSchema.parse(
      await (await h.call(t.secret, "GET", "/v1/tools")).json(),
    );
    // no echo (development only) and no judge (no typesafe key) here
    expect(all.tools.map((tool) => tool.pattern)).toEqual(["docs/search", "docs/write"]);
    // a console session acts as the tenant: every enabled tool
    const session = await h.signIn(t.id);
    const console = ListAvailableToolsResponseSchema.parse(
      await (await h.call(session, "GET", "/v1/tools")).json(),
    );
    expect(console.tools.map((tool) => tool.pattern)).toEqual(["docs/search", "docs/write"]);
    // what a key may name is for keys that run conversations
    const events = await grantedKey(h, t, [], ["events"]);
    const refused = await h.call(events.secret, "GET", "/v1/tools");
    expect(refused.status).toBe(403);
    expect((await errorOf(refused)).message).toContain('"conversations"');
  });

  it("lets an integration holding admin name every enabled tool without grants", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await addServer(h, t, "docs");
    await listed(t, "docs", ["search", "write"], ["search", "write"]);
    const { secret } = await grantedKey(h, t, [], ["conversations", "admin"]);
    const mine = ListAvailableToolsResponseSchema.parse(
      await (await h.call(secret, "GET", "/v1/tools")).json(),
    );
    expect(mine.tools.map((tool) => tool.pattern)).toEqual(["docs/search", "docs/write"]);
    const conversation = await newConversation(h, secret, { tools: ["docs/*"] });
    expect(conversation.tools).toEqual(["docs/*"]);
    expect(
      (
        await h.call(secret, "POST", `/v1/conversations/${conversation.id}/messages`, {
          content: "hi",
        })
      ).status,
    ).toBe(202);
  });

  it("lets a conversation name only tools its creator and every poster hold", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await addServer(h, t, "docs");
    await listed(t, "docs", ["search", "write"], ["search", "write"]);
    const { secret } = await grantedKey(h, t, ["docs/search"]);

    const refused = await h.call(secret, "POST", "/v1/conversations", {
      tools: ["docs/search", "docs/write"],
    });
    expect(refused.status).toBe(403);
    expect(await errorOf(refused)).toMatchObject({
      code: "tool_not_granted",
      message: expect.stringMatching(/docs\/write.*admin grants/),
    });
    const wholeServer = await h.call(secret, "POST", "/v1/conversations", { tools: ["docs/*"] });
    expect(wholeServer.status).toBe(403);
    const granted = await newConversation(h, secret, { tools: ["docs/search"] });
    expect(granted.tools).toEqual(["docs/search"]);
    expect(
      (await h.call(secret, "POST", `/v1/conversations/${granted.id}/messages`, { content: "hi" }))
        .status,
    ).toBe(202);

    // another's conversation it sees (it holds `tenant`) naming a tool it was not given: it cannot post to it
    const admins = await newConversation(h, t.secret, { tools: ["docs/write"] });
    const pushed = await h.call(secret, "POST", `/v1/conversations/${admins.id}/messages`, {
      content: "do it",
    });
    expect(pushed.status).toBe(403);
    expect((await errorOf(pushed)).code).toBe("tool_not_granted");
    const read = (await (
      await h.call(t.secret, "GET", `/v1/conversations/${admins.id}`)
    ).json()) as GetConversationResponse;
    expect(read.messages).toEqual([]);
    expect(read.conversation.tools).toEqual(["docs/write"]);
    expect(
      (await t.ctx.db.query("select 1 from absurd.t_turns where task_name = 'run-turn'")).rowCount,
    ).toBe(1);

    const unknown = await h.call(t.secret, "POST", "/v1/conversations", {
      tools: ["docs/nope", "ghost/*"],
    });
    expect(unknown.status).toBe(400);
    expect((await errorOf(unknown)).problems?.map((p) => p.pattern)).toEqual([
      "docs/nope",
      "ghost/*",
    ]);
  });

  it("refuses built-ins unavailable here, and more than MAX_CONVERSATION_TOOLS tools", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const echo = await h.call(t.secret, "POST", "/v1/conversations", { tools: ["kerby/echo"] });
    expect(echo.status).toBe(400);
    expect(await errorOf(echo)).toMatchObject({
      code: "unknown_tool",
      problems: [{ pattern: "kerby/echo", reason: "a development tool, not offered here" }],
    });
    const judge = await h.call(t.secret, "POST", "/v1/conversations", { tools: ["kerby/judge"] });
    expect(judge.status).toBe(400);
    expect((await errorOf(judge)).problems).toEqual([
      {
        pattern: "kerby/judge",
        reason: 'no model key for provider "typesafe": PUT /v1/model-keys/typesafe first',
      },
    ]);
    expect(
      (await h.call(t.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: "ts-test-1234567890" }))
        .status,
    ).toBe(204);
    expect((await newConversation(h, t.secret, { tools: ["kerby/judge"] })).tools).toEqual([
      "kerby/judge",
    ]);
    // `kerby/*` stands for what is available
    expect((await newConversation(h, t.secret, { tools: ["kerby/*"] })).tools).toEqual(["kerby/*"]);

    await addServer(h, t, "big");
    const names = Array.from({ length: MAX_CONVERSATION_TOOLS }, (_, i) => `t${i}`);
    await listed(t, "big", names, names);
    // 64 of big's plus judge: one too many
    const over = await h.call(t.secret, "POST", "/v1/conversations", {
      tools: ["big/*", "kerby/judge"],
    });
    expect(over.status).toBe(400);
    expect((await errorOf(over)).code).toBe("too_many_tools");
    expect((await newConversation(h, t.secret, { tools: ["big/*"] })).tools).toEqual(["big/*"]);
  });

  it("offers kerby/echo where it is enabled", async () => {
    const h = await harness({ enableEchoTool: true });
    const t = await h.tenant("acme");
    expect((await newConversation(h, t.secret, { tools: ["kerby/echo"] })).tools).toEqual([
      "kerby/echo",
    ]);
    const available = ListAvailableToolsResponseSchema.parse(
      await (await h.call(t.secret, "GET", "/v1/tools")).json(),
    );
    expect(available.tools.map((tool) => tool.pattern)).toEqual(["kerby/echo"]);
  });
});

describe("OAuth connections to tool servers (ADR 0022)", () => {
  const CALLBACK = "https://console.kerby.test/dashboard/tools/oauth/callback";

  async function oauthFixture(options: Parameters<typeof startOAuthFixture>[0] = {}) {
    const fixture = await startOAuthFixture({ tools: [{ name: "search" }], ...options });
    cleanups.push(() => fixture.close());
    return fixture;
  }

  async function oauthServer(h: Harness, t: Tenant, url: string, slug = "crm") {
    const response = await h.call(t.secret, "POST", "/v1/tool-servers", {
      slug,
      url,
      auth: { kind: "oauth" },
    });
    expect(response.status).toBe(201);
    return ToolServerSchema.parse(await response.json());
  }

  async function start(h: Harness, secret: string, slug = "crm"): Promise<URL> {
    const response = await h.call(secret, "POST", `/v1/tool-servers/${slug}/oauth/start`);
    expect(response.status).toBe(200);
    return new URL(
      StartToolServerOAuthResponseSchema.parse(await response.json()).authorizationUrl,
    );
  }

  /** The person's browser at the authorization server, which approves at once: what it brings back to the callback. */
  async function approve(url: URL) {
    const response = await fetch(url, { redirect: "manual" });
    expect(response.status).toBe(302);
    const back = new URL(response.headers.get("location") ?? "");
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    const query = back.searchParams;
    const value = (name: string) => query.get(name) ?? undefined;
    return {
      state: value("state"),
      iss: value("iss"),
      code: value("code"),
      error: value("error"),
      errorDescription: value("error_description"),
    };
  }

  const finish = (h: Harness, secret: string, body: object) =>
    h.call(secret, "POST", "/v1/tool-servers/oauth/callback", body);

  const ErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
  const errorOf = async (response: Response) => ErrorBody.parse(await response.json()).error;

  const syncCount = async (t: Tenant) =>
    (await t.ctx.db.query("select 1 from absurd.t_turns where task_name = 'sync-tool-server'"))
      .rowCount;

  it("connects with dynamic registration, PKCE, state and resource; seals the tokens and lists the tools again", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const fixture = await oauthFixture();
    const created = await oauthServer(h, t, fixture.mcp.url);
    expect(created).toMatchObject({
      auth: { kind: "oauth" },
      hasCredential: false,
      status: "syncing",
    });
    expect(await syncCount(t)).toBe(1);

    const url = await start(h, t.secret);
    expect(fixture.registrations).toEqual([
      expect.objectContaining({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" }),
    ]);
    const query = url.searchParams;
    expect(query.get("client_id")).toMatch(/^client-/);
    expect(query.get("response_type")).toBe("code");
    expect(query.get("redirect_uri")).toBe(CALLBACK);
    expect(query.get("code_challenge_method")).toBe("S256");
    expect(query.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(query.get("state")?.length).toBeGreaterThanOrEqual(43);
    expect(query.get("resource")).toBe(fixture.mcp.url);
    expect(query.has("scope")).toBe(false);
    // The flow is kept by the state's hash, never the state itself.
    const flows = await t.ctx.db.query<{ state_hash: string }>(
      "select state_hash from tool_oauth_flows",
    );
    expect(flows.rows).toHaveLength(1);
    expect(flows.rows[0]?.state_hash).not.toBe(query.get("state"));

    const answer = await approve(url);
    const finished = await finish(h, t.secret, answer);
    expect(finished.status).toBe(200);
    const raw = await finished.text();
    const server = ToolServerSchema.parse(JSON.parse(raw));
    expect(server).toMatchObject({ slug: "crm", hasCredential: true, status: "syncing" });
    expect(await syncCount(t)).toBe(2);
    expect((await t.ctx.db.query("select 1 from tool_oauth_flows")).rowCount).toBe(0);

    const exchange = fixture.tokenRequests[0];
    expect(exchange?.get("grant_type")).toBe("authorization_code");
    expect(exchange?.get("resource")).toBe(fixture.mcp.url);
    expect(exchange?.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Sealed: only the private key opens it, and nothing returns it.
    const record = await findToolServer(t.ctx.db, "crm");
    const opened = await readToolCredential(
      h.control.db,
      createOpener([h.keys.privateKey]),
      t.id,
      record?.id ?? "",
    );
    const credential = parseOAuthCredential(opened ?? "");
    expect(credential).toMatchObject({
      kind: "oauth",
      issuer: fixture.issuer,
      tokenEndpoint: `${fixture.issuer}/token`,
      clientId: query.get("client_id"),
      clientAuth: "none",
      resource: fixture.mcp.url,
    });
    const tokens = [credential?.accessToken ?? "?", credential?.refreshToken ?? "?"];
    const responses = [
      raw,
      await (await h.call(t.secret, "GET", "/v1/tool-servers/crm")).text(),
      await (await h.call(t.secret, "GET", "/v1/tool-servers")).text(),
    ];
    const audit = await h.control.db.query<{ action: string; detail: object }>(
      "select action, detail from audit_log where action like 'tool_server%' order by id",
    );
    for (const token of tokens) {
      for (const text of [...responses, JSON.stringify(audit.rows)])
        expect(text).not.toContain(token);
    }
    expect(audit.rows.at(-1)).toEqual({
      action: "tool_server.oauth",
      detail: { serverId: record?.id, slug: "crm" },
    });

    // An answer finishes its connection once.
    const again = await finish(h, t.secret, answer);
    expect(again.status).toBe(400);
    expect((await errorOf(again)).code).toBe("oauth_state_unknown");
  });

  it("uses Kerby's Client ID Metadata Document where the authorization server takes one", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const fixture = await oauthFixture({ clientIdMetadataDocuments: true });
    await oauthServer(h, t, fixture.mcp.url);
    const url = await start(h, t.secret);
    expect(url.searchParams.get("client_id")).toBe(
      "https://console.kerby.test/oauth/client-metadata.json",
    );
    expect(fixture.registrations).toEqual([]);
    expect((await finish(h, t.secret, await approve(url))).status).toBe(200);

    // A console on plain http cannot publish one: registration, and without it a refusal that says why.
    const local = await harness({ consolePublicUrl: "http://127.0.0.1:3000" });
    const u = await local.tenant("local");
    const cimdOnly = await oauthFixture({ clientIdMetadataDocuments: true, registration: false });
    await oauthServer(local, u, cimdOnly.mcp.url);
    const refused = await local.call(u.secret, "POST", "/v1/tool-servers/crm/oauth/start");
    expect(refused.status).toBe(400);
    expect(await errorOf(refused)).toMatchObject({
      code: "oauth_failed",
      message: expect.stringMatching(/must be served over https/),
    });
  });

  it("refuses a wrong or missing iss, an expired flow and another tenant's state; shows the server's error only after the iss check", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const other = await h.tenant("globex");
    const fixture = await oauthFixture();
    await oauthServer(h, t, fixture.mcp.url);
    await oauthServer(h, other, fixture.mcp.url);
    const crm = await findToolServer(t.ctx.db, "crm");
    const refusal = async (secret: string, body: object, code: string) => {
      const response = await finish(h, secret, body);
      expect(response.status).toBe(400);
      const error = await errorOf(response);
      expect(error.code).toBe(code);
      return error.message;
    };

    // Another tenant cannot finish this tenant's connection; its owner still can.
    const mine = await approve(await start(h, t.secret));
    await refusal(other.secret, mine, "oauth_state_unknown");
    expect(await hasToolCredential(h.control.db, other.id, crm?.id ?? "")).toBe(false);
    expect((await finish(h, t.secret, mine)).status).toBe(200);
    const exchanges = fixture.tokenRequests.length;

    // A mix-up: an iss other than the issuer's, or none from an issuer that always sends one. No code is exchanged.
    const wrong = await approve(await start(h, other.secret));
    await refusal(other.secret, { ...wrong, iss: "https://evil.example" }, "oauth_issuer_mismatch");
    const missing = await approve(await start(h, other.secret));
    await refusal(other.secret, { ...missing, iss: undefined }, "oauth_issuer_mismatch");
    expect(fixture.tokenRequests).toHaveLength(exchanges);
    expect(await hasToolCredential(h.control.db, other.id, crm?.id ?? "")).toBe(false);

    // The authorization server's error is shown when its iss checks out, and only then.
    fixture.setDenying(true);
    const denied = await approve(await start(h, other.secret));
    expect(await refusal(other.secret, denied, "oauth_denied")).toMatch(/access_denied/);
    fixture.setIss("https://evil.example");
    const forged = await approve(await start(h, other.secret));
    expect(await refusal(other.secret, forged, "oauth_issuer_mismatch")).not.toMatch(
      /access_denied/,
    );
    fixture.setIss(null);
    fixture.setDenying(false);

    // Ten minutes to approve.
    const late = await approve(await start(h, other.secret));
    await other.ctx.db.query(
      "update tool_oauth_flows set expires_at = now() - interval '1 second'",
    );
    await refusal(other.secret, late, "oauth_state_expired");
    expect(fixture.tokenRequests).toHaveLength(exchanges);
  });

  it("refuses what cannot be connected, and drops a connection when the server moves", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    const fixture = await oauthFixture();
    // https, but for a development host
    const plain = await h.call(t.secret, "POST", "/v1/tool-servers", {
      slug: "plain",
      url: "http://mcp.example.com/mcp",
      auth: { kind: "oauth" },
    });
    expect(plain.status).toBe(400);
    expect((await errorOf(plain)).message).toMatch(/must use https/);
    const header = await h.call(t.secret, "POST", "/v1/tool-servers", {
      slug: "keyed",
      url: "https://keyed.example.com/mcp",
      auth: { kind: "header", header: "Authorization" },
      credential: "Bearer k",
    });
    expect(header.status).toBe(201);
    const notOAuth = await h.call(t.secret, "POST", "/v1/tool-servers/keyed/oauth/start");
    expect(notOAuth.status).toBe(400);
    expect((await errorOf(notOAuth)).message).toMatch(/does not use OAuth/);

    await oauthServer(h, t, fixture.mcp.url);
    const put = await h.call(t.secret, "PUT", "/v1/tool-servers/crm/credential", {
      value: "Bearer x",
    });
    expect(put.status).toBe(400);
    expect((await errorOf(put)).message).toMatch(/oauth\/start/);

    // Only a key holding admin connects.
    const integration = await createIntegration(h.control.db, t.id, {
      name: "bots",
      scopes: ["conversations", "tenant"],
    });
    const restricted = (await createApiKey(h.control.db, t.id, integration.id)).secret;
    expect((await h.call(restricted, "POST", "/v1/tool-servers/crm/oauth/start")).status).toBe(403);
    expect((await finish(h, restricted, { state: "x", code: "y" })).status).toBe(403);

    // A connection survives a new scope; a new URL drops it (its tokens are bound to the old address), and a
    // connection begun before the move cannot finish after it.
    expect((await finish(h, t.secret, await approve(await start(h, t.secret)))).status).toBe(200);
    const rescoped = await h.call(t.secret, "PATCH", "/v1/tool-servers/crm", {
      auth: { kind: "oauth", scope: "crm:read" },
    });
    expect(ToolServerSchema.parse(await rescoped.json())).toMatchObject({
      auth: { kind: "oauth", scope: "crm:read" },
      hasCredential: true,
    });
    const pending = await approve(await start(h, t.secret));
    expect(fixture.authorizations.at(-1)?.get("scope")).toBe("crm:read");
    const moved = await h.call(t.secret, "PATCH", "/v1/tool-servers/crm", {
      url: `${fixture.mcp.url}/v2`,
    });
    expect(ToolServerSchema.parse(await moved.json()).hasCredential).toBe(false);
    const late = await finish(h, t.secret, pending);
    expect((await errorOf(late)).code).toBe("oauth_state_unknown");

    // No console address, no OAuth.
    const bare = await harness({ consolePublicUrl: null });
    const u = await bare.tenant("bare");
    await oauthServer(bare, u, fixture.mcp.url);
    const unset = await bare.call(u.secret, "POST", "/v1/tool-servers/crm/oauth/start");
    expect(unset.status).toBe(400);
    expect(await errorOf(unset)).toMatchObject({
      code: "oauth_not_configured",
      message: expect.stringMatching(/CONSOLE_PUBLIC_URL/),
    });
  });
});

describe("evals over http", () => {
  const chat = (text: string, extra: object = {}) => ({
    kind: "chat",
    text,
    guardrails: [],
    tools: [],
    variables: [],
    ...extra,
  });

  /** A chat prompt `support` with `texts` published as versions 1, 2, ... */
  async function publishedSupport(h: Harness, t: Tenant, texts: string[], extra: object = {}) {
    await h.call(t.secret, "POST", "/v1/prompts", { name: "support", kind: "chat" });
    for (const [i, text] of texts.entries()) {
      await h.call(t.secret, "PUT", "/v1/prompts/support/draft", {
        revision: i,
        draft: chat(text, extra),
      });
      await h.call(t.secret, "POST", "/v1/prompts/support/versions", { revision: i + 1 });
    }
  }

  const nfl = {
    name: "nfl",
    input: { messages: [{ role: "user", text: "Which NFL team plays in Minnesota?" }] },
    checks: [{ kind: "text", op: "contains", value: "Vikings" }],
  };

  it("creates, reads, edits and deletes suites and cases behind admin, audited by id", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await publishedSupport(h, t, ["You help."]);
    const made = await h.call(t.secret, "POST", "/v1/evals/suites", {
      prompt: "support",
      name: "smoke",
    });
    expect(made.status).toBe(201);
    const suite = EvalSuiteSchema.parse(await made.json());
    expect(
      (await h.call(t.secret, "POST", "/v1/evals/suites", { prompt: "support", name: "smoke" }))
        .status,
    ).toBe(409);
    expect(
      (await h.call(t.secret, "POST", "/v1/evals/suites", { prompt: "nothing", name: "smoke" }))
        .status,
    ).toBe(404);

    const created = await h.call(t.secret, "POST", `/v1/evals/suites/${suite.id}/cases`, nfl);
    expect(created.status).toBe(201);
    const evalCase = (await created.json()) as { id: string; checks: unknown[] };
    expect(evalCase.checks).toEqual([
      { kind: "text", op: "contains", value: "Vikings", caseSensitive: false },
    ]);
    const bad = await h.call(t.secret, "POST", `/v1/evals/suites/${suite.id}/cases`, {
      ...nfl,
      name: "bad",
      checks: [{ kind: "text", op: "regex", value: "x".repeat(1001) }],
    });
    expect(bad.status).toBe(400);
    const patched = await h.call(t.secret, "PATCH", `/v1/evals/cases/${evalCase.id}`, {
      name: "minnesota",
    });
    expect(await patched.json()).toMatchObject({ name: "minnesota" });
    const read = await h.call(t.secret, "GET", `/v1/evals/suites/${suite.id}`);
    expect(await read.json()).toMatchObject({ caseCount: 1, cases: [{ name: "minnesota" }] });
    expect(
      await (await h.call(t.secret, "GET", "/v1/evals/suites?prompt=support")).json(),
    ).toMatchObject({ suites: [{ id: suite.id }] });
    expect(
      (await h.call(t.secret, "PATCH", `/v1/evals/suites/${suite.id}`, { name: "regressions" }))
        .status,
    ).toBe(200);
    expect((await h.call(t.secret, "DELETE", `/v1/evals/cases/${evalCase.id}`)).status).toBe(204);
    expect((await h.call(t.secret, "DELETE", `/v1/evals/cases/${evalCase.id}`)).status).toBe(404);
    expect((await h.call(t.secret, "DELETE", `/v1/evals/suites/${suite.id}`)).status).toBe(204);
    expect((await h.call(t.secret, "GET", `/v1/evals/suites/${suite.id}`)).status).toBe(404);
    expect((await h.call(t.secret, "GET", "/v1/evals/suites/not-a-uuid")).status).toBe(404);

    const audit = await h.control.db.query<{ action: string; detail: object }>(
      "select action, detail from audit_log where tenant_id = $1 and action like 'eval.%' order by id",
      [t.id],
    );
    expect(audit.rows.map((row) => row.action)).toEqual([
      "eval.suite.create",
      "eval.case.create",
      "eval.case.update",
      "eval.suite.rename",
      "eval.case.delete",
      "eval.suite.delete",
    ]);
    // Ids only: never a case's or a suite's words.
    expect(JSON.stringify(audit.rows)).not.toContain("Minnesota");
    expect(JSON.stringify(audit.rows)).not.toContain("smoke");

    const reader = await h.integration(t.id, ["conversations"]);
    expect((await h.call(reader.secret, "GET", "/v1/evals/suites")).status).toBe(403);
  });

  it("exports a suite as YAML and imports it back, replacing cases by name", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await publishedSupport(h, t, ["You help."]);
    const suite = EvalSuiteSchema.parse(
      await (
        await h.call(t.secret, "POST", "/v1/evals/suites", { prompt: "support", name: "smoke" })
      ).json(),
    );
    await h.call(t.secret, "POST", `/v1/evals/suites/${suite.id}/cases`, nfl);
    const exported = await h.call(t.secret, "GET", `/v1/evals/suites/${suite.id}/export`);
    expect(exported.headers.get("content-type")).toContain("application/yaml");
    const yaml = await exported.text();
    expect(yaml).toContain("version: 1\nprompt: support\nsuite: smoke\n");

    const upload = (body: string) =>
      fetch(`${h.base}/v1/evals/suites/import`, {
        method: "POST",
        headers: { authorization: `Bearer ${t.secret}`, "content-type": "application/yaml" },
        body,
      });
    const edited = `${yaml.replace("Minnesota?", "Minnesota today?")}  - name: weather\n    input:\n      messages:\n        - role: user\n          text: What is the weather in Oslo?\n`;
    const imported = await upload(edited);
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({
      suite: { id: suite.id, caseCount: 2 },
      added: ["weather"],
      changed: ["nfl"],
      removed: [],
    });
    const invalid = await upload(yaml.replace("op: contains", "op: includes"));
    expect(invalid.status).toBe(400);
    expect(await codeOf(invalid)).toMatchObject({
      code: "invalid_file",
      message: expect.stringContaining('case "nfl" checks[0]'),
    });
    const audit = await h.control.db.query<{ detail: object }>(
      "select detail from audit_log where tenant_id = $1 and action = 'eval.suite.import'",
      [t.id],
    );
    expect(audit.rows).toEqual([
      { detail: { suiteId: suite.id, added: 1, changed: 1, removed: 0 } },
    ]);
  });

  it("starts a run against a version, a label or the draft, and refuses one whose grader has no key", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await publishedSupport(h, t, ["One.", "Two."]);
    await h.call(t.secret, "PUT", "/v1/prompts/support/labels/production", { version: 1 });
    const suite = EvalSuiteSchema.parse(
      await (
        await h.call(t.secret, "POST", "/v1/evals/suites", { prompt: "support", name: "smoke" })
      ).json(),
    );
    await h.call(t.secret, "POST", `/v1/evals/suites/${suite.id}/cases`, nfl);
    const start = (target: object) =>
      h.call(t.secret, "POST", `/v1/evals/suites/${suite.id}/runs`, { target });

    const byLabel = await start({ label: "production" });
    expect(byLabel.status).toBe(202);
    const { id } = (await byLabel.json()) as { id: string };
    const run = EvalRunWithResultsSchema.parse(
      await (await h.call(t.secret, "GET", `/v1/evals/runs/${id}`)).json(),
    );
    expect(run).toMatchObject({
      target: { name: "support", version: 1 },
      status: "pending",
      total: 1,
      results: [],
    });
    const { rows } = await t.ctx.db.query<{ body: { model: string; text: string } }>(
      "select body from eval_runs where id = $1",
      [id],
    );
    // The run keeps what it resolved: the label's version, with the deployment's model filled in.
    expect(rows[0]?.body).toMatchObject({ text: "One.", model: "faux/faux-1" });
    const task = await t.ctx.db.query("select 1 from absurd.t_evals where task_name = 'run-eval'");
    expect(task.rowCount).toBe(1);

    expect(await (await start({ draft: true })).json()).toMatchObject({ id: expect.any(String) });
    expect((await start({ version: 2 })).status).toBe(202);
    expect((await start({ version: 9 })).status).toBe(404);
    expect((await start({ label: "staging" })).status).toBe(404);
    const runs = await h.call(t.secret, "GET", `/v1/evals/suites/${suite.id}/runs`);
    expect(((await runs.json()) as { runs: unknown[] }).runs).toHaveLength(3);

    // A semantic check needs its grader's key: refused for the whole run, before anything starts.
    await h.call(t.secret, "POST", `/v1/evals/suites/${suite.id}/cases`, {
      ...nfl,
      name: "judged",
      checks: [{ kind: "semantic", expected: "The Minnesota Vikings" }],
    });
    const refused = await start({ version: 1 });
    expect(refused.status).toBe(400);
    expect(await codeOf(refused)).toMatchObject({
      code: "invalid_model",
      message: expect.stringContaining('no model key for provider "typesafe"'),
    });
    await h.call(t.secret, "PUT", "/v1/model-keys/typesafe", { apiKey: "ts-key-0123456789" });
    expect((await start({ version: 1 })).status).toBe(202);
    const audit = await h.control.db.query(
      "select 1 from audit_log where tenant_id = $1 and action = 'eval.run.start'",
      [t.id],
    );
    expect(audit.rowCount).toBe(4);
  });

  it("keeps the grader setting, refusing a model without a key", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    expect(await (await h.call(t.secret, "GET", "/v1/evals/settings")).json()).toEqual({
      graderModel: "typesafe/jev-latest",
      updatedAt: null,
    });
    const refused = await h.call(t.secret, "PUT", "/v1/evals/settings", {
      graderModel: "opencode/judge-1",
    });
    expect(refused.status).toBe(400);
    expect((await codeOf(refused)).code).toBe("invalid_model");
    await h.call(t.secret, "PUT", "/v1/model-keys/opencode", { apiKey: "oc-key-0123456789" });
    const put = await h.call(t.secret, "PUT", "/v1/evals/settings", {
      graderModel: "opencode/judge-1",
    });
    expect(await put.json()).toMatchObject({ graderModel: "opencode/judge-1" });
    const audit = await h.control.db.query<{ detail: object }>(
      "select detail from audit_log where tenant_id = $1 and action = 'eval.settings.put'",
      [t.id],
    );
    expect(audit.rows).toEqual([{ detail: { graderModel: "opencode/judge-1" } }]);
  });

  it("measures a live lesson on the whole suite of the failed case it was learned from, and refuses otherwise", async () => {
    const h = await harness();
    const t = await h.tenant("acme");
    await publishedSupport(h, t, ["You help."]);
    const suite = EvalSuiteSchema.parse(
      await (
        await h.call(t.secret, "POST", "/v1/evals/suites", { prompt: "support", name: "smoke" })
      ).json(),
    );
    const evalCase = (await (
      await h.call(t.secret, "POST", `/v1/evals/suites/${suite.id}/cases`, nfl)
    ).json()) as { id: string };
    const started = (await (
      await h.call(t.secret, "POST", `/v1/evals/suites/${suite.id}/runs`, {
        target: { version: 1 },
      })
    ).json()) as { id: string };
    // The case failed in a conversation of its own, and a lesson was learned from that turn.
    const conversation = await insertConversation(t.ctx.db, {
      integrationId: null,
      kind: "eval",
      model: "faux/faux-1",
      system: "You help.",
    });
    await recordResult(t.ctx.db, {
      runId: started.id,
      caseId: evalCase.id,
      caseName: "nfl",
      conversationId: conversation.id,
      seq: 1,
      outcome: "failed",
      checks: [],
      error: null,
    });
    const lesson = (text: string, status: "live" | "proposed", conversationId = conversation.id) =>
      upsertLesson(t.ctx.db, {
        kind: "fact",
        component: "system",
        cue: `a question about which team plays in a city ${text}`,
        lesson: "name the team the city is home to",
        scope: "global",
        status,
        evidence: { conversationId, seq: 1, kind: "contrast" },
        actor: "system",
      });
    const measure = (id: string) =>
      h.call(t.secret, "POST", `/v1/experience/lessons/${id}/measure`);

    const { lesson: live } = await lesson("one", "live");
    const measured = await measure(live.id);
    expect(measured.status).toBe(202);
    const run = (await measured.json()) as {
      id: string;
      lessonId: string;
      baseline: unknown;
      total: number;
    };
    expect(run).toMatchObject({ lessonId: live.id, baseline: null, total: 1 });
    const task = await t.ctx.db.query("select 1 from absurd.t_evals where task_name = 'run-eval'");
    expect(task.rowCount).toBe(2);

    const { lesson: proposed } = await lesson("two", "proposed");
    expect(await codeOf(await measure(proposed.id))).toMatchObject({ code: "lesson_state" });
    const chat = await newConversation(h, t.secret);
    const { lesson: fromChat } = await lesson("three", "live", chat.id);
    expect(await codeOf(await measure(fromChat.id))).toMatchObject({
      code: "lesson_state",
      message: expect.stringContaining("not learned from a failed eval case"),
    });
    expect((await measure(crypto.randomUUID())).status).toBe(404);
  });
});
