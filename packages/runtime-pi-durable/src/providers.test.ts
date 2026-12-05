import { BUILTIN_PROVIDERS, type ModelEndpoint } from "@kerby/providers";
import { describe, expect, it } from "vitest";
import { chatProtocolOf, protocolOfApi, SUPPORTED_PROVIDERS } from "./provider-ids.ts";
import { createTenantModels, PROVIDERS } from "./providers.ts";

const KEY: ModelEndpoint["credential"] = { type: "api_key", key: "sk-test-0123" };
const builtin = (id: string) => {
  const entry = BUILTIN_PROVIDERS.find((candidate) => candidate.id === id);
  if (!entry) throw new Error(`no built-in provider ${id}`);
  return entry;
};

describe("supported providers", () => {
  it("the Pi-free id list (what the api checks) equals the provider map (what a run uses)", () => {
    expect([...SUPPORTED_PROVIDERS].sort()).toEqual(Object.keys(PROVIDERS).sort());
    for (const id of SUPPORTED_PROVIDERS)
      expect(
        createTenantModels(id, { baseUrls: builtin(id).baseUrls, credential: KEY }),
      ).toBeDefined();
    expect(createTenantModels("nope", { baseUrls: {}, credential: KEY })).toBeUndefined();
  });

  it("every catalog chat provider is Pi's, and every Pi model sits at a catalog base URL of its protocol", () => {
    const chat = BUILTIN_PROVIDERS.filter((entry) => entry.uses.includes("chat"));
    expect(chat.map((entry) => entry.id).sort()).toEqual([...SUPPORTED_PROVIDERS].sort());
    for (const id of SUPPORTED_PROVIDERS) {
      for (const model of PROVIDERS[id]().getModels()) {
        const protocol = protocolOfApi(model.api);
        expect(protocol, `${id}/${model.id} speaks ${model.api}`).toBeDefined();
        if (protocol)
          expect(model.baseUrl, `${id}/${model.id}`).toBe(builtin(id).baseUrls[protocol]);
      }
    }
  });
});

describe("the endpoint", () => {
  const baseUrls = (endpoint: ModelEndpoint) =>
    new Set(
      createTenantModels("opencode", endpoint)
        ?.getModels("opencode")
        .map((m) => m.baseUrl),
    );

  it("moves each model to its protocol's base URL and leaves out the protocols not offered", () => {
    expect(baseUrls({ baseUrls: builtin("opencode").baseUrls, credential: KEY })).toEqual(
      new Set(["https://opencode.ai/inference", "https://opencode.ai/inference/v1"]),
    );
    const gateway = { "openai-chat": "https://gateway.test/opencode/v1" };
    expect(baseUrls({ baseUrls: gateway, credential: { type: "none" } })).toEqual(
      new Set(["https://gateway.test/opencode/v1"]),
    );
    const models = createTenantModels("opencode", {
      baseUrls: gateway,
      credential: { type: "none" },
    });
    expect(models?.getModel("opencode", "deepseek-v4.1-flash")).toBeDefined();
    expect(models?.getModel("opencode", "claude-sonnet-4-5")).toBeUndefined();
  });

  it("knows a chat model's protocol from Pi's data alone", async () => {
    expect(await chatProtocolOf("opencode", "deepseek-v4.1-flash")).toBe("openai-chat");
    expect(await chatProtocolOf("opencode", "claude-sonnet-4-5")).toBe("anthropic");
    expect(await chatProtocolOf("opencode", "no-such-model")).toBeUndefined();
    expect(await chatProtocolOf("nope", "x")).toBeUndefined();
  });
});
