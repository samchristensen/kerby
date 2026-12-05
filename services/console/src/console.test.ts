import { randomUUID } from "node:crypto";
import { PutSearchSettingsRequestSchema } from "@kerby/contracts";
import {
  authenticateApiKey,
  ensureConfiguredApiKey,
  ensureDefaultIntegration,
  hashPassword,
  hasModelKey,
  insertConsoleUser,
  insertSubscription,
  insertTenant,
  listSubscriptions,
  MAX_API_KEYS_PER_TENANT,
  newApiKey,
  readModelKey,
  setTenantStatus,
} from "@kerby/control-plane";
import {
  asServiceRole,
  createTestControlDb,
  type TestControlDb,
} from "@kerby/control-plane/testing";
import { catalogInForce, createModelAccess, parseProviderOverrides } from "@kerby/providers";
import { createOpener, createSealer, generateSecretsKeyPair } from "@kerby/secrets";
import { afterEach, describe, expect, it } from "vitest";
import { createConsoleService } from "./service/index.ts";
import type { ApiClient, ConsoleDeps, ConsoleService } from "./types/index.ts";

const cleanups: (() => PromiseLike<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A cheap scrypt for tests; production uses `PASSWORD_COST`. */
const COST = 10;
const PASSWORD = "correct horse battery";

/**
 * The console as it runs: the service over the control database as the `kerby_console` role. `install` writes, as the
 * admin, what control writes at startup: the tenant, its default integration and configured key, and its person.
 */
async function harness(
  settings: Partial<ConsoleDeps["settings"]> = {},
  api: ApiClient = () => Promise.reject(new Error("the test made no api available")),
  /** The install's `PROVIDERS` setting. */
  providers?: string,
) {
  const control: TestControlDb = await createTestControlDb();
  cleanups.push(() => control[Symbol.asyncDispose]());
  const asConsole = await asServiceRole(control.url, "kerby_console", 2);
  cleanups.push(() => asConsole.close());

  const pair = generateSecretsKeyPair();
  const service: ConsoleService = createConsoleService({
    control: asConsole,
    sealer: createSealer(pair.publicKey),
    api,
    models: createModelAccess({
      catalog: catalogInForce({ overrides: parseProviderOverrides(providers) }),
      hasKey: (tenantId, provider) => hasModelKey(asConsole, tenantId, provider),
    }),
    settings: {
      apiPublicUrl: "https://api.example.com",
      sessionTtlMs: 60_000,
      passwordCost: COST,
      failedLoginsPerMinute: 100,
      failedLoginsPerAccountPerHour: 100,
      ...settings,
    },
  });
  const install = async (name: string, email = `${name}@example.com`) => {
    const tenant = await insertTenant(control.db, { name, dbHost: "h", dbPort: 1 });
    await setTenantStatus(control.db, tenant.id, "active");
    const integration = await ensureDefaultIntegration(control.db, tenant.id);
    await ensureConfiguredApiKey(control.db, tenant.id, integration.id, newApiKey().key);
    const passwordHash = await hashPassword(PASSWORD, COST);
    await insertConsoleUser(control.db, { tenantId: tenant.id, email, passwordHash });
    return tenant;
  };
  /** An installed tenant whose person has signed in. */
  const signedIn = async (name: string, email = `${name}@example.com`) => {
    await install(name, email);
    const result = await service.logIn({ email, password: PASSWORD }, "203.0.113.1");
    if (!result.ok) throw new Error(`sign-in refused: ${JSON.stringify(result)}`);
    const session = (await service.session(result.token)) ?? expect.fail("no session");
    return { ...result, session };
  };
  return {
    control,
    asConsole,
    service,
    install,
    signedIn,
    opener: createOpener([pair.privateKey]),
  };
}

describe("accounts", () => {
  it("signs in to a session, signs out, and signs in again with the password", async () => {
    const h = await harness();
    await h.install("acme", "ada@example.com");
    const wrong = await h.service.logIn({ email: "ada@example.com", password: "nope" }, "a");
    expect(wrong).toEqual({ ok: false, error: "Wrong email or password." });
    const unknown = await h.service.logIn({ email: "bob@example.com", password: PASSWORD }, "a");
    expect(unknown).toEqual(wrong);

    const signedIn = await h.service.logIn({ email: " ADA@Example.com ", password: PASSWORD }, "a");
    if (!signedIn.ok) return expect.fail(JSON.stringify(signedIn));
    expect(await h.service.session(signedIn.token)).toMatchObject({
      email: "ada@example.com",
      tenantName: "acme",
    });
    await h.service.logOut(signedIn.token);
    expect(await h.service.session(signedIn.token)).toBeUndefined();

    const again = await h.service.logIn({ email: "ada@example.com", password: PASSWORD }, "a");
    expect(again.ok).toBe(true);
    if (again.ok) expect((await h.service.session(again.token))?.tenantName).toBe("acme");
    expect(await h.service.session("not-a-token")).toBeUndefined();
  });

  it("limits failed sign-ins per address and per account", async () => {
    const h = await harness({ failedLoginsPerMinute: 3, failedLoginsPerAccountPerHour: 5 });
    await h.install("a", "a@example.com");
    await h.install("b", "b@example.com");

    const logIn = (password: string, client: string) =>
      h.service.logIn({ email: "a@example.com", password }, client);
    for (let i = 0; i < 3; i++) expect((await logIn("wrong", "192.0.2.1")).ok).toBe(false);
    // the address is refused even with the right password, before any password is checked
    expect(await logIn(PASSWORD, "192.0.2.1")).toMatchObject({
      error: expect.stringMatching(/^Too many failed sign-ins/),
    });
    expect((await logIn(PASSWORD, "192.0.2.2")).ok).toBe(true);
    // five failures against one account from anywhere lock that account for everyone
    for (const client of ["192.0.2.3", "192.0.2.4"]) await logIn("wrong", client);
    expect(await logIn(PASSWORD, "192.0.2.5")).toMatchObject({
      error: expect.stringMatching(/^Too many failed sign-ins/),
    });
    expect(
      (await h.service.logIn({ email: "b@example.com", password: PASSWORD }, "192.0.2.5")).ok,
    ).toBe(true);
  });

  it("checks at most the account's limit of a concurrent burst of wrong passwords", async () => {
    const h = await harness({ failedLoginsPerMinute: 4, failedLoginsPerAccountPerHour: 3 });
    await h.install("acme", "ada@example.com");
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        h.service.logIn({ email: "ada@example.com", password: "wrong" }, `192.0.2.${i % 2}`),
      ),
    );
    const errors = results.map((result) => (result.ok ? "signed in" : result.error));
    expect(errors.filter((error) => error === "Wrong email or password.")).toHaveLength(3);
    expect(errors.filter((error) => error?.startsWith("Too many failed sign-ins"))).toHaveLength(7);
  });

  it("charges nothing for a right password", async () => {
    const h = await harness({ failedLoginsPerMinute: 2, failedLoginsPerAccountPerHour: 2 });
    await h.install("acme", "ada@example.com");
    const logIn = (password: string) =>
      h.service.logIn({ email: "ada@example.com", password }, "192.0.2.1");
    // Up to the limit at once, then more one after another.
    const rights = [...(await Promise.all([logIn(PASSWORD), logIn(PASSWORD)]))];
    for (let i = 0; i < 3; i++) rights.push(await logIn(PASSWORD));
    expect(rights.map((result) => result.ok)).toEqual([true, true, true, true, true]);
    // The whole budget is still there for mistakes.
    for (let i = 0; i < 2; i++)
      expect(await logIn("wrong")).toEqual({ ok: false, error: "Wrong email or password." });
    expect(await logIn(PASSWORD)).toMatchObject({
      error: expect.stringMatching(/^Too many failed sign-ins/),
    });
  });

  it("ends a suspended tenant's sessions at once and refuses its sign-ins", async () => {
    const h = await harness();
    const { token, session } = await h.signedIn("acme");
    await setTenantStatus(h.control.db, session.tenantId, "suspended");
    expect(await h.service.session(token)).toBeUndefined();
    expect(
      await h.service.logIn({ email: "acme@example.com", password: PASSWORD }, "a"),
    ).toMatchObject({ ok: false, error: expect.stringContaining("not active") });
  });
});

describe("workspace", () => {
  it("says why a key past the tenant's cap is refused, and creates one again after a revoke", async () => {
    const h = await harness();
    const { session } = await h.signedIn("acme");
    const integration = await ensureDefaultIntegration(h.control.db, session.tenantId);
    // The configured key is one of them.
    for (let i = 1; i < MAX_API_KEYS_PER_TENANT; i++)
      expect((await h.service.createApiKey(session, integration.id, { label: `k${i}` })).ok).toBe(
        true,
      );
    expect(await h.service.createApiKey(session, integration.id, { label: "one more" })).toEqual({
      ok: false,
      error: `This workspace already has ${MAX_API_KEYS_PER_TENANT} active API keys, the most it may hold. Revoke one you no longer use, then create the new one.`,
    });
    const newest = (await h.service.integration(session, integration.id))?.keys[0];
    expect(await h.service.revokeApiKey(session, newest?.id ?? "")).toBe(true);
    expect((await h.service.createApiKey(session, integration.id, { label: "one more" })).ok).toBe(
      true,
    );
  });
  it("shows a provider behind a keyless gateway as provided, and takes no key for it (ADR 0029)", async () => {
    const h = await harness(
      {},
      undefined,
      '{"opencode": {"auth": "none", "baseUrls": {"openai-chat": "https://gateway.test/v1"}}}',
    );
    const { session } = await h.signedIn("acme");
    const opencode = (await h.service.providers(session)).find((p) => p.id === "opencode");
    // The gateway serves chat only, so the console does not offer OpenCode's decisions.
    expect(opencode).toMatchObject({
      name: "OpenCode Models",
      provided: true,
      configured: false,
      chat: true,
      decisions: false,
    });
    expect(await h.service.setModelKey(session, "opencode", { apiKey: "sk-test-123456" })).toEqual({
      ok: false,
      error: "This install provides this provider itself: there is no key to add.",
    });
  });

  it("seals a model key for a supported provider and removes it", async () => {
    const h = await harness();
    const { session } = await h.signedIn("acme");
    expect(await h.service.setModelKey(session, "nope", { apiKey: "sk-test-123456" })).toEqual({
      ok: false,
      error: "Unknown model provider.",
    });
    expect(await h.service.setModelKey(session, "anthropic", { apiKey: "has space" })).toEqual({
      ok: false,
      fields: { apiKey: "An API key is printable ASCII without spaces" },
    });
    expect(
      await h.service.setModelKey(session, "anthropic", { apiKey: " sk-ant-test-123456\n" }),
    ).toEqual({ ok: true });
    expect(await readModelKey(h.control.db, h.opener, session.tenantId, "anthropic")).toBe(
      "sk-ant-test-123456",
    );
    const providers = await h.service.providers(session);
    // OpenCode is both a chat and a decision provider, and is listed once.
    const listed = (ids: string[]) =>
      providers
        .filter((p) => ids.includes(p.id))
        .map((p) => [p.id, p.name, p.configured, p.provided, p.chat, p.decisions]);
    expect(listed(["anthropic", "openai", "opencode", "typesafe"])).toEqual([
      ["anthropic", "Anthropic", true, false, true, false],
      ["openai", "OpenAI", false, false, true, false],
      ["opencode", "OpenCode Models", false, false, true, true],
      ["typesafe", "TypeSafe", false, false, false, true],
    ]);
    // A judgment provider takes a key the same way.
    expect(await h.service.setModelKey(session, "typesafe", { apiKey: "ts-key-123456" })).toEqual({
      ok: true,
    });
    expect(await readModelKey(h.control.db, h.opener, session.tenantId, "typesafe")).toBe(
      "ts-key-123456",
    );
    expect((await h.service.overview(session)).modelKeys).toBe(2);
    expect(await h.service.removeModelKey(session, "typesafe")).toBe(true);
    expect(await h.service.removeModelKey(session, "anthropic")).toBe(true);
    expect(await h.service.removeModelKey(session, "anthropic")).toBe(false);

    const { rows } = await h.control.db.query<{ action: string; actor: string }>(
      "select action, actor from audit_log where tenant_id = $1 and action <> 'console.login' order by id",
      [session.tenantId],
    );
    expect(rows).toEqual([
      { action: "model_key.set", actor: `user:${session.userId}` },
      { action: "model_key.set", actor: `user:${session.userId}` },
      { action: "model_key.delete", actor: `user:${session.userId}` },
      { action: "model_key.delete", actor: `user:${session.userId}` },
    ]);
  });
});

