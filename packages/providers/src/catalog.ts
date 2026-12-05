// What Kerby knows about model providers, written once (ADR 0029): who they are, what they are used for, and where each
// wire protocol they speak is reached. Data and its types only: no harness, adapter, database or secret code.

/** What a model is used for. */
export type Use = "chat" | "embeddings" | "judgments";

/**
 * Wire protocols, by family. A base URL is what the protocol's endpoint paths are appended to: `openai-chat`'s
 * `/chat/completions` and `/responses`, `openai-embeddings`' `/embeddings`, `systemone`'s `/v1/systemone`, and the
 * Anthropic, Google and Mistral clients' own paths.
 */
export const PROTOCOLS = [
  "openai-chat",
  "anthropic",
  "google",
  "mistral",
  "openai-embeddings",
  "systemone",
] as const;
export type Protocol = (typeof PROTOCOLS)[number];

/** The protocols that can serve each use. A chat model speaks one of its provider's chat protocols. */
export const USE_PROTOCOLS: Readonly<Record<Use, readonly Protocol[]>> = {
  chat: ["openai-chat", "anthropic", "google", "mistral"],
  embeddings: ["openai-embeddings"],
  judgments: ["systemone"],
};

/** What a provider's model does, in words: `"anthropic" does not run <conversations>`. */
export const USE_WORDS: Readonly<Record<Use, string>> = {
  chat: "conversations",
  embeddings: "embeddings",
  judgments: "judgments",
};

export type BaseUrls = Readonly<Partial<Record<Protocol, string>>>;

export type ProviderEntry = {
  /** The prefix of its model ids: `opencode` in `opencode/deepseek-v4.1-flash`. */
  readonly id: string;
  /** Its name in the console. */
  readonly name: string;
  /** `key`: each run uses the tenant's own key (ADR 0008). `none`: no tenant key; a gateway or the install provides it. */
  readonly auth: "key" | "none";
  readonly uses: readonly Use[];
  /** Where each protocol it speaks is reached. A protocol it has no base URL for is not offered. */
  readonly baseUrls: BaseUrls;
  /** One documented, current embedding model, as a Kerby model id: what the console offers first. */
  readonly suggestedEmbeddingModel?: string;
  /**
   * Answered inside Kerby's own processes by a development stand-in (the fake model): it speaks no protocol and needs
   * no key. Never in production.
   */
  readonly development?: true;
};

/**
 * The built-in providers. Chat base URLs are the ones the harness's own model catalog uses (a test in
 * `runtime-pi-durable` holds them equal); embedding and decision base URLs were confirmed against each provider's docs
 * (2026-11):
 * - openai: https://platform.openai.com/docs/api-reference/embeddings
 * - google: https://ai.google.dev/gemini-api/docs/openai#embeddings (a Gemini API key)
 * - mistral: https://docs.mistral.ai/api/endpoint/embeddings
 * - fireworks: https://docs.fireworks.ai/guides/querying-embeddings-models
 * - openrouter: https://openrouter.ai/docs/api/api-reference/embeddings/create-embeddings
 * - opencode: https://opencode.ai/docs/console/models/ (embeddings and System One with a Console key; OpenCode Go and the
 *   free tier include no embedding models)
 * - typesafe: System One at https://api.typesafe.ai/v1/systemone
 * Together's embeddings run only on dedicated endpoints, so no model id works with a plain key: it is a chat provider.
 */
