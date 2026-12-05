import { type Credential, createModels, type Models, type Provider } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { cerebrasProvider } from "@earendil-works/pi-ai/providers/cerebras";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { groqProvider } from "@earendil-works/pi-ai/providers/groq";
import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { opencodeProvider } from "@earendil-works/pi-ai/providers/opencode";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { togetherProvider } from "@earendil-works/pi-ai/providers/together";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import type { ModelEndpoint } from "@kerby/providers";
import { isSupportedProvider, protocolOfApi, type SupportedProvider } from "./provider-ids.ts";

type AnyProvider = Provider;

// Providers a tenant can bring a plain API key for. Cloud-account providers (Bedrock, Vertex, Azure) and OAuth
// logins are left out on purpose: their credentials are not one string, and a tenant's cloud identity is not
// something to hold. Adding a provider is its id in `provider-ids.ts` and one line here; the type keeps them equal.
export const PROVIDERS: Record<SupportedProvider, () => AnyProvider> = {
  anthropic: anthropicProvider,
  cerebras: cerebrasProvider,
  deepseek: deepseekProvider,
  fireworks: fireworksProvider,
  google: googleProvider,
  groq: groqProvider,
  mistral: mistralProvider,
  openai: openaiProvider,
  opencode: opencodeProvider,
  openrouter: openrouterProvider,
  together: togetherProvider,
  xai: xaiProvider,
};

/** A placeholder Pi's clients send where the endpoint needs no credential: the gateway adds its own. */
const NO_CREDENTIAL = "kerby-gateway-credential";

/**
 * Models for one run: a single provider, reached where `endpoint` says, with its credential. Each model moves to the
 * base URL of its protocol; one whose protocol the endpoint does not offer is left out, so it can never reach the
 * provider's own address. The credential lives in this object only; nothing is shared between runs or tenants.
 * `undefined` for a provider this adapter does not know, or without an endpoint.
 */
export function createTenantModels(
  provider: string,
  endpoint: ModelEndpoint | undefined,
): Models | undefined {
  const factory = isSupportedProvider(provider) ? PROVIDERS[provider] : undefined;
  if (!factory || !endpoint) return undefined;
  const upstream = factory();
  const moved = <M extends { api: string; baseUrl: string }>(models: readonly M[]): M[] =>
    models.flatMap((model) => {
      const protocol = protocolOfApi(model.api);
      const baseUrl = protocol === undefined ? undefined : endpoint.baseUrls[protocol];
      return baseUrl === undefined ? [] : [{ ...model, baseUrl }];
    });
  // Both catalogs a provider may have move, so no lookup can reach a model at its own address.
  const { getAllModels, ...rest } = upstream;
  const instance: AnyProvider = {
    ...rest,
    getModels: () => moved(upstream.getModels()),
    ...(getAllModels ? { getAllModels: () => moved(getAllModels.call(upstream)) } : {}),
  };
  const key = endpoint.credential.type === "api_key" ? endpoint.credential.key : NO_CREDENTIAL;
  const credentials = new Map<string, Credential>([[instance.id, { type: "api_key", key }]]);
  const models = createModels({
    credentials: {
      read: async (providerId) => credentials.get(providerId),
      list: async () => [...credentials].map(([providerId, c]) => ({ providerId, type: c.type })),
      async modify(providerId, fn) {
        const next = await fn(credentials.get(providerId));
        if (next) credentials.set(providerId, next);
        return credentials.get(providerId);
      },
      delete: async (providerId) => void credentials.delete(providerId),
    },
  });
  models.setProvider(instance);
  return models;
}