/** A subscription as the api answers it. */
const subscriptionBody = (integrationId: string, overrides: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  integrationId,
  destination: { kind: "webhook", url: "https://example.com/hook" },
  types: ["turn.*"],
  scope: "own",
  description: "",
  state: "active",
  disabledReason: null,
  failingSince: null,
  createdAt: "2026-11-23T10:00:00.000Z",
  updatedAt: "2026-11-23T10:00:00.000Z",
  ...overrides,
});

describe("integrations", () => {
  it("makes integrations with their scopes, refuses a name a live one has, and keeps each key in the integration it was made in", async () => {
    const h = await harness();
    const a = await h.signedIn("acme");
    const b = await h.signedIn("globex");
    const created = await h.service.createIntegration(a.session, {
      name: "  Support bot ",
      "scope.events": "on",
      "scope.conversations": "on",
    });
    if (!created.ok) return expect.fail(JSON.stringify(created));
    expect(await h.service.integration(a.session, created.id)).toMatchObject({
      name: "Support bot",
      scopes: ["conversations", "events"], // catalog order, whatever the form's
      keys: [],
    });

    // a name a live integration of the tenant has (the provisioned `default` too); another tenant's does not count
    for (const name of ["Support bot", "default"]) {
      expect(await h.service.createIntegration(a.session, { name, "scope.events": "on" })).toEqual({
        ok: false,
        fields: { name: "An integration already has this name. Choose another." },
      });
    }
    expect(
      (await h.service.createIntegration(b.session, { name: "Support bot", "scope.events": "on" }))
        .ok,
    ).toBe(true);
    expect(await h.service.createIntegration(a.session, { name: "-x" })).toEqual({
      ok: false,
      fields: {
        name: "Letters, digits, spaces, dots, dashes, underscores",
        scopes: "Choose at least one scope.",
      },
    });

    const key = await h.service.createApiKey(a.session, created.id, { label: " ci " });
    if (!key.ok) return expect.fail(JSON.stringify(key));
    expect(key.key.label).toBe("ci");
    const authenticated = await authenticateApiKey(h.control.db, key.secret);
    expect(authenticated?.tenant.name).toBe("acme");
    expect(authenticated?.integration).toMatchObject({
      id: created.id,
      scopes: ["conversations", "events"],
    });
    expect((await h.service.integration(a.session, created.id))?.keys.map((k) => k.label)).toEqual([
      "ci",
    ]);
    expect(await h.service.createApiKey(a.session, created.id, { label: "x".repeat(101) })).toEqual(
      { ok: false, fields: { label: "At most 100 characters" } },
    );

    // another tenant's session cannot see the integration, add a key to it, re-scope it, revoke its key or delete it
    expect(await h.service.integration(b.session, created.id)).toBeUndefined();
    expect(await h.service.createApiKey(b.session, created.id, {})).toEqual({
      ok: false,
      error: "This integration no longer exists.",
    });
    expect(
      await h.service.setIntegrationScopes(b.session, created.id, { "scope.admin": "on" }),
    ).toEqual({ ok: false, error: "This integration no longer exists." });
    expect(await h.service.revokeApiKey(b.session, key.key.id)).toBe(false);
    expect(await h.service.deleteIntegration(b.session, created.id)).toBe(false);
    expect(await authenticateApiKey(h.control.db, key.secret)).toBeDefined();

    // a re-scope reaches the key; no scope at all is refused
    expect(
      await h.service.setIntegrationScopes(a.session, created.id, { "scope.admin": "on" }),
    ).toEqual({ ok: true });
    expect((await authenticateApiKey(h.control.db, key.secret))?.integration.scopes).toEqual([
      "admin",
    ]);
    expect(await h.service.setIntegrationScopes(a.session, created.id, {})).toEqual({
      ok: false,
      fields: { scopes: "Choose at least one scope." },
    });

    expect(await h.service.revokeApiKey(a.session, key.key.id)).toBe(true);
    expect(await authenticateApiKey(h.control.db, key.secret)).toBeUndefined();
    expect((await h.service.overview(a.session)).activeApiKeys).toBe(1);
  });

  it("counts live keys and subscriptions per integration, and a delete revokes the keys and deletes the subscriptions", async () => {
    let listed: unknown[] = [];
    const calls: Parameters<ApiClient>[0][] = [];
    const h = await harness({}, async (request) => {
      calls.push(request);
      return new Response(JSON.stringify({ subscriptions: listed }), { status: 200 });
    });
    const { session, token } = await h.signedIn("acme");
    const created = await h.service.createIntegration(session, {
      name: "back office",
      "scope.conversations": "on",
    });
    if (!created.ok) return expect.fail(JSON.stringify(created));
    const keys = [];
    for (const label of ["one", "two"]) {
      const key = await h.service.createApiKey(session, created.id, { label });
      if (!key.ok) return expect.fail(JSON.stringify(key));
      keys.push(key);
    }
    await h.service.revokeApiKey(session, keys[0]?.key.id ?? "");
    // the row the api would have written, so the delete has one to remove
    const subscription = await insertSubscription(
      h.control.db,
      createSealer(generateSecretsKeyPair().publicKey),
      {
        id: randomUUID(),
        tenantId: session.tenantId,
        integrationId: created.id,
        destination: { kind: "webhook", url: "https://example.com/hook" },
        types: ["*"],
        scope: "own",
        description: "",
        secret: "whsec_test",
      },
      10,
    );
    listed = [subscriptionBody(created.id, { id: subscription.id })];

    const access = { session, token };
    expect(
      (await h.service.integrations(access)).map((i) => [
        i.name,
        i.scopes,
        i.activeKeys,
        i.subscriptions,
      ]),
    ).toEqual([
      ["default", ["conversations", "judgments", "events", "tenant", "admin"], 1, 0],
      ["back office", ["conversations"], 1, 1],
    ]);
    expect(calls).toEqual([{ method: "GET", path: "/v1/subscriptions", token }]);

    expect(await h.service.deleteIntegration(session, created.id)).toBe(true);
    expect(await h.service.deleteIntegration(session, created.id)).toBe(false);
    expect(await authenticateApiKey(h.control.db, keys[1]?.secret ?? "")).toBeUndefined();
    expect(await h.service.integration(session, created.id)).toBeUndefined();
    // deleted subscriptions are tombstones until a dispatcher cancels their deliveries (ADR 0019): none is live
    const left = await h.control.db.query<{ state: string }>(
      "select state from subscriptions where integration_id = $1",
      [created.id],
    );
    expect(left.rows.map((row) => row.state)).toEqual(["deleted"]);
    expect(await listSubscriptions(h.control.db, session.tenantId)).toEqual([]);
    // a key cannot be made in a deleted integration, and its name is free again
    expect(await h.service.createApiKey(session, created.id, {})).toEqual({
      ok: false,
      error: "This integration no longer exists.",
    });
    expect(
      (await h.service.createIntegration(session, { name: "back office", "scope.events": "on" }))
        .ok,
    ).toBe(true);

    const { rows } = await h.control.db.query<{ action: string; actor: string; detail: unknown }>(
      "select action, actor, detail from audit_log where tenant_id = $1 and action <> 'console.login' order by id",
      [session.tenantId],
    );
    const actor = `user:${session.userId}`;
    expect(rows).toEqual([
      {
        action: "integration.create",
        actor,
        detail: { integrationId: created.id, name: "back office", scopes: "conversations" },
      },
      {
        action: "key.create",
        actor,
        detail: { keyId: keys[0]?.key.id, integrationId: created.id },
      },
      {
        action: "key.create",
        actor,
        detail: { keyId: keys[1]?.key.id, integrationId: created.id },
      },
      { action: "key.revoke", actor, detail: { keyId: keys[0]?.key.id } },
      { action: "integration.delete", actor, detail: { integrationId: created.id } },
      {
        action: "integration.create",
        actor,
        detail: { integrationId: expect.any(String), name: "back office", scopes: "events" },
      },
    ]);
  });

  it("audits a re-scope", async () => {
    const h = await harness();
    const { session } = await h.signedIn("acme");
    const created = await h.service.createIntegration(session, {
      name: "bot",
      "scope.conversations": "on",
    });
    if (!created.ok) return expect.fail(JSON.stringify(created));
    await h.service.setIntegrationScopes(session, created.id, {
      "scope.tenant": "on",
      "scope.events": "on",
    });
    const { rows } = await h.control.db.query<{ action: string; detail: unknown }>(
      "select action, detail from audit_log where tenant_id = $1 and action = 'integration.scopes'",
      [session.tenantId],
    );
    expect(rows).toEqual([
      {
        action: "integration.scopes",
        detail: { integrationId: created.id, scopes: "events,tenant" },
      },
    ]);
  });
});