export const BUILTIN_PROVIDERS: readonly ProviderEntry[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    auth: "key",
    uses: ["chat"],
    baseUrls: { anthropic: "https://api.anthropic.com" },
  },
  {
    id: "cerebras",
    name: "Cerebras",
    auth: "key",
    uses: ["chat"],
    baseUrls: { "openai-chat": "https://api.cerebras.ai/v1" },
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    auth: "key",
    uses: ["chat"],
    baseUrls: { "openai-chat": "https://api.deepseek.com" },
  },
  {
    id: "fireworks",
    name: "Fireworks AI",
    auth: "key",
    uses: ["chat", "embeddings"],
    baseUrls: {
      anthropic: "https://api.fireworks.ai/inference",
      "openai-chat": "https://api.fireworks.ai/inference/v1",
      "openai-embeddings": "https://api.fireworks.ai/inference/v1",
    },
    suggestedEmbeddingModel: "fireworks/nomic-ai/nomic-embed-text-v1.5",
  },
  {
    id: "google",
    name: "Google",
    auth: "key",
    uses: ["chat", "embeddings"],
    baseUrls: {
      google: "https://generativelanguage.googleapis.com/v1beta",
      "openai-embeddings": "https://generativelanguage.googleapis.com/v1beta/openai",
    },
    suggestedEmbeddingModel: "google/gemini-embedding-001",
  },
  {
    id: "groq",
    name: "Groq",
    auth: "key",
    uses: ["chat"],
    baseUrls: { "openai-chat": "https://api.groq.com/openai/v1" },
  },
  {
    id: "mistral",
    name: "Mistral",
    auth: "key",
    uses: ["chat", "embeddings"],
    baseUrls: {
      mistral: "https://api.mistral.ai",
      "openai-embeddings": "https://api.mistral.ai/v1",
    },
    suggestedEmbeddingModel: "mistral/mistral-embed",
  },
  {
    id: "openai",
    name: "OpenAI",
    auth: "key",
    uses: ["chat", "embeddings"],
    baseUrls: {
      "openai-chat": "https://api.openai.com/v1",
      "openai-embeddings": "https://api.openai.com/v1",
    },
    suggestedEmbeddingModel: "openai/text-embedding-3-small",
  },
  {
    id: "opencode",
    name: "OpenCode Models",
    auth: "key",
    uses: ["chat", "embeddings", "judgments"],
    baseUrls: {
      anthropic: "https://opencode.ai/inference",
      google: "https://opencode.ai/inference/v1",
      "openai-chat": "https://opencode.ai/inference/v1",
      "openai-embeddings": "https://opencode.ai/inference/openai/v1",
      systemone: "https://opencode.ai/inference/systemone",
    },
    suggestedEmbeddingModel: "opencode/text-embedding-3-small",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    auth: "key",
    uses: ["chat", "embeddings"],
    baseUrls: {
      anthropic: "https://openrouter.ai/api",
      "openai-chat": "https://openrouter.ai/api/v1",
      "openai-embeddings": "https://openrouter.ai/api/v1",
    },
    suggestedEmbeddingModel: "openrouter/openai/text-embedding-3-small",
  },
  {
    id: "together",
    name: "Together AI",
    auth: "key",
    uses: ["chat"],
    baseUrls: { "openai-chat": "https://api.together.ai/v1" },
  },
  {
    id: "typesafe",
    name: "TypeSafe",
    auth: "key",
    uses: ["judgments"],
    baseUrls: { systemone: "https://api.typesafe.ai" },
  },
  {
    id: "xai",
    name: "xAI",
    auth: "key",
    uses: ["chat"],
    baseUrls: { "openai-chat": "https://api.x.ai/v1" },
  },
];

/** The development fake model and embeddings (`KERBY_FAKE_MODEL=1`, development only): `fake/fake-1`. */
export const FAKE_PROVIDER: ProviderEntry = {
  id: "fake",
  name: "Development fake",
  auth: "none",
  uses: ["chat", "embeddings"],
  baseUrls: {},
  suggestedEmbeddingModel: "fake/fake-embed",
  development: true,
};

/** The providers an install runs with: the built-ins after its overrides, plus the fake in development. By id. */
export type Catalog = ReadonlyMap<string, ProviderEntry>;

export const catalogOf = (entries: readonly ProviderEntry[]): Catalog =>
  new Map(entries.map((entry) => [entry.id, entry]));
