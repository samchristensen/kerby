// What the Pi adapter knows about chat providers, without loading Pi's clients: the api and the console import this
// (`@kerby/runtime-pi-durable/providers`) to learn which protocol a chat model speaks, so a model the install does not
// offer is refused when a conversation is made (ADR 0029). Only Pi's model data is read, one provider at a time.
// `providers.ts` maps each id to its Pi provider; the type of that map keeps the two equal.
import type { Protocol } from "@kerby/providers";

export const SUPPORTED_PROVIDERS = [
  "anthropic",
  "cerebras",
  "deepseek",
  "fireworks",
  "google",
  "groq",
  "mistral",
  "openai",
  "opencode",
  "openrouter",
  "together",
  "xai",
] as const;

export type SupportedProvider = (typeof SUPPORTED_PROVIDERS)[number];

export const isSupportedProvider = (id: string): id is SupportedProvider =>
  (SUPPORTED_PROVIDERS as readonly string[]).includes(id);

/** Pi's API names to Kerby's protocol families; undefined for one Kerby does not reach. */
export function protocolOfApi(api: string): Protocol | undefined {
  if (api === "openai-completions" || api === "openai-responses") return "openai-chat";
  if (api === "anthropic-messages") return "anthropic";
  if (api === "google-generative-ai") return "google";
  if (api === "mistral-conversations") return "mistral";
  return undefined;
}

type ModelData = Readonly<Record<string, { id: string; api: string }>>;

/** Each provider's model data (JSON, no client code), loaded when first asked about. */
const MODEL_DATA: Record<SupportedProvider, () => Promise<ModelData>> = {
  anthropic: async () =>
    (await import("@earendil-works/pi-ai/providers/anthropic.models")).ANTHROPIC_MODELS,
  cerebras: async () =>
    (await import("@earendil-works/pi-ai/providers/cerebras.models")).CEREBRAS_MODELS,
  deepseek: async () =>
    (await import("@earendil-works/pi-ai/providers/deepseek.models")).DEEPSEEK_MODELS,
  fireworks: async () =>
    (await import("@earendil-works/pi-ai/providers/fireworks.models")).FIREWORKS_MODELS,
  google: async () => (await import("@earendil-works/pi-ai/providers/google.models")).GOOGLE_MODELS,
  groq: async () => (await import("@earendil-works/pi-ai/providers/groq.models")).GROQ_MODELS,
  mistral: async () =>
    (await import("@earendil-works/pi-ai/providers/mistral.models")).MISTRAL_MODELS,
  openai: async () => (await import("@earendil-works/pi-ai/providers/openai.models")).OPENAI_MODELS,
  opencode: async () =>
    (await import("@earendil-works/pi-ai/providers/opencode.models")).OPENCODE_MODELS,
  openrouter: async () =>
    (await import("@earendil-works/pi-ai/providers/openrouter.models")).OPENROUTER_MODELS,
  together: async () =>
    (await import("@earendil-works/pi-ai/providers/together.models")).TOGETHER_MODELS,
  xai: async () => (await import("@earendil-works/pi-ai/providers/xai.models")).XAI_MODELS,
};

/** The protocol a chat model speaks, from Pi's catalog; undefined for a provider or model Pi does not know. */
export async function chatProtocolOf(
  provider: string,
  modelId: string,
): Promise<Protocol | undefined> {
  if (!isSupportedProvider(provider)) return undefined;
  const model = Object.values(await MODEL_DATA[provider]()).find((m) => m.id === modelId);
  return model === undefined ? undefined : protocolOfApi(model.api);
}