describe("subscriptions", () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, code: string, message = code) =>
    json(status, { error: { code, message } });
  const INTEGRATION_ID = "0b6c1f7e-2a4d-4e8b-9c3a-5d7e9f1a2b3c";
  const SUBSCRIPTION_ID = "7a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

  /** The console over a scripted api: every request it makes is recorded, `answer` says what the api replies. */
  async function subscriptionHarness(answer: (request: Parameters<ApiClient>[0]) => Response) {
    const calls: Parameters<ApiClient>[0][] = [];
    const h = await harness({}, async (request) => {
      calls.push(request);
      return answer(request);
    });
    const user = await h.signedIn("acme");
    return { ...h, calls, access: { session: user.session, token: user.token } };
  }

  it("creates a webhook subscription from the ticked boxes, as few patterns as say the same, and returns its secret", async () => {
    const h = await subscriptionHarness(() =>
      json(201, {
        subscription: subscriptionBody(INTEGRATION_ID, { id: SUBSCRIPTION_ID }),
        secret: "whsec_c2VjcmV0",
      }),
    );
    const created = await h.service.createSubscription(h.access, INTEGRATION_ID, {
      url: " https://example.com/hook ",
      description: " tickets ",
      scope: "tenant",
      // a family's wildcard covers its types; a lone type stays itself
      "type.turn.*": "on",
      "type.turn.started": "on",
      "type.message.created": "on",
    });
    expect(created).toMatchObject({
      ok: true,
      secret: "whsec_c2VjcmV0",
      subscription: { id: SUBSCRIPTION_ID },
    });
    expect(h.calls).toEqual([
      {
        method: "POST",
        path: "/v1/subscriptions",
        token: h.access.token,
        body: {
          integrationId: INTEGRATION_ID,
          destination: { kind: "webhook", url: "https://example.com/hook" },
          types: ["message.created", "turn.*"],
          scope: "tenant",
          description: "tickets",
        },
      },
    ]);

    // `*` says it all; a scope that is neither falls back to the integration's own events
    await h.service.createSubscription(h.access, INTEGRATION_ID, {
      url: "https://example.com/hook",
      scope: "everything",
      "type.*": "on",
      "type.judgment.failed": "on",
    });
    expect(h.calls[1]?.body).toMatchObject({ types: ["*"], scope: "own", description: "" });

    // nothing ticked, or a URL that is not one, never reaches the api
    expect(await h.service.createSubscription(h.access, INTEGRATION_ID, { url: "" })).toEqual({
      ok: false,
      fields: {
        url: "Enter the URL that receives the events",
        types: "Choose at least one event type.",
      },
    });
    expect(
      await h.service.createSubscription(h.access, INTEGRATION_ID, {
        url: "ftp://example.com",
        "type.*": "on",
      }),
    ).toEqual({ ok: false, fields: { url: "An http(s) URL" } });
    expect(
      await h.service.createSubscription(h.access, "not-an-id", {
        url: "https://example.com",
        "type.*": "on",
      }),
    ).toEqual({ ok: false, error: "This integration no longer exists." });
    expect(h.calls).toHaveLength(2);
  });

  it("tells the person why the api refused a subscription, and treats anything else as a fault", async () => {
    let reply = error(400, "invalid_destination", "private addresses cannot receive events");
    const h = await subscriptionHarness(() => reply);
    const create = () =>
      h.service.createSubscription(h.access, INTEGRATION_ID, {
        url: "https://10.0.0.1/hook",
        scope: "tenant",
        "type.*": "on",
      });
    expect(await create()).toEqual({
      ok: false,
      fields: { url: "private addresses cannot receive events" },
    });
    reply = error(403, "forbidden", "the integration lacks the tenant scope");
    expect(await create()).toEqual({
      ok: false,
      fields: { scope: "the integration lacks the tenant scope" },
    });
    reply = error(409, "subscription_limit", "a tenant may hold at most 10 subscriptions");
    expect(await create()).toEqual({
      ok: false,
      error: "a tenant may hold at most 10 subscriptions",
    });
    reply = error(404, "not_found");
    expect(await create()).toEqual({ ok: false, error: "This integration no longer exists." });
    reply = error(429, "rate_limited");
    expect(await h.service.rotateSubscriptionSecret(h.access, SUBSCRIPTION_ID)).toEqual({
      ok: false,
      error: "Too many requests. Try again in a moment.",
    });
    reply = error(404, "not_found");
    expect(await h.service.testSubscription(h.access, SUBSCRIPTION_ID)).toEqual({
      ok: false,
      error: "This subscription no longer exists. Reload the page.",
    });
    reply = error(401, "unauthorized");
    await expect(create()).rejects.toThrow(/401 unauthorized/);
    reply = new Response("bad gateway", { status: 502 });
    await expect(h.service.deleteSubscription(h.access, SUBSCRIPTION_ID)).rejects.toThrow(/502/);
  });

  it("lists an integration's subscriptions, reads one and its delivery log, and manages it through the api", async () => {
    const mine = subscriptionBody(INTEGRATION_ID, { id: SUBSCRIPTION_ID });
    const other = subscriptionBody(randomUUID());
    const delivery = {
      id: "41",
      eventIds: [randomUUID()],
      attempt: 2,
      outcome: "failed",
      willRetry: true,
      status: 500,
      error: "HTTP 500",
      response: "oops",
      durationMs: 120,
      at: "2026-11-23T10:00:00.000Z",
    };
    const h = await subscriptionHarness((request) => {
      const path = new URL(request.path, "http://api").pathname;
      if (request.method === "GET" && path === "/v1/subscriptions") {
        return json(200, { subscriptions: [mine, other] });
      }
      if (path.endsWith("/deliveries"))
        return json(200, { deliveries: [delivery], nextBefore: "41" });
      if (path.endsWith("/secret")) {
        return json(200, { secret: "whsec_bmV3", previousExpiresAt: "2026-11-24T10:00:00.000Z" });
      }
      if (path.endsWith("/test")) return json(202, { eventId: SUBSCRIPTION_ID });
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      if (path === `/v1/subscriptions/${SUBSCRIPTION_ID}`) return json(200, mine);
      return error(404, "not_found");
    });
    const { access, calls } = h;

    expect((await h.service.subscriptions(access, INTEGRATION_ID)).map((s) => s.id)).toEqual([
      SUBSCRIPTION_ID,
    ]);
    expect(await h.service.subscription(access, SUBSCRIPTION_ID)).toEqual(mine);
    expect(await h.service.subscription(access, randomUUID())).toBeUndefined();
    expect(await h.service.deliveries(access, SUBSCRIPTION_ID, "41")).toEqual({
      deliveries: [delivery],
      nextBefore: "41",
    });
    // a position the api would refuse reads the newest page
    await h.service.deliveries(access, SUBSCRIPTION_ID, "41; drop");
    expect(await h.service.setSubscriptionEnabled(access, SUBSCRIPTION_ID, false)).toEqual({
      ok: true,
    });
    expect(await h.service.rotateSubscriptionSecret(access, SUBSCRIPTION_ID)).toEqual({
      ok: true,
      secret: "whsec_bmV3",
      previousExpiresAt: "2026-11-24T10:00:00.000Z",
    });
    expect(await h.service.testSubscription(access, SUBSCRIPTION_ID)).toEqual({
      ok: true,
      eventId: SUBSCRIPTION_ID,
    });
    expect(await h.service.deleteSubscription(access, SUBSCRIPTION_ID)).toEqual({ ok: true });

    const path = `/v1/subscriptions/${SUBSCRIPTION_ID}`;
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", "/v1/subscriptions", undefined],
      ["GET", path, undefined],
      ["GET", expect.stringMatching(/^\/v1\/subscriptions\/[0-9a-f-]{36}$/), undefined],
      ["GET", `${path}/deliveries?limit=25&before=41`, undefined],
      ["GET", `${path}/deliveries?limit=25`, undefined],
      ["PATCH", path, { enabled: false }],
      ["POST", `${path}/secret`, undefined],
      ["POST", `${path}/test`, undefined],
      ["DELETE", path, undefined],
    ]);
    // the person's session token on every call
    expect(new Set(calls.map((call) => call.token))).toEqual(new Set([access.token]));

    // an id that is not one never reaches a path
    const before = calls.length;
    expect(await h.service.subscription(access, "../prompts")).toBeUndefined();
    expect(await h.service.deliveries(access, "../prompts")).toBeUndefined();
    expect(await h.service.deleteSubscription(access, "x/y")).toEqual({
      ok: false,
      error: "This subscription no longer exists. Reload the page.",
    });
    expect(calls).toHaveLength(before);
  });
});

