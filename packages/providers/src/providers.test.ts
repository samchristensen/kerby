import { describe, expect, it } from "vitest";
import { createModelAccess, type ModelAccessOptions } from "./access.ts";
import { BUILTIN_PROVIDERS } from "./catalog.ts";
import { catalogInForce, parseProviderOverrides } from "./config.ts";

const GATEWAY = "https://gateway.test/opencode/v1";
const gateway = catalogInForce({
  overrides: parseProviderOverrides(
    JSON.stringify({
      opencode: {
        auth: "none",
        baseUrls: { "openai-chat": GATEWAY, "openai-embeddings": GATEWAY },
      },
    }),
  ),
});

const access = (options: Partial<ModelAccessOptions> = {}) =>
  createModelAccess({
    catalog: catalogInForce(),
    hasKey: async (_tenant, provider) => provider === "anthropic",
    openKey: async (_tenant, provider) => (provider === "anthropic" ? "sk-ant-secret" : undefined),
    ...options,
  });

describe("PROVIDERS", () => {
  it("is optional, and without it the catalog is the built-ins", () => {
    expect(parseProviderOverrides(undefined)).toEqual({});
    expect(parseProviderOverrides(" ")).toEqual({});
    expect([...catalogInForce().values()]).toEqual(BUILTIN_PROVIDERS);
    expect(catalogInForce({ fake: true }).get("fake")?.development).toBe(true);
  });

  it("moves one provider's base URLs and nothing else", () => {
    const moved = catalogInForce({
      overrides: parseProviderOverrides(
        '{"typesafe": {"baseUrls": {"systemone": "http://stand-in.test:9000/"}}}',
      ),
    });
    expect(moved.get("typesafe")).toMatchObject({
      auth: "key",
      baseUrls: { systemone: "http://stand-in.test:9000" },
    });
    expect(moved.get("opencode")).toEqual(catalogInForce().get("opencode"));
  });

  it("under auth none, offers only the protocols it names", () => {
    expect(gateway.get("opencode")).toMatchObject({
      auth: "none",
      baseUrls: { "openai-chat": GATEWAY, "openai-embeddings": GATEWAY },
    });
    expect(gateway.get("opencode")?.baseUrls.anthropic).toBeUndefined();
    expect(gateway.get("opencode")?.baseUrls.systemone).toBeUndefined();
  });

  it("fails loudly, naming what is wrong", () => {
    expect(() => parseProviderOverrides("{")).toThrow(/PROVIDERS is not JSON/);
    expect(() => parseProviderOverrides('{"acme": {}}')).toThrow(/"acme", which is not a built-in/);
    expect(() =>
      parseProviderOverrides('{"openai": {"baseUrls": {"smtp": "https://x.test"}}}'),
    ).toThrow(/openai\.baseUrls: Unrecognized key: "smtp"/);
    expect(() =>
      parseProviderOverrides('{"openai": {"baseUrls": {"openai-chat": "ftp://x.test"}}}'),
    ).toThrow(/PROVIDERS is invalid/);
    expect(() => parseProviderOverrides('{"openai": {"auth": "none"}}')).toThrow(/no baseUrls/);
    expect(() => parseProviderOverrides('{"openai": {"region": "eu"}}')).toThrow(
      /PROVIDERS is invalid/,
    );
  });
});

describe("model access", () => {
  it("refuses with a code and a reason a person can act on", async () => {
    const models = access();
    expect(await models.check("t", "claude", "chat")).toMatchObject({ code: "malformed" });
    expect(await models.check("t", "acme/x", "chat")).toMatchObject({
      code: "unknown_provider",
      message: expect.stringContaining('unknown model provider "acme"'),
    });
    expect(await models.check("t", "typesafe/jev-latest", "chat")).toMatchObject({
      code: "wrong_use",
      message: expect.stringMatching(
        /^"typesafe" does not run conversations; use one of anthropic,/,
      ),
    });
    expect(await models.check("t", "openai/gpt-5", "chat")).toMatchObject({
      code: "no_key",
      message: 'no model key for provider "openai": PUT /v1/model-keys/openai first',
    });
    expect(await models.check("t", "anthropic/claude-x", "chat")).toMatchObject({ ok: true });
  });

  it("opens a key for one call, with a scrub that removes it", async () => {
    const grant = await access().open("t", "anthropic/claude-x", "chat");
    if (!grant.ok) throw new Error(grant.message);
    expect(grant.endpoint).toEqual({
      baseUrls: { anthropic: "https://api.anthropic.com" },
      credential: { type: "api_key", key: "sk-ant-secret" },
    });
    expect(grant.scrub("bad key sk-ant-secret")).toBe("bad key [redacted]");
    expect(await access().open("t", "openai/gpt-5", "chat")).toMatchObject({ code: "no_key" });
  });

  it("refuses every key provider where keys cannot be opened", async () => {
    const { openKey: _openKey, ...options } = {
      catalog: catalogInForce({ fake: true }),
      hasKey: async () => true,
      openKey: undefined,
    };
    const models = createModelAccess(options);
    expect(await models.open("t", "anthropic/claude-x", "chat")).toMatchObject({ code: "no_key" });
    expect(await models.open("t", "fake/fake-1", "chat")).toMatchObject({
      ok: true,
      endpoint: { credential: { type: "none" } },
    });
  });

  it("behind a keyless gateway needs no key and refuses what the gateway does not serve", async () => {
    const models = access({
      catalog: gateway,
      hasKey: async () => false,
      chatProtocol: async (_provider, modelId) =>
        modelId.startsWith("claude") ? "anthropic" : "openai-chat",
    });
    const chat = await models.open("t", "opencode/deepseek-v4.1-flash", "chat");
    expect(chat).toMatchObject({
      ok: true,
      endpoint: { baseUrls: { "openai-chat": GATEWAY }, credential: { type: "none" } },
    });
    expect(await models.check("t", "opencode/text-embedding-3-small", "embeddings")).toMatchObject({
      ok: true,
    });
    expect(await models.check("t", "opencode/claude-sonnet-5", "chat")).toMatchObject({
      code: "protocol_not_offered",
      message: expect.stringContaining(
        '"opencode/claude-sonnet-5" speaks the Anthropic Messages API, which this install does not offer for "opencode"',
      ),
    });
    expect(await models.check("t", "opencode/jev-1.14", "judgments")).toMatchObject({
      code: "protocol_not_offered",
    });
    expect(models.keyProviders().map((entry) => entry.id)).not.toContain("opencode");
    expect(models.providersFor("judgments").map((entry) => entry.id)).toEqual(["typesafe"]);
  });
});
