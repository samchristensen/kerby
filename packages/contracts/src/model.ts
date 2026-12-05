// Kerby model ids and tenants' own model keys (bring your own key). A model id is `<provider>/<modelId>`; the
// provider says whose key a run uses. Which providers exist, and what each needs, is the provider catalog's business
// (`@kerby/providers`, ADR 0029), which parses model ids.
import { z } from "zod";

const PROVIDER = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const ModelProviderSchema = z
  .string()
  .regex(PROVIDER, "a provider id is lower-case letters, digits and hyphens, up to 40 characters");

/** Printable ASCII without spaces: every provider's keys are, and anything else is a header-injection risk. */
export const PutModelKeyRequestSchema = z.object({
  apiKey: z
    .string()
    .min(8)
    .max(4096)
    .regex(/^[\x21-\x7e]+$/, "an API key is printable ASCII without spaces"),
});

/** What the API says about a stored key: which provider and when. The key itself is never returned. */
const ModelKeySchema = z.object({
  provider: ModelProviderSchema,
  createdAt: z.iso.datetime(),
});

export const ListModelKeysResponseSchema = z.object({ keys: z.array(ModelKeySchema) });
export type ListModelKeysResponse = z.infer<typeof ListModelKeysResponseSchema>;

/** How hard the model reasons before it answers (ADR 0027); `off` is the same as none. */
export const ReasoningLevelSchema = z.enum(["off", "low", "medium", "high"]);
export type ReasoningLevel = z.infer<typeof ReasoningLevelSchema>;