describe("chats", () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, code: string, message = code) =>
    json(status, { error: { code, message } });
  const CONVERSATION_ID = "5f0f3b8e-6d1f-4a39-9d3e-0c5a6f0b7a11";

  /** The console over a scripted api: every request it makes is recorded, `answer` says what the api replies. */
  async function chatHarness(answer: (request: Parameters<ApiClient>[0]) => Response) {
    const calls: Parameters<ApiClient>[0][] = [];
    const h = await harness({}, async (request) => {
      calls.push(request);
      return answer(request);
    });
    const user = await h.signedIn("acme");
    return { ...h, calls, access: { session: user.session, token: user.token } };
  }

  it("starts a conversation as the signed-in person, posts the first message, and refuses a provider without a key before asking the api", async () => {
    const h = await chatHarness((request) =>
      request.method === "POST" && request.path === "/v1/conversations"
        ? json(201, { id: CONVERSATION_ID })
        : json(202, { seq: 1 }),
    );
    expect(await h.service.createChat(h.access, { message: "   " })).toEqual({
      ok: false,
      fields: { message: "Write a message first" },
    });
    expect(
      await h.service.createChat(h.access, { message: "hi", model: "anthropic/claude-x" }),
    ).toEqual({
      ok: false,
      fields: { model: "No anthropic key yet: add one under Model providers." },
    });
    expect(h.calls).toEqual([]);

    await h.service.setModelKey(h.access.session, "anthropic", { apiKey: "sk-ant-test-123456" });
    expect(
      await h.service.createChat(h.access, {
        message: " hello there ",
        model: " anthropic/claude-x ",
        system: "",
      }),
    ).toEqual({ ok: true, id: CONVERSATION_ID });
    expect(h.calls).toEqual([
      {
        method: "POST",
        path: "/v1/conversations",
        token: h.access.token,
        body: { externalUserId: `console:${h.access.session.userId}`, model: "anthropic/claude-x" },
      },
      {
        method: "POST",
        path: `/v1/conversations/${CONVERSATION_ID}/messages`,
        token: h.access.token,
        body: { content: "hello there" },
      },
    ]);
  });

  it("tells the person why the api refused, and treats anything else as a fault", async () => {
    let reply = error(409, "conversation_busy");
    const h = await chatHarness(() => reply);
    const send = () => h.service.sendMessage(h.access, CONVERSATION_ID, { message: "hi" });
    expect(await send()).toEqual({
      ok: false,
      error: "A reply is still being written. Wait for it to finish.",
    });
    reply = error(413, "conversation_full");
    expect(await send()).toMatchObject({ ok: false, error: expect.stringContaining("full") });
    reply = error(404, "not_found");
    expect(await send()).toMatchObject({
      ok: false,
      error: expect.stringContaining("no longer exists"),
    });
    reply = error(401, "unauthorized");
    await expect(send()).rejects.toThrow(/401 unauthorized/);
    reply = error(400, "invalid_model", "model is required: <provider>/<modelId>");
    expect(await h.service.createChat(h.access, { message: "hi" })).toEqual({
      ok: false,
      fields: { model: "model is required: <provider>/<modelId>" },
    });
  });

  it("reads a whole conversation across the api's pages, and lists with the origin of each", async () => {
    const message = (seq: number) => ({
      seq,
      createdAt: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: `m${seq}` }] },
    });
    const conversation = {
      id: CONVERSATION_ID,
      externalUserId: "customer-7",
      integrationId: null,
      model: "faux/faux-1",
      system: "",
      title: "m1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const h = await chatHarness((request) => {
      if (request.path.startsWith("/v1/conversations?")) {
        return json(200, {
          conversations: [
            { ...conversation, messageCount: 3, system: undefined },
            {
              ...conversation,
              id: crypto.randomUUID(),
              externalUserId: "console:someone",
              messageCount: 0,
              system: undefined,
            },
          ],
          nextCursor: null,
        });
      }
      const after = Number(new URL(request.path, "http://api").searchParams.get("after"));
      return json(200, {
        conversation,
        messages: after === 0 ? [message(1), message(2)] : [message(3)],
        nextAfter: after === 0 ? 2 : null,
        busy: true,
        lastError: null,
      });
    });
    const chat = await h.service.chat(h.access, CONVERSATION_ID);
    expect(chat?.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(chat).toMatchObject({ busy: true, origin: "api", externalUserId: "customer-7" });
    expect((await h.service.chats(h.access)).chats.map((c) => c.origin)).toEqual([
      "api",
      "console",
    ]);
  });

  it("never puts an id or a position it did not check into a path", async () => {
    const h = await chatHarness(() => json(200, {}));
    const signal = new AbortController().signal;
    expect(await h.service.chat(h.access, "../v1/model-keys")).toBeUndefined();
    expect(await h.service.chatStatus(h.access, "x")).toBeUndefined();
    expect(await h.service.sendMessage(h.access, "x/../y", { message: "hi" })).toMatchObject({
      ok: false,
    });
    expect((await h.service.chatEvents(h.access, "x", null, signal)).status).toBe(404);
    expect((await h.service.chatEvents(h.access, CONVERSATION_ID, "1; drop", signal)).status).toBe(
      404,
    );
    expect(h.calls).toEqual([]);
    await h.service.chatEvents(h.access, CONVERSATION_ID, "7", signal);
    expect(h.calls).toEqual([
      expect.objectContaining({
        path: `/v1/conversations/${CONVERSATION_ID}/events?after=7`,
        token: h.access.token,
        stream: true,
      }),
    ]);
  });

  it("starts a chat from a published prompt by reference, with only the variables typed, and says why it was refused", async () => {
    let reply = () => json(201, { id: CONVERSATION_ID });
    const h = await chatHarness((request) =>
      request.path === "/v1/conversations" ? reply() : json(202, { seq: 1 }),
    );
    // The prompt sets the model: a provider without a key in the hidden model field is not this form's concern.
    expect(
      await h.service.createChat(h.access, {
        message: "hi",
        model: "anthropic/claude-x",
        system: "ignored",
        promptName: "support/triage",
        promptVersion: "production",
        "var.customer": "Ada",
        "var.tone": "",
      }),
    ).toEqual({ ok: true, id: CONVERSATION_ID });
    expect(h.calls[0]?.body).toEqual({
      externalUserId: `console:${h.access.session.userId}`,
      prompt: { name: "support/triage", version: "production", variables: { customer: "Ada" } },
    });
    h.calls.length = 0;
    await h.service.createChat(h.access, {
      message: "hi",
      promptName: "support/triage",
      promptVersion: "3",
    });
    expect(h.calls[0]?.body).toEqual({
      externalUserId: `console:${h.access.session.userId}`,
      prompt: { name: "support/triage", version: 3 },
    });

    reply = () => error(400, "invalid_variables", "variable customer is required: give it a value");
    expect(
      await h.service.createChat(h.access, { message: "hi", promptName: "a", promptVersion: "1" }),
    ).toEqual({ ok: false, error: "variable customer is required: give it a value" });
    reply = () => error(404, "not_found");
    expect(
      await h.service.createChat(h.access, { message: "hi", promptName: "a", promptVersion: "9" }),
    ).toMatchObject({ ok: false, fields: { promptVersion: expect.stringContaining("no longer") } });
  });

  it("searches with the query in a POST body only, and says why a search was refused", async () => {
    const hit = {
      conversationId: CONVERSATION_ID,
      seq: 3,
      role: "assistant",
      title: null,
      snippet: "the invoice was sent",
      score: 0.5,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    let reply = () => json(200, { hits: [hit], mode: "keyword", notice: "No openai key." });
    const h = await chatHarness(() => reply());
    expect(await h.service.searchChats(h.access, { query: "   " })).toMatchObject({
      ok: false,
      fields: { query: expect.any(String) },
    });
    expect(h.calls).toEqual([]);

    expect(await h.service.searchChats(h.access, { query: " invoice " })).toEqual({
      ok: true,
      result: {
        mode: "keyword",
        notice: "No openai key.",
        hits: [
          {
            conversationId: CONVERSATION_ID,
            seq: 3,
            role: "assistant",
            title: null,
            snippet: "the invoice was sent",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    });
    expect(h.calls).toEqual([
      {
        method: "POST",
        path: "/v1/search",
        token: h.access.token,
        body: { query: "invoice", limit: 20 },
      },
    ]);

    reply = () => error(429, "rate_limited");
    expect(await h.service.searchChats(h.access, { query: "invoice" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("Too many"),
    });
    reply = () => error(503, "server_busy");
    await expect(h.service.searchChats(h.access, { query: "invoice" })).rejects.toThrow(
      /503 server_busy/,
    );
  });

  it("reads the search settings with the suggested models whose key the tenant holds, and sets or clears the model", async () => {
    const settings = (embeddingModel: string | null) => ({
      embeddingModel,
      lastError: null,
      chunks: 10,
      embedded: embeddingModel ? 4 : 0,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    let reply = (request: Parameters<ApiClient>[0]) =>
      json(
        200,
        settings(
          request.method === "PUT"
            ? PutSearchSettingsRequestSchema.parse(request.body).embeddingModel
            : null,
        ),
      );
    const h = await chatHarness((request) => reply(request));
    await h.service.setModelKey(h.access.session, "openai", { apiKey: "sk-test-123456" });

    const read = await h.service.searchSettings(h.access);
    expect(read).toMatchObject({ embeddingModel: null, chunks: 10, embedded: 0 });
    expect(read.suggestions).toContainEqual({
      provider: "openai",
      name: "OpenAI",
      model: "openai/text-embedding-3-small",
      configured: true,
    });
    expect(read.suggestions.filter((s) => s.configured).map((s) => s.provider)).toEqual(["openai"]);

    expect(
      await h.service.setEmbeddingModel(h.access, {
        embeddingModel: " openai/text-embedding-3-small ",
      }),
    ).toEqual({ ok: true, embeddingModel: "openai/text-embedding-3-small" });
    expect(await h.service.setEmbeddingModel(h.access, { embeddingModel: "" })).toEqual({
      ok: true,
      embeddingModel: null,
    });
    expect(h.calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([
      { embeddingModel: "openai/text-embedding-3-small" },
      { embeddingModel: null },
    ]);

    reply = () => error(400, "invalid_model", "anthropic has no embedding models");
    expect(
      await h.service.setEmbeddingModel(h.access, { embeddingModel: "anthropic/claude-x" }),
    ).toEqual({ ok: false, fields: { embeddingModel: "anthropic has no embedding models" } });
  });
});

describe("studio", () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, code: string, message = code) =>
    json(status, { error: { code, message } });
  const CONVERSATION_ID = "5f0f3b8e-6d1f-4a39-9d3e-0c5a6f0b7a11";
  const JUDGMENT_ID = "0b9f7c1e-2a4d-4e6b-8c1d-3f5a7b9c1d2e";
  const AT = "2026-11-22T00:00:00.000Z";

  const prompt = (draft: Record<string, unknown>) => ({
    name: "support/triage",
    kind: draft.kind,
    latestVersion: 2,
    labels: { production: 1 },
    createdAt: AT,
    updatedAt: AT,
    draft,
    draftRevision: 4,
    draftUpdatedAt: AT,
    draftUpdatedBy: "user:x",
    versions: [],
  });
  const chatDraft = {
    kind: "chat",
    text: "Help {{customer}} in a {{ tone }} tone. {{undeclared}}",
    model: "opencode/big",
    guardrails: [
      { name: "jailbreak", appliesTo: "user_message", instructions: "Jailbreak?", blockAt: 0.7 },
    ],
    variables: [{ name: "customer" }, { name: "tone", default: "calm" }],
  };
  const decisionDraft = {
    kind: "decision",
    model: "typesafe/jev-latest",
    questions: { urgent: { type: "noul", instructions: "Is it urgent?" } },
  };

  async function studioHarness(answer: (request: Parameters<ApiClient>[0]) => Response) {
    const calls: Parameters<ApiClient>[0][] = [];
    const h = await harness({}, async (request) => {
      calls.push(request);
      return answer(request);
    });
    const user = await h.signedIn("acme");
    return { ...h, calls, access: { session: user.session, token: user.token } };
  }

  it("runs the chat playground from the draft rendered here, or from a version by reference, as studio:<userId>", async () => {
    let draft: Record<string, unknown> = chatDraft;
    const h = await studioHarness((request) =>
      request.method === "GET" ? json(200, prompt(draft)) : json(201, { id: CONVERSATION_ID }),
    );
    await h.service.setModelKey(h.access.session, "opencode", { apiKey: "sk-opencode-123456" });
    const studioUser = `studio:${h.access.session.userId}`;

    expect(
      await h.service.startPlaygroundChat(h.access, "support/triage", { source: "draft" }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("customer") });
    expect(h.calls.map((c) => c.method)).toEqual(["GET"]);
    expect(h.calls[0]?.path).toBe("/v1/prompts/support%2Ftriage");

    h.calls.length = 0;
    expect(
      await h.service.startPlaygroundChat(h.access, "support/triage", {
        source: "draft",
        "var.customer": "Ada",
      }),
    ).toEqual({ ok: true, id: CONVERSATION_ID });
    expect(h.calls[1]).toEqual({
      method: "POST",
      path: "/v1/conversations",
      token: h.access.token,
      body: {
        externalUserId: studioUser,
        system: "Help Ada in a calm tone. {{undeclared}}",
        model: "opencode/big",
        guardrails: [{ ...chatDraft.guardrails[0] }],
      },
    });

    h.calls.length = 0;
    await h.service.startPlaygroundChat(h.access, "support/triage", {
      source: "production",
      "var.customer": "Ada",
    });
    expect(h.calls).toEqual([
      expect.objectContaining({
        method: "POST",
        body: {
          externalUserId: studioUser,
          prompt: { name: "support/triage", version: "production", variables: { customer: "Ada" } },
        },
      }),
    ]);

    // A draft's model whose provider has no key is caught before the api is asked to start anything.
    draft = { ...chatDraft, model: "anthropic/claude-x" };
    h.calls.length = 0;
    expect(
      await h.service.startPlaygroundChat(h.access, "support/triage", {
        source: "draft",
        "var.customer": "Ada",
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("No anthropic key") });
    expect(h.calls.map((c) => c.method)).toEqual(["GET"]);

    const conversation = {
      id: CONVERSATION_ID,
      externalUserId: studioUser,
      integrationId: null,
      model: "opencode/big",
      title: null,
      createdAt: AT,
      updatedAt: AT,
      messageCount: 0,
      prompt: { name: "support/triage", version: 1 },
    };
    const list = await studioHarness(() =>
      json(200, { conversations: [conversation], nextCursor: null }),
    );
    expect((await list.service.chats(list.access)).chats.map((c) => c.origin)).toEqual(["studio"]);
  });

  it("runs the decision playground on a JSON state, from the draft's questions or a version", async () => {
    const h = await studioHarness((request) =>
      request.method === "GET" ? json(200, prompt(decisionDraft)) : json(202, { id: JUDGMENT_ID }),
    );
    expect(
      await h.service.runDecision(h.access, "support/triage", { source: "draft", state: "{nope" }),
    ).toMatchObject({ ok: false, fields: { state: expect.stringContaining("not valid JSON") } });
    expect(h.calls).toEqual([]);

    expect(
      await h.service.runDecision(h.access, "support/triage", {
        source: "draft",
        state: '{"message":"help"}',
      }),
    ).toEqual({ ok: true, id: JUDGMENT_ID });
    expect(h.calls[1]).toMatchObject({
      method: "POST",
      path: "/v1/judgments",
      body: {
        state: { message: "help" },
        questions: decisionDraft.questions,
        model: "typesafe/jev-latest",
      },
    });

    h.calls.length = 0;
    await h.service.runDecision(h.access, "support/triage", { source: "2", state: "[1]" });
    expect(h.calls).toEqual([
      expect.objectContaining({
        path: "/v1/judgments",
        body: { state: [1], prompt: { name: "support/triage", version: 2 } },
      }),
    ]);
  });

  it("says why a save, publish, create or delete was refused, and treats anything else as a fault", async () => {
    let reply = error(409, "draft_conflict");
    const h = await studioHarness(() => reply);
    const save = () => h.service.saveDraft(h.access, "support/triage", 4, decisionDraft);
    expect(await save()).toMatchObject({
      ok: false,
      conflict: true,
      error: expect.stringContaining("changed elsewhere"),
    });
    expect(h.calls[0]).toMatchObject({
      method: "PUT",
      path: "/v1/prompts/support%2Ftriage/draft",
      body: { revision: 4, draft: decisionDraft },
    });

    const publish = () => h.service.publishPrompt(h.access, "support/triage", 4, { note: " v2 " });
    reply = error(400, "not_publishable", "the text is empty; variable x is not declared");
    expect(await publish()).toEqual({
      ok: false,
      error: "This draft cannot be published yet. the text is empty; variable x is not declared",
    });
    expect(h.calls.at(-1)?.body).toEqual({ revision: 4, note: "v2" });
    reply = error(409, "unchanged");
    expect(await publish()).toMatchObject({ error: expect.stringContaining("Nothing to publish") });

    reply = error(409, "name_taken");
    expect(
      await h.service.createPrompt(h.access, { name: "support/triage", kind: "chat" }),
    ).toMatchObject({
      ok: false,
      fields: { name: expect.stringContaining("already has this name") },
    });
    reply = error(409, "prompt_published");
    expect(await h.service.deletePrompt(h.access, "support/triage")).toMatchObject({
      error: expect.stringContaining("cannot be deleted"),
    });
    reply = error(500, "internal");
    await expect(save()).rejects.toThrow(/500 internal/);

    // A name or label that is not one never reaches a path.
    h.calls.length = 0;
    expect(await h.service.prompt(h.access, "../v1/model-keys")).toBeUndefined();
    expect(await h.service.deletePrompt(h.access, "a/../b")).toMatchObject({ ok: false });
    expect(await h.service.removePromptLabel(h.access, "a", "latest")).toMatchObject({ ok: false });
    expect(
      await h.service.setPromptLabel(h.access, "a", { label: "latest", version: "1" }),
    ).toMatchObject({ ok: false, fields: { label: expect.stringContaining("Latest") } });
    expect(h.calls).toEqual([]);
  });
});

describe("tools", () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, code: string, message = code) =>
    json(status, { error: { code, message } });
  const AT = "2026-11-22T00:00:00.000Z";
  const INTEGRATION_ID = "0b9f7c1e-2a4d-4e6b-8c1d-3f5a7b9c1d2e";
  const ARCHIVED_ID = "5f0f3b8e-6d1f-4a39-9d3e-0c5a6f0b7a11";
  const CONVERSATION_ID = "7a1c2e3f-4b5d-4e6f-8a9b-0c1d2e3f4a5b";
  const server = {
    slug: "github",
    kind: "mcp",
    url: "https://mcp.example.com/mcp",
    auth: { kind: "header", header: "Authorization" },
    hasCredential: true,
    status: "ready",
    lastError: null,
    syncedAt: AT,
    toolCount: 1,
    enabledCount: 1,
    driftedCount: 0,
    createdAt: AT,
    updatedAt: AT,
  };

  async function toolsHarness(answer: (request: Parameters<ApiClient>[0]) => Response) {
    const calls: Parameters<ApiClient>[0][] = [];
    const h = await harness({}, async (request) => {
      calls.push(request);
      return answer(request);
    });
    const user = await h.signedIn("acme");
    return { ...h, calls, access: { session: user.session, token: user.token } };
  }

  it("registers a server with its credential as the api expects, and names the bad field before asking it", async () => {
    let reply = () => json(201, { ...server, status: "syncing" });
    const h = await toolsHarness(() => reply());
    expect(
      await h.service.createToolServer(h.access, {
        slug: "github",
        url: "http://mcp.example.com/mcp",
        auth: "header",
        header: "Authorization",
        credential: "Bearer secret-token",
      }),
    ).toEqual({ ok: false, fields: { url: "A server with a credential must use https" } });
    expect(
      await h.service.createToolServer(h.access, {
        slug: "kerby",
        url: "https://x.example.com",
        auth: "none",
      }),
    ).toMatchObject({ ok: false, fields: { slug: expect.stringContaining("Kerby's own") } });
    expect(
      await h.service.createToolServer(h.access, {
        slug: "github",
        url: "https://mcp.example.com/mcp",
        auth: "header",
        header: "Content-Type",
        credential: "x",
      }),
    ).toMatchObject({ ok: false, fields: { header: expect.stringContaining("transport") } });
    expect(h.calls).toEqual([]);

    expect(
      await h.service.createToolServer(h.access, {
        slug: " github ",
        url: "https://mcp.example.com/mcp",
        auth: "header",
        header: "Authorization",
        credential: "Bearer secret-token",
      }),
    ).toEqual({ ok: true, slug: "github" });
    // With no auth, a credential typed in a hidden field is not sent.
    await h.service.createToolServer(h.access, {
      slug: "open",
      url: "http://open.example.com/mcp",
      auth: "none",
      header: "Authorization",
      credential: "left over",
    });
    expect(h.calls.map((call) => [call.method, call.path, call.token, call.body])).toEqual([
      [
        "POST",
        "/v1/tool-servers",
        h.access.token,
        {
          slug: "github",
          url: "https://mcp.example.com/mcp",
          auth: { kind: "header", header: "Authorization" },
          credential: "Bearer secret-token",
        },
      ],
      [
        "POST",
        "/v1/tool-servers",
        h.access.token,
        { slug: "open", url: "http://open.example.com/mcp", auth: { kind: "none" } },
      ],
    ]);

    reply = () => error(409, "tool_server_exists");
    expect(
      await h.service.createToolServer(h.access, { slug: "github", url: "https://a.example.com" }),
    ).toEqual({ ok: false, fields: { slug: "A server already has this name. Choose another." } });
    reply = () => error(409, "tool_server_limit", "at most 20 tool servers: delete one first");
    expect(
      await h.service.createToolServer(h.access, { slug: "more", url: "https://a.example.com" }),
    ).toEqual({ ok: false, error: "at most 20 tool servers: delete one first" });
    reply = () => error(500, "internal");
    await expect(
      h.service.createToolServer(h.access, { slug: "more", url: "https://a.example.com" }),
    ).rejects.toThrow(/500 internal/);
  });

  it("changes, syncs, deletes and switches tools by path, keeps a blank credential, and says why the api refused", async () => {
    let reply = () => json(200, server);
    const h = await toolsHarness(() => reply());
    expect(
      await h.service.updateToolServer(h.access, "github", {
        url: "https://mcp2.example.com/mcp",
        auth: "header",
        header: "Authorization",
        credential: "",
      }),
    ).toEqual({ ok: true });
    expect(
      await h.service.replaceToolCredential(h.access, "github", { value: "Bearer new" }),
    ).toEqual({ ok: true });
    expect(await h.service.syncToolServer(h.access, "github")).toEqual({ ok: true });
    expect(
      await h.service.updateTool(h.access, "github", "search.issues", { enabled: true }),
    ).toEqual({ ok: true });
    expect(await h.service.deleteToolServer(h.access, "github")).toEqual({ ok: true });
    expect(h.calls.map((call) => [call.method, call.path, call.body])).toEqual([
      [
        "PATCH",
        "/v1/tool-servers/github",
        { url: "https://mcp2.example.com/mcp", auth: { kind: "header", header: "Authorization" } },
      ],
      ["PUT", "/v1/tool-servers/github/credential", { value: "Bearer new" }],
      ["POST", "/v1/tool-servers/github/sync", undefined],
      ["PATCH", "/v1/tool-servers/github/tools/search.issues", { enabled: true }],
      ["DELETE", "/v1/tool-servers/github", undefined],
    ]);

    // Nothing that is not a server's or a tool's name goes into a path.
    h.calls.length = 0;
    expect(await h.service.syncToolServer(h.access, "../keys")).toMatchObject({ ok: false });
    expect(await h.service.updateTool(h.access, "github", "a/b", { enabled: true })).toMatchObject({
      ok: false,
    });
    expect(await h.service.toolServer(h.access, "Not A Slug")).toBeUndefined();
    expect(h.calls).toEqual([]);

    reply = () =>
      error(400, "builtin_tool_server", "kerby is Kerby's own server: it cannot be changed");
    expect(await h.service.deleteToolServer(h.access, "kerby")).toEqual({
      ok: false,
      error: "kerby is Kerby's own server: it cannot be changed",
    });
    reply = () =>
      error(400, "tool_not_usable", "github/x.y cannot be enabled: providers refuse its name");
    expect(await h.service.updateTool(h.access, "github", "x.y", { enabled: true })).toEqual({
      ok: false,
      error: "github/x.y cannot be enabled: providers refuse its name",
    });
    // The hash of the definition the page showed goes along; a changed one is refused with the api's words.
    const shown = "a".repeat(64);
    reply = () =>
      error(
        409,
        "definition_changed",
        "the server lists a different definition now: reload and review it",
      );
    expect(
      await h.service.updateTool(h.access, "github", "search", {
        acceptDefinition: true,
        expectedDefinition: shown,
      }),
    ).toEqual({
      ok: false,
      error: "the server lists a different definition now: reload and review it",
    });
    expect(h.calls.at(-1)?.body).toEqual({ acceptDefinition: true, expectedDefinition: shown });
    reply = () => error(404, "not_found");
    expect(await h.service.syncToolServer(h.access, "gone")).toMatchObject({
      ok: false,
      error: expect.stringContaining("no longer exists"),
    });
  });

  it("reads a server with the names of the integrations granted it, and leaves out one no longer live", async () => {
    const h = await toolsHarness((request) =>
      request.path === "/v1/integrations"
        ? json(200, {
            integrations: [
              { id: INTEGRATION_ID, name: "support bot", scopes: ["conversations"], createdAt: AT },
            ],
          })
        : request.path === "/v1/tool-servers/github"
          ? json(200, {
              ...server,
              tools: [
                {
                  name: "search",
                  pattern: "github/search",
                  exposedName: "github__search",
                  enabled: true,
                  effect: "read",
                  drifted: false,
                  removed: false,
                  definition: { description: "Search", inputSchema: { type: "object" } },
                  listed: null,
                  listedHash: "b".repeat(64),
                },
              ],
              grantedTo: [
                { integrationId: INTEGRATION_ID, pattern: "github/*" },
                { integrationId: ARCHIVED_ID, pattern: "github/search" },
              ],
            })
          : error(404, "not_found"),
    );
    const view = await h.service.toolServer(h.access, "github");
    expect(view?.grantedTo).toEqual([
      { integrationId: INTEGRATION_ID, integrationName: "support bot", pattern: "github/*" },
    ]);
    expect(view?.tools.map((tool) => tool.exposedName)).toEqual(["github__search"]);
    expect(await h.service.toolServer(h.access, "nope")).toBeUndefined();
  });

  it("saves an integration's grants from the checked tools, a tool under a checked server left out", async () => {
    let reply = () => json(200, { tools: ["github/*", "kerby/echo"] });
    const h = await toolsHarness(() => reply());
    expect(await h.service.integrationTools(h.access, INTEGRATION_ID)).toEqual([
      "github/*",
      "kerby/echo",
    ]);
    expect(
      await h.service.setIntegrationTools(h.access, INTEGRATION_ID, {
        "tool:github/*": "on",
        "tool:github/search": "on",
        "tool:kerby/echo": "on",
        "tool:not a pattern": "on",
        name: "ignored",
      }),
    ).toEqual({ ok: true });
    expect(h.calls.at(-1)).toEqual({
      method: "PUT",
      path: `/v1/integrations/${INTEGRATION_ID}/tools`,
      token: h.access.token,
      body: { tools: ["github/*", "kerby/echo"] },
    });
    reply = () => error(400, "unknown_tool", "github/nope: no such tool on github");
    expect(
      await h.service.setIntegrationTools(h.access, INTEGRATION_ID, { "tool:github/nope": "on" }),
    ).toEqual({ ok: false, error: "github/nope: no such tool on github" });
    reply = () => error(404, "not_found");
    expect(await h.service.integrationTools(h.access, ARCHIVED_ID)).toBeUndefined();
    h.calls.length = 0;
    expect(await h.service.integrationTools(h.access, "../keys")).toBeUndefined();
    expect(h.calls).toEqual([]);
  });

  it("starts a chat with the tools picked, and puts a refused tool on the tools field", async () => {
    let reply = () => json(201, { id: CONVERSATION_ID });
    const h = await toolsHarness((request) =>
      request.path === "/v1/conversations" ? reply() : json(202, { seq: 1 }),
    );
    expect(
      await h.service.createChat(h.access, {
        message: "hi",
        "tool:github/search": "on",
        "tool:kerby/echo": "on",
      }),
    ).toEqual({ ok: true, id: CONVERSATION_ID });
    expect(h.calls[0]?.body).toEqual({
      externalUserId: `console:${h.access.session.userId}`,
      tools: ["github/search", "kerby/echo"],
    });

    reply = () =>
      error(
        403,
        "tool_not_granted",
        "github/search is not granted to this integration: an admin grants it on the integration",
      );
    expect(
      await h.service.createChat(h.access, { message: "hi", "tool:github/search": "on" }),
    ).toEqual({
      ok: false,
      fields: {
        tools:
          "github/search is not granted to this integration: an admin grants it on the integration",
      },
    });
    reply = () => error(400, "unknown_tool", "kerby/echo: a development tool, not offered here");
    expect(
      await h.service.createChat(h.access, { message: "hi", "tool:kerby/echo": "on" }),
    ).toEqual({
      ok: false,
      fields: { tools: "kerby/echo: a development tool, not offered here" },
    });

    h.calls.length = 0;
    const tooMany = Object.fromEntries(
      Array.from({ length: 65 }, (_, i) => [`tool:github/t${i}`, "on"]),
    );
    expect(await h.service.createChat(h.access, { message: "hi", ...tooMany })).toEqual({
      ok: false,
      fields: { tools: "Choose at most 64 tools." },
    });
    expect(h.calls).toEqual([]);
  });

  it("lists the tools a chat may name and the servers, parsed at the boundary", async () => {
    const h = await toolsHarness((request) =>
      request.path === "/v1/tools"
        ? json(200, {
            tools: [
              {
                pattern: "kerby/echo",
                exposedName: "kerby__echo",
                title: null,
                description: "Echo",
                inputSchema: { type: "object" },
                effect: "read",
              },
            ],
          })
        : json(200, { servers: [server] }),
    );
    expect((await h.service.availableTools(h.access)).map((tool) => tool.pattern)).toEqual([
      "kerby/echo",
    ]);
    expect((await h.service.toolServers(h.access)).map((s) => s.slug)).toEqual(["github"]);
  });

  it("registers an OAuth server with its scope, connects it, and finishes with the authorization server's answer", async () => {
    const oauthServer = { ...server, slug: "crm", auth: { kind: "oauth" }, hasCredential: false };
    let reply = (_request: Parameters<ApiClient>[0]) => json(201, oauthServer);
    const h = await toolsHarness((request) => reply(request));
    expect(
      await h.service.createToolServer(h.access, {
        slug: "crm",
        url: "https://crm.example.com/mcp",
        auth: "oauth",
        scope: "crm:read  crm:write",
      }),
    ).toEqual({ ok: false, fields: { scope: expect.stringContaining("one space") } });
    expect(
      await h.service.createToolServer(h.access, {
        slug: "crm",
        url: "https://crm.example.com/mcp",
        auth: "oauth",
        scope: " crm:read ",
        credential: "left over",
      }),
    ).toEqual({ ok: true, slug: "crm" });
    expect(h.calls.at(-1)?.body).toEqual({
      slug: "crm",
      url: "https://crm.example.com/mcp",
      auth: { kind: "oauth", scope: "crm:read" },
    });

    reply = () => json(200, { authorizationUrl: "https://auth.example.com/authorize?state=s" });
    expect(await h.service.connectToolServer(h.access, "crm")).toEqual({
      ok: true,
      authorizationUrl: "https://auth.example.com/authorize?state=s",
    });
    expect(h.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/v1/tool-servers/crm/oauth/start",
      token: h.access.token,
    });
    reply = () => error(400, "oauth_not_configured", "OAuth needs CONSOLE_PUBLIC_URL: ...");
    expect(await h.service.connectToolServer(h.access, "crm")).toEqual({
      ok: false,
      error: "OAuth needs CONSOLE_PUBLIC_URL: ...",
    });
    expect(await h.service.connectToolServer(h.access, "Not A Slug")).toMatchObject({ ok: false });

    reply = () => json(200, { ...oauthServer, hasCredential: true, tools: [], grantedTo: [] });
    expect(
      await h.service.finishToolServerOAuth(h.access, {
        state: "s",
        code: "c",
        iss: "https://auth.example.com",
        ignored: "x",
      }),
    ).toEqual({ ok: true, slug: "crm" });
    expect(h.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/v1/tool-servers/oauth/callback",
      body: { state: "s", code: "c", iss: "https://auth.example.com" },
    });
    // An error answer goes to the api too: only it can check the iss before the error may be shown.
    reply = () =>
      error(400, "oauth_denied", "the authorization server did not connect crm: access_denied");
    expect(
      await h.service.finishToolServerOAuth(h.access, {
        state: "s",
        error: "access_denied",
        error_description: "no",
      }),
    ).toEqual({ ok: false, error: "the authorization server did not connect crm: access_denied" });
    expect(h.calls.at(-1)?.body).toEqual({
      state: "s",
      error: "access_denied",
      errorDescription: "no",
    });
    const sent = h.calls.length;
    expect(await h.service.finishToolServerOAuth(h.access, { code: "c" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("Connect again"),
    });
    expect(h.calls).toHaveLength(sent);
  });
});

describe("memory", () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, code: string, message = code) =>
    json(status, { error: { code, message } });
  const LESSON_ID = "7a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const REFLECTION_ID = "5b2e3d4c-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
  const CONVERSATION_ID = "0b6c1f7e-2a4d-4e8b-9c3a-5d7e9f1a2b3c";
  const lesson = {
    id: LESSON_ID,
    kind: "procedure",
    component: "tools",
    cue: "When the billing tool returns a rate limit error",
    lesson: "Stop retrying the billing tool and explain the temporary rate limit.",
    scope: "global",
    status: "proposed",
    revision: 1,
    pendingRevision: null,
    observations: 1,
    uses: 0,
    retiredReason: null,
    lastUsedAt: null,
    createdAt: "2026-12-03T10:00:00.000Z",
    updatedAt: "2026-12-03T10:00:00.000Z",
    evidence: [
      {
        id: "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
        conversationId: CONVERSATION_ID,
        seq: 1,
        kind: "adopted",
        edit: null,
        createdAt: "2026-12-03T10:00:00.000Z",
      },
    ],
  };

  async function memoryHarness(answer: (request: Parameters<ApiClient>[0]) => Response) {
    const calls: Parameters<ApiClient>[0][] = [];
    const h = await harness({}, async (request) => {
      calls.push(request);
      return answer(request);
    });
    const user = await h.signedIn("acme");
    return { ...h, calls, access: { session: user.session, token: user.token } };
  }

  it("lists the shelves with their query, counts, and one lesson with its evidence", async () => {
    const h = await memoryHarness((request) => {
      if (request.path.endsWith("/missing")) return error(404, "not_found");
      if (request.path.includes("/lessons/")) return json(200, lesson);
      return json(200, {
        lessons: [lesson],
        nextCursor: null,
        counts: { pending: 1, live: 2, retired: 3 },
      });
    });
    expect(await h.service.lessons(h.access, { status: "proposed", q: "billing" })).toMatchObject({
      lessons: [{ id: LESSON_ID, cue: lesson.cue }],
      counts: { pending: 1, live: 2, retired: 3 },
    });
    expect(h.calls[0]).toEqual({
      method: "GET",
      path: "/v1/experience/lessons?status=proposed&q=billing",
      token: h.access.token,
    });
    h.calls.length = 0;
    expect(await h.service.proposals(h.access)).toHaveLength(1);
    expect(h.calls[0]?.path).toBe("/v1/experience/lessons?status=proposed");
    h.calls.length = 0;
    expect(await h.service.lessonCounts(h.access)).toEqual({ pending: 1, live: 2, retired: 3 });
    expect(h.calls[0]?.path).toBe("/v1/experience/lessons?limit=1");
    h.calls.length = 0;
    expect(await h.service.lesson(h.access, LESSON_ID)).toMatchObject({
      id: LESSON_ID,
      evidence: [{ conversationId: CONVERSATION_ID, seq: 1 }],
    });
    expect(h.calls[0]?.path).toBe(`/v1/experience/lessons/${LESSON_ID}`);
    h.calls.length = 0;
    expect(await h.service.lesson(h.access, "missing")).toBeUndefined();
  });

  it("lints an edit here so a rejected one never reaches the api", async () => {
    const h = await memoryHarness(() => json(200, lesson));
    const refused = await h.service.editLesson(h.access, LESSON_ID, {
      cue: "Be careful",
      lesson: "Be careful",
      kind: "procedure",
      component: "tools",
      scope: "global",
    });
    expect(refused).toMatchObject({ ok: false, fields: { cue: expect.any(String) } });
    expect(h.calls).toEqual([]);

    const edited = await h.service.editLesson(h.access, LESSON_ID, {
      cue: "When the billing tool refuses a request",
      lesson: "Stop retrying the billing tool and explain the refusal.",
      kind: "invariant",
      component: "tools",
      scope: "prompt:billing",
    });
    expect(edited).toMatchObject({ ok: true, lesson: { id: LESSON_ID } });
    expect(h.calls).toEqual([
      {
        method: "PATCH",
        path: `/v1/experience/lessons/${LESSON_ID}`,
        token: h.access.token,
        body: {
          cue: "When the billing tool refuses a request",
          lesson: "Stop retrying the billing tool and explain the refusal.",
          kind: "invariant",
          component: "tools",
          scope: "prompt:billing",
        },
      },
    ]);
  });

  it("accepts, rejects with a reason, retires, and asks for a reflection", async () => {
    let reply: (request: Parameters<ApiClient>[0]) => Response = () => json(200, lesson);
    const h = await memoryHarness((request) => reply(request));

    expect(await h.service.acceptLesson(h.access, LESSON_ID)).toMatchObject({ ok: true });
    expect(h.calls.at(-1)).toMatchObject({
      method: "POST",
      path: `/v1/experience/lessons/${LESSON_ID}/accept`,
    });

    reply = () => error(400, "lesson_lint", "cue uses a generic platitude");
    expect(await h.service.acceptLesson(h.access, LESSON_ID)).toEqual({
      ok: false,
      error: "cue uses a generic platitude",
    });

    // An already-known cue travels with the live lesson's id, so the case file can link to it.
    reply = () =>
      json(400, {
        error: {
          code: "lesson_lint",
          message: "a live lesson already covers this cue (cosine similarity 0.97)",
          problems: [
            {
              code: "already_known",
              field: "cue",
              message: "a live lesson already covers this cue (cosine similarity 0.97)",
              existingLessonId: LESSON_ID,
              similarity: 0.97,
            },
          ],
        },
      });
    expect(await h.service.acceptLesson(h.access, LESSON_ID)).toMatchObject({
      ok: false,
      existingLessonId: LESSON_ID,
      similarity: 0.97,
    });

    reply = () => json(200, { ...lesson, status: "retired", retiredReason: "not_true" });
    expect(await h.service.rejectLesson(h.access, LESSON_ID, { reason: "not_true" })).toMatchObject(
      {
        ok: true,
        lesson: { status: "retired", retiredReason: "not_true" },
      },
    );
    expect(h.calls.at(-1)?.body).toEqual({ reason: "not_true" });

    reply = () => error(400, "invalid_request", "reason must be one of the six");
    expect(await h.service.rejectLesson(h.access, LESSON_ID, { reason: "later" })).toMatchObject({
      ok: false,
      fields: { reason: expect.any(String) },
    });

    reply = () => json(200, { ...lesson, status: "retired" });
    expect(await h.service.retireLesson(h.access, LESSON_ID)).toMatchObject({ ok: true });
    expect(h.calls.at(-1)?.path).toBe(`/v1/experience/lessons/${LESSON_ID}/retire`);

    reply = () => json(202, { id: "task-1" });
    expect(await h.service.reflect(h.access, CONVERSATION_ID, 3)).toEqual({
      ok: true,
      id: "task-1",
    });
    expect(h.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/v1/experience/reflect",
      body: { conversationId: CONVERSATION_ID, seq: 3 },
    });

    reply = () =>
      json(200, {
        id: "task-1",
        conversationId: CONVERSATION_ID,
        seq: 3,
        createdAt: "2026-12-03T10:00:00.000Z",
        status: "completed",
        outcome: "recorded",
        lessonId: LESSON_ID,
        reflectionConversationId: REFLECTION_ID,
      });
    expect(await h.service.reflection(h.access, "task-1")).toMatchObject({
      status: "completed",
      outcome: "recorded",
      lessonId: LESSON_ID,
      reflectionConversationId: REFLECTION_ID,
    });

    reply = () => error(404, "not_found");
    expect(await h.service.reflection(h.access, "task-1")).toBeUndefined();
  });

  it("reads the effect view, probes a turn, and ablates a set of conversations", async () => {
    let reply: (request: Parameters<ApiClient>[0]) => Response = () => json(200, {});
    const h = await memoryHarness((request) => reply(request));
    const evidenceId = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f60";
    const createdAt = "2026-12-04T10:00:00.000Z";

    reply = () =>
      json(200, {
        admission: {
          total: 4,
          recorded: 1,
          declined: 1,
          nothingProposed: 1,
          failed: 1,
          rate: 0.25,
        },
        injection: {
          turns: 2,
          injectedTurns: 1,
          characters: 120,
          averagePerTurn: 60,
          budget: 1_200,
          days: 30,
        },
        stale: [lesson],
        pendingRevisions: [],
        staleDays: 30,
      });
    expect(await h.service.experienceEffect(h.access)).toMatchObject({
      admission: { rate: 0.25 },
      injection: { averagePerTurn: 60 },
      stale: [{ id: LESSON_ID }],
    });
    expect(h.calls.at(-1)?.path).toBe("/v1/experience/effect");

    reply = () => json(202, { id: "probe-1" });
    expect(await h.service.probeLesson(h.access, LESSON_ID, CONVERSATION_ID, 3)).toEqual({
      ok: true,
      id: "probe-1",
    });
    expect(h.calls.at(-1)).toMatchObject({
      method: "POST",
      path: `/v1/experience/lessons/${LESSON_ID}/probe`,
      body: { conversationId: CONVERSATION_ID, seq: 3 },
    });

    reply = () =>
      json(200, {
        id: "probe-1",
        lessonId: LESSON_ID,
        conversationId: CONVERSATION_ID,
        seq: 3,
        createdAt,
        status: "completed",
        outcome: "probed",
        verdict: "better",
        evidenceId,
        reason: null,
      });
    expect(await h.service.probe(h.access, "probe-1")).toMatchObject({
      status: "completed",
      outcome: "probed",
      verdict: "better",
      evidenceId,
    });
    expect(h.calls.at(-1)?.path).toBe("/v1/experience/probes/probe-1");

    reply = () => json(202, { id: "ablate-1" });
    expect(await h.service.ablateLesson(h.access, LESSON_ID, [CONVERSATION_ID])).toEqual({
      ok: true,
      id: "ablate-1",
    });
    expect(h.calls.at(-1)).toMatchObject({
      method: "POST",
      path: `/v1/experience/lessons/${LESSON_ID}/ablation`,
      body: { conversationIds: [CONVERSATION_ID] },
    });

    reply = () =>
      json(200, {
        id: "ablate-1",
        lessonId: LESSON_ID,
        createdAt,
        status: "completed",
        samples: 2,
        better: 1,
        same: 1,
        worse: 0,
        confounded: 0,
        skipped: 0,
        delta: 0.5,
        turns: [
          { conversationId: CONVERSATION_ID, seq: 3, verdict: "better", reason: null },
          { conversationId: evidenceId, seq: 1, verdict: "same", reason: null },
        ],
      });
    expect(await h.service.ablation(h.access, "ablate-1")).toMatchObject({
      status: "completed",
      samples: 2,
      delta: 0.5,
    });

    // A busy turn is a message, not a fault; a task the tenant does not own is undefined.
    reply = () => error(409, "conversation_busy", "this conversation is running a turn");
    expect(await h.service.probeLesson(h.access, LESSON_ID, CONVERSATION_ID, 3)).toMatchObject({
      ok: false,
      error: "this conversation is running a turn",
    });
    reply = () => error(404, "not_found");
    expect(await h.service.probe(h.access, "probe-1")).toBeUndefined();
    expect(await h.service.ablation(h.access, "ablate-1")).toBeUndefined();
  });

  const AT = "2026-12-04T10:00:00.000Z";
  const round = (n: number, decision: "ask" | "accept") => ({
    round: n,
    callId: `call-${n}`,
    proposal: { cue: "a customer cancels" },
    lint: [],
    nearest: [],
    firing: { sampled: 20, matched: 2, examples: [] },
    decision,
    direction: decision === "ask" ? "why" : null,
    question: decision === "ask" ? "Why?" : null,
    action: decision === "accept" ? "new" : null,
    lessonId: decision === "accept" ? LESSON_ID : null,
    accepted: null,
    rationale: "because",
    createdAt: AT,
  });

  it("reads a turn's record, a reflection's rounds, a lesson's history and the tool proposals", async () => {
    const h = await memoryHarness((request) => {
      if (request.path.endsWith("/turns")) {
        return json(200, {
          turns: [
            {
              seq: 1,
              injection: {
                mode: "inject",
                lessons: [{ id: LESSON_ID, revision: 2, cue: "a cue" }],
              },
              decision: { class: "signal", rate: 1, draw: 0.4, sampled: true, createdAt: AT },
              reflection: {
                outcome: "recorded",
                lessonId: LESSON_ID,
                reflectionConversationId: REFLECTION_ID,
                error: null,
                createdAt: AT,
              },
            },
          ],
        });
      }
      if (request.path.endsWith("/rounds"))
        return json(200, { rounds: [round(1, "ask"), round(2, "accept")] });
      if (request.path.endsWith("/events")) {
        return json(200, {
          events: [
            {
              id: 1,
              type: "created",
              actor: `reflection:${REFLECTION_ID}`,
              conversationId: CONVERSATION_ID,
              seq: 1,
              revision: 1,
              before: null,
              after: { cue: "a cue" },
              createdAt: AT,
            },
          ],
        });
      }
      if (request.path.endsWith("/reflections")) return json(200, { reflections: [] });
      if (request.path.endsWith("/runs")) return json(200, { runs: [] });
      if (request.path === "/v1/experience/tool-proposals") {
        return json(200, {
          proposals: [
            {
              id: LESSON_ID,
              reflectionConversationId: REFLECTION_ID,
              name: "lookup_plan",
              purpose: "Read a plan.",
              inputs: {},
              evidence: "it guessed",
              createdAt: AT,
            },
          ],
        });
      }
      return error(404, "not_found");
    });
    expect(await h.service.turnExperience(h.access, CONVERSATION_ID)).toMatchObject([
      {
        seq: 1,
        decision: { class: "signal", sampled: true },
        reflection: { reflectionConversationId: REFLECTION_ID },
      },
    ]);
    expect(
      (await h.service.curationRounds(h.access, REFLECTION_ID)).map((r) => r.decision),
    ).toEqual(["ask", "accept"]);
    expect(await h.service.lessonHistory(h.access, LESSON_ID)).toMatchObject({
      events: [{ type: "created" }],
      reflections: [],
      runs: [],
    });
    expect(await h.service.toolProposals(h.access)).toMatchObject([{ name: "lookup_plan" }]);
    expect(h.calls.map((call) => `${call.method} ${call.path}`)).toContain(
      `GET /v1/experience/conversations/${CONVERSATION_ID}/turns`,
    );
  });

  it("reads nothing where the person lacks the scope, rather than failing the chat", async () => {
    const h = await memoryHarness(() => error(403, "forbidden"));
    expect(await h.service.turnExperience(h.access, CONVERSATION_ID)).toEqual([]);
    expect(await h.service.curationRounds(h.access, REFLECTION_ID)).toEqual([]);
  });

  it("decides a waiting refinement, starts a measuring run, and saves the reflection settings", async () => {
    let reply = (_request: Parameters<ApiClient>[0]): Response => json(200, lesson);
    const h = await memoryHarness((request) => reply(request));
    expect(await h.service.decideRevision(h.access, LESSON_ID, 2, true)).toMatchObject({
      ok: true,
    });
    expect(h.calls.at(-1)).toMatchObject({
      method: "POST",
      path: `/v1/experience/lessons/${LESSON_ID}/revisions/2/accept`,
    });
    reply = () =>
      error(409, "lesson_state", "the waiting refinement is revision 3, not 2; read it again");
    expect(await h.service.decideRevision(h.access, LESSON_ID, 2, false)).toEqual({
      ok: false,
      error: "the waiting refinement is revision 3, not 2; read it again",
    });

    reply = () => json(202, { id: REFLECTION_ID });
    expect(await h.service.measureLesson(h.access, LESSON_ID)).toEqual({
      ok: true,
      runId: REFLECTION_ID,
    });

    const settings = {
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
    };
    reply = () => json(200, settings);
    // Percent in, a share out; an empty model is the conversation's own; an unchecked box is off.
    expect(
      await h.service.saveReflectionSettings(h.access, {
        approval: "auto",
        failedCheckRate: "100",
        signalRate: "50",
        passedRate: "2.5",
        minSimilarity: "0.4",
        reflectorModel: "",
        reflectorReasoning: "low",
        curatorModel: "anthropic/claude-x",
        curatorReasoning: "",
      }),
    ).toMatchObject({ ok: true });
    expect(h.calls.at(-1)).toMatchObject({
      method: "PUT",
      path: "/v1/experience/settings",
      body: {
        reflectionEnabled: false,
        approval: "auto",
        failedCheckRate: 1,
        signalRate: 0.5,
        passedRate: 0.025,
        minSimilarity: 0.4,
        reflectorModel: null,
        reflectorReasoning: "low",
        curatorModel: "anthropic/claude-x",
        curatorReasoning: null,
      },
    });
    expect(
      await h.service.saveReflectionSettings(h.access, {
        approval: "auto",
        failedCheckRate: "200",
      }),
    ).toMatchObject({ ok: false, fields: { failedCheckRate: "At most 100" } });

    reply = () => error(404, "not_found", "chat prompt not found");
    expect(
      await h.service.setReflectionOverride(h.access, {
        prompt: "nope",
        failedCheckRate: "100",
        signalRate: "100",
        passedRate: "0",
      }),
    ).toEqual({ ok: false, fields: { prompt: "No chat prompt by that name." } });
    reply = () => new Response(null, { status: 204 });
    expect(await h.service.clearReflectionOverride(h.access, "support")).toEqual({ ok: true });
  });
});

