// Model access (ADR 0029): the only place that reasons about providers. The rest of Kerby asks whether a tenant may use
// a model for something (`check`), and in the worker what a call to it needs (`open`); it never reads a key, decides
// that a provider is keyless, or picks a base URL. The database and the secrets are injected, so this stays pure.
import {
  type BaseUrls,
  type Catalog,
  PROTOCOLS,
  type Protocol,
  type ProviderEntry,
  USE_PROTOCOLS,
  USE_WORDS,
  type Use,
} from "./catalog.ts";

/** What a call is authenticated with. More kinds (a cloud identity, an OAuth token) are added here, not at call sites. */
type Credential = { type: "api_key"; key: string } | { type: "none" };

/** Where and how an adapter reaches a model: the base URL of each protocol it may use, and the credential. */
export type ModelEndpoint = { baseUrls: BaseUrls; credential: Credential };

type RefusalCode =
  | "malformed"
  | "unknown_provider"
  | "wrong_use"
  | "protocol_not_offered"
  | "no_key";

/** Why a tenant may not use a model for a use, in words a person can act on. */
type Refusal = { ok: false; code: RefusalCode; message: string };

type Checked = { ok: true; provider: ProviderEntry; modelId: string };

/** What a call to a model needs, for one run only. */
type Grant = {
  ok: true;
  provider: ProviderEntry;
  modelId: string;
  endpoint: ModelEndpoint;
  /** Removes any secret the credential holds from text bound for an error, a stream, a log or a stored record. */
  scrub(text: string): string;
};

export type ModelAccessOptions = {
  catalog: Catalog;
  /** Whether the tenant stores a key for a provider. */
  hasKey(tenantId: string, provider: string): Promise<boolean>;
  /**
   * The tenant's key for a provider, opened (the worker only). Absent where keys cannot be opened (the development fake
   * model's worker): every provider that needs a key is then refused.
   */
  openKey?: (tenantId: string, provider: string) => Promise<string | undefined>;
  /**
   * The protocol a chat model speaks, from the harness's model catalog; undefined when it does not know the model.
   * Absent: a chat model is allowed when its provider offers any chat protocol, and the harness refuses the rest.
   */
  chatProtocol?: (provider: string, modelId: string) => Promise<Protocol | undefined>;
};

export type ModelAccess = {
  readonly catalog: Catalog;
  /** Providers a tenant may store a key for (auth `key`), in catalog order. */
  keyProviders(): ProviderEntry[];
  /** Whether `provider` serves `use` here: it is one of its uses, and it offers a protocol for it. */
  offers(provider: ProviderEntry, use: Use): boolean;
  /** Providers that serve `use` here, in catalog order. */
  providersFor(use: Use): ProviderEntry[];
  /** Whether `model` names a provider that serves `use`. Neither protocol nor key: for what a draft declares. */
  serves(model: string, use: Use): Checked | Refusal;
  /** `serves`, and the provider offers the protocol the model needs here. No key is looked at. */
  supports(model: string, use: Use): Promise<Checked | Refusal>;
  /** `supports`, and the tenant holds a key where one is needed. */
  check(tenantId: string, model: string, use: Use): Promise<Checked | Refusal>;
  /** `check`, and the endpoint and credential a call needs. */
  open(tenantId: string, model: string, use: Use): Promise<Grant | Refusal>;
};

/** `anthropic/claude-x` -> `{ provider: "anthropic", modelId: "claude-x" }`; undefined when it has no provider. */
function split(model: string): { provider: string; modelId: string } | undefined {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return undefined;
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

const PROTOCOL_NAMES: Readonly<Record<Protocol, string>> = {
  "openai-chat": "OpenAI chat",
  anthropic: "Anthropic Messages",
  google: "Google Gemini",
  mistral: "Mistral",
  "openai-embeddings": "OpenAI embeddings",
  systemone: "System One",
};

export function createModelAccess(options: ModelAccessOptions): ModelAccess {
  const { catalog } = options;
  const entries = [...catalog.values()];
  const offers = (entry: ProviderEntry, use: Use) =>
    entry.uses.includes(use) &&
    (entry.development === true ||
      USE_PROTOCOLS[use].some((protocol) => entry.baseUrls[protocol] !== undefined));
  const providersFor = (use: Use) => entries.filter((entry) => offers(entry, use));

  function serves(model: string, use: Use): Checked | Refusal {
    const parsed = split(model);
    if (!parsed)
      return {
        ok: false,
        code: "malformed",
        message: `model "${model}" must look like <provider>/<modelId>`,
      };
    const { provider: id, modelId } = parsed;
    const provider = catalog.get(id);
    const serving = providersFor(use).map((entry) => entry.id);
    if (!provider)
      return {
        ok: false,
        code: "unknown_provider",
        message: `unknown model provider "${id}"; ${USE_WORDS[use]} run on ${serving.join(", ")}`,
      };
    if (!provider.uses.includes(use))
      return {
        ok: false,
        code: "wrong_use",
        message: `"${id}" does not run ${USE_WORDS[use]}; use one of ${serving.join(", ")}`,
      };
    return { ok: true, provider, modelId };
  }

  async function supports(model: string, use: Use): Promise<Checked | Refusal> {
    const served = serves(model, use);
    if (!served.ok || served.provider.development) return served;
    const { provider, modelId } = served;
    const id = provider.id;
    // The protocol this use needs: a chat model's own when the harness knows it, else any of the use's.
    const known = use === "chat" ? await options.chatProtocol?.(id, modelId) : undefined;
    const needed = known ? [known] : USE_PROTOCOLS[use];
    if (!needed.some((protocol) => provider.baseUrls[protocol] !== undefined)) {
      const offered = PROTOCOLS.filter((protocol) => provider.baseUrls[protocol] !== undefined);
      const what = known
        ? `"${model}" speaks the ${PROTOCOL_NAMES[known]} API`
        : `${USE_WORDS[use]} need the ${needed.map((p) => PROTOCOL_NAMES[p]).join(" or ")} API`;
      return {
        ok: false,
        code: "protocol_not_offered",
        message: `${what}, which this install does not offer for "${id}" (it offers ${offered.map((p) => PROTOCOL_NAMES[p]).join(", ") || "none"})`,
      };
    }
    return { ok: true, provider, modelId };
  }

  const noKey = (id: string): Refusal => ({
    ok: false,
    code: "no_key",
    message: `no model key for provider "${id}": PUT /v1/model-keys/${id} first`,
  });

  return {
    catalog,
    keyProviders: () => entries.filter((entry) => entry.auth === "key"),
    offers,
    providersFor,
    serves,
    supports,

    async check(tenantId, model, use) {
      const supported = await supports(model, use);
      if (!supported.ok || supported.provider.auth === "none") return supported;
      const id = supported.provider.id;
      return (await options.hasKey(tenantId, id)) ? supported : noKey(id);
    },

    async open(tenantId, model, use) {
      const supported = await supports(model, use);
      if (!supported.ok) return supported;
      const { provider, modelId } = supported;
      const baseUrls = provider.baseUrls;
      if (provider.auth === "none")
        return {
          ok: true,
          provider,
          modelId,
          endpoint: { baseUrls, credential: { type: "none" } },
          scrub: (text) => text,
        };
      const key = options.openKey ? await options.openKey(tenantId, provider.id) : undefined;
      if (!key) return noKey(provider.id);
      return {
        ok: true,
        provider,
        modelId,
        endpoint: { baseUrls, credential: { type: "api_key", key } },
        scrub: (text) => text.replaceAll(key, "[redacted]"),
      };
    },
  };
}
