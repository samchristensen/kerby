// A turn through a keyless gateway (ADR 0029), end to end through Pi's real OpenAI chat client: a local stand-in serves
// OpenCode's `openai-chat` protocol, as exe.dev's LLM gateway does, and the run's endpoint carries no credential.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentEvent } from "@kerby/agent";
import { afterEach, describe, expect, it } from "vitest";
import { createPiDurableRuntime, createTenantModels } from "./index.ts";

type Seen = { url: string; authorization: string | undefined; body: { model?: string } };

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** Answers every chat completion with `reply`, streamed as OpenAI's server-sent events. */
async function gateway(reply: string): Promise<{ baseUrl: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({
        url: request.url ?? "",
        authorization: request.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString() || "{}"),
      });
      const chunk = (delta: object, finish: string | null, usage?: object) =>
        `data: ${JSON.stringify({
          id: "gw-1",
          object: "chat.completion.chunk",
          created: 1,
          model: "deepseek-v4.1-flash",
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        chunk({ role: "assistant", content: "" }, null) +
          chunk({ content: reply }, null) +
          chunk({}, "stop", { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }) +
          "data: [DONE]\n\n",
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}

async function run(model: string, baseUrl: string): Promise<AgentEvent[]> {
  const runtime = createPiDurableRuntime({
    models: createTenantModels,
    modelRetry: { maxRetries: 0, baseDelayMs: 1 },
  });
  const events: AgentEvent[] = [];
  for await (const event of runtime.run({
    system: "Be brief.",
    model,
    endpoint: { baseUrls: { "openai-chat": baseUrl }, credential: { type: "none" } },
    history: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [],
    executeTool: async () => {
      throw new Error("no tool expected");
    },
    readBlob: async () => {
      throw new Error("no blob expected");
    },
    signal: new AbortController().signal,
  }))
    events.push(event);
  return events;
}

describe("a keyless gateway", () => {
  it("answers through the gateway's base URL, with no credential of the tenant's", async () => {
    const { baseUrl, seen } = await gateway("Hi there");
    const events = await run("opencode/deepseek-v4.1-flash", baseUrl);
    expect(events.at(-1)).toEqual({ type: "run_end", reason: "done" });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_end",
        message: expect.objectContaining({
          role: "assistant",
          content: [{ type: "text", text: "Hi there" }],
        }),
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      url: "/v1/chat/completions",
      authorization: "Bearer kerby-gateway-credential",
      body: { model: "deepseek-v4.1-flash" },
    });
  });

  it("never sends a model on a protocol the gateway does not serve anywhere", async () => {
    const { baseUrl, seen } = await gateway("unused");
    const events = await run("opencode/claude-sonnet-4-5", baseUrl);
    expect(events.at(-1)).toMatchObject({ type: "run_end", reason: "refused" });
    expect(seen).toEqual([]);
  });
});