describe("evals", () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, code: string, message = code) =>
    json(status, { error: { code, message } });
  const SUITE = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
  const CASE = "7a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const RUN = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
  const CONVERSATION = "0b6c1f7e-2a4d-4e8b-9c3a-5d7e9f1a2b3c";
  const AT = "2026-12-04T10:00:00.000Z";
  const suite = {
    id: SUITE,
    prompt: "support",
    name: "smoke",
    caseCount: 1,
    createdAt: AT,
    updatedAt: AT,
  };
  const evalCase = {
    id: CASE,
    suiteId: SUITE,
    name: "nfl",
    input: {
      messages: [{ role: "user", text: "Which NFL team plays in Minnesota?" }],
      variables: {},
    },
    fixtures: [],
    checks: [{ kind: "text", op: "contains", value: "Vikings", caseSensitive: false }],
    source: null,
    createdAt: AT,
    updatedAt: AT,
  };
  const run = {
    id: RUN,
    suiteId: SUITE,
    target: { name: "support", version: 2 },
    status: "completed",
    total: 2,
    passed: 0,
    failed: 2,
    errored: 0,
    error: null,
    createdBy: "user:1",
    createdAt: AT,
    finishedAt: AT,
    results: [
      {
        caseId: CASE,
        caseName: "nfl",
        conversationId: CONVERSATION,
        seq: 1,
        outcome: "failed",
        checks: [
          {
            check: { kind: "text", op: "contains", value: "Vikings", caseSensitive: false },
            passed: false,
            reason: 'the answer does not contain "Vikings"; it was "The Packers"',
          },
        ],
        error: null,
        createdAt: AT,
      },
      {
        caseId: null,
        caseName: "meaning",
        conversationId: CONVERSATION,
        seq: 1,
        outcome: "failed",
        checks: [
          {
            check: { kind: "semantic", expected: "The Minnesota Vikings", pass: 3 },
            passed: false,
            reason: "level 2: partly right, below 3",
            semantic: {
              score: 1.8,
              level: 2,
              confidence: 0.7,
              distribution: [0, 0, 0, 0, 0, 0.1, 0.7, 0.2, 0],
            },
          },
        ],
        error: null,
        createdAt: AT,
      },
    ],
  };

  async function evalsHarness(answer: (request: Parameters<ApiClient>[0]) => Response) {
    const calls: Parameters<ApiClient>[0][] = [];
    const h = await harness({}, async (request) => {
      calls.push(request);
      return answer(request);
    });
    const user = await h.signedIn("acme");
    return { ...h, calls, access: { session: user.session, token: user.token } };
  }

  it("reads a prompt's suites, a suite with its cases, its runs, a run's results and its file", async () => {
    const h = await evalsHarness((request) => {
      if (request.path.startsWith("/v1/evals/suites?")) return json(200, { suites: [suite] });
      if (request.path.endsWith("/export")) return new Response("version: 1\n", { status: 200 });
      if (request.path.endsWith("/runs")) {
        const { results, ...summary } = run;
        void results;
        return json(200, { runs: [summary] });
      }
      if (request.path === `/v1/evals/runs/${RUN}`) return json(200, run);
      if (request.path === `/v1/evals/suites/${SUITE}`)
        return json(200, { ...suite, cases: [evalCase] });
      return error(404, "not_found");
    });
    expect(await h.service.evalSuites(h.access, "support/triage")).toEqual([suite]);
    expect(h.calls[0]?.path).toBe("/v1/evals/suites?prompt=support%2Ftriage");
    expect((await h.service.evalSuite(h.access, SUITE))?.cases.map((c) => c.name)).toEqual(["nfl"]);
    expect(await h.service.evalSuite(h.access, "not-a-uuid")).toBeUndefined();
    expect((await h.service.evalRuns(h.access, SUITE))[0]).toMatchObject({ status: "completed" });
    expect((await h.service.evalRun(h.access, RUN))?.results).toHaveLength(2);
    expect(await h.service.evalRun(h.access, CASE)).toBeUndefined();
    expect(await h.service.evalExport(h.access, SUITE)).toBe("version: 1\n");
  });

  it("creates a suite, saves and deletes a case, starts a run, and says why the api refused", async () => {
    const h = await evalsHarness((request) => {
      if (request.method === "POST" && request.path === "/v1/evals/suites") {
        const body = request.body as { name: string };
        return body.name === "taken" ? error(409, "name_taken") : json(201, suite);
      }
      if (request.path.endsWith("/cases") || request.path.startsWith("/v1/evals/cases/")) {
        if (request.method === "DELETE") return new Response(null, { status: 204 });
        return json(request.method === "POST" ? 201 : 200, evalCase);
      }
      if (request.path.endsWith("/runs")) {
        const target = (request.body as { target: { label?: string } }).target;
        return target.label === "nowhere" ? error(404, "not_found") : json(202, { id: RUN });
      }
      return error(500, "internal");
    });
    expect(await h.service.createEvalSuite(h.access, "support", { name: " smoke " })).toEqual({
      ok: true,
      id: SUITE,
    });
    expect(h.calls[0]?.body).toEqual({ prompt: "support", name: "smoke" });
    expect(await h.service.createEvalSuite(h.access, "support", { name: "taken" })).toMatchObject({
      ok: false,
      fields: { name: expect.stringContaining("has this name") },
    });
    expect(await h.service.createEvalSuite(h.access, "support", { name: "" })).toMatchObject({
      ok: false,
      fields: { name: "Name the suite" },
    });

    const body = {
      name: "nfl",
      input: { messages: [{ role: "user", text: "Which NFL team plays in Minnesota?" }] },
      checks: [{ kind: "text", op: "contains", value: "Vikings" }],
      source: { conversationId: CONVERSATION, seq: 1 },
    };
    h.calls.length = 0;
    expect(await h.service.saveEvalCase(h.access, SUITE, undefined, body)).toEqual({
      ok: true,
      id: CASE,
    });
    expect(h.calls[0]).toMatchObject({
      method: "POST",
      path: `/v1/evals/suites/${SUITE}/cases`,
      body: { name: "nfl", source: { conversationId: CONVERSATION, seq: 1 } },
    });
    h.calls.length = 0;
    expect(await h.service.saveEvalCase(h.access, SUITE, CASE, body)).toEqual({
      ok: true,
      id: CASE,
    });
    expect(h.calls[0]).toMatchObject({ method: "PATCH", path: `/v1/evals/cases/${CASE}` });
    expect(h.calls[0]?.body).not.toHaveProperty("source");
    // A case the editor built wrong is refused before any request, naming where.
    h.calls.length = 0;
    expect(
      await h.service.saveEvalCase(h.access, SUITE, undefined, {
        ...body,
        checks: [{ kind: "tool", op: "called" }],
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("checks 0") });
    expect(h.calls).toHaveLength(0);
    expect(await h.service.deleteEvalCase(h.access, CASE)).toEqual({ ok: true });

    expect(await h.service.startEvalRun(h.access, SUITE, { target: "v:2" })).toEqual({
      ok: true,
      id: RUN,
    });
    expect(h.calls.at(-1)?.body).toEqual({ target: { version: 2 } });
    await h.service.startEvalRun(h.access, SUITE, { target: "draft" });
    expect(h.calls.at(-1)?.body).toEqual({ target: { draft: true } });
    expect(await h.service.startEvalRun(h.access, SUITE, { target: "l:nowhere" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("no longer exists"),
    });
    expect(await h.service.startEvalRun(h.access, SUITE, { target: "bogus" })).toMatchObject({
      ok: false,
      fields: { target: "Choose what to run against" },
    });
  });

  it("turns a chat's turn into a case: its history up to the user message, and the turn as its source", async () => {
    const page = {
      conversation: {
        id: CONVERSATION,
        kind: "chat",
        externalUserId: null,
        integrationId: null,
        model: "fake/fake-1",
        reasoning: null,
        system: "You help.",
        title: "hi",
        createdAt: AT,
        updatedAt: AT,
        guardrails: [],
        prompt: { name: "support", version: 2 },
        tools: [],
      },
      messages: [
        {
          seq: 1,
          createdAt: AT,
          message: { role: "user", content: [{ type: "text", text: "hello" }] },
        },
        {
          seq: 2,
          createdAt: AT,
          message: {
            role: "assistant",
            model: "fake/fake-1",
            stopReason: "end",
            content: [{ type: "text", text: "Hi!" }],
          },
        },
        {
          seq: 3,
          createdAt: AT,
          message: { role: "user", content: [{ type: "text", text: "Who plays in Minnesota?" }] },
        },
        {
          seq: 4,
          createdAt: AT,
          message: {
            role: "assistant",
            model: "fake/fake-1",
            stopReason: "end",
            content: [{ type: "text", text: "The Packers." }],
          },
        },
      ],
      nextAfter: null,
      busy: false,
      lastError: null,
    };
    const h = await evalsHarness(() => json(200, page));
    expect(await h.service.caseFromTurn(h.access, CONVERSATION, 3)).toEqual({
      prompt: "support",
      source: { conversationId: CONVERSATION, seq: 3 },
      input: {
        messages: [
          { role: "user", text: "hello" },
          { role: "assistant", text: "Hi!" },
          { role: "user", text: "Who plays in Minnesota?" },
        ],
        variables: {},
      },
    });
    // An answer is not a turn to save; nor is a chat without a prompt.
    expect(await h.service.caseFromTurn(h.access, CONVERSATION, 4)).toBeUndefined();
  });
});
