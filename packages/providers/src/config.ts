// The catalog an install runs with: the built-ins, changed by its `PROVIDERS` setting (ADR 0029). Only the install
// sets it; no tenant request reaches here.
import { z } from "zod";
import {
  BUILTIN_PROVIDERS,
  type Catalog,
  catalogOf,
  FAKE_PROVIDER,
  PROTOCOLS,
  type ProviderEntry,
} from "./catalog.ts";

const BaseUrlSchema = z.url({ protocol: /^https?$/ }).transform((url) => url.replace(/\/+$/, ""));

const OverrideSchema = z.strictObject({
  /** `none`: a gateway adds the credential, so no tenant key is needed or sent. Default `key`. */
  auth: z.enum(["key", "none"]).optional(),
  /**
   * Base URLs by protocol. Under `key` they replace the built-in ones they name; under `none` they are all the
   * provider is reached by, so a protocol left out is not offered (it would reach the real provider with no key).
   */
  baseUrls: z.partialRecord(z.enum(PROTOCOLS), BaseUrlSchema).optional(),
});

const OverridesSchema = z.record(z.string(), OverrideSchema);

export type ProviderOverrides = z.output<typeof OverridesSchema>;

class ProviderConfigError extends Error {
  override name = "ProviderConfigError";
}

/** `PROVIDERS` as JSON, checked against the built-ins: an unknown provider or protocol, or a bad URL, fails startup. */
export function parseProviderOverrides(json: string | undefined): ProviderOverrides {
  if (json === undefined || json.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new ProviderConfigError(
      'PROVIDERS is not JSON. Fix: give an object such as {"opencode": {"baseUrls": {"openai-chat": "https://gateway.example/v1"}}}.',
    );
  }
  const parsed = OverridesSchema.safeParse(value);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (issue) => `  ${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`,
    );
    throw new ProviderConfigError(
      `PROVIDERS is invalid (protocols: ${PROTOCOLS.join(", ")}):\n${lines.join("\n")}`,
    );
  }
  const known = BUILTIN_PROVIDERS.map((entry) => entry.id);
  for (const [id, override] of Object.entries(parsed.data)) {
    if (!known.includes(id))
      throw new ProviderConfigError(
        `PROVIDERS names "${id}", which is not a built-in provider. Fix: use one of ${known.join(", ")}.`,
      );
    if (override.auth === "none" && Object.keys(override.baseUrls ?? {}).length === 0)
      throw new ProviderConfigError(
        `PROVIDERS gives "${id}" auth "none" and no baseUrls. Fix: name the gateway's base URL for each protocol it serves.`,
      );
  }
  return parsed.data;
}

function applyOverride(entry: ProviderEntry, override: ProviderOverrides[string]): ProviderEntry {
  const auth = override.auth ?? entry.auth;
  const baseUrls =
    auth === "none" ? { ...override.baseUrls } : { ...entry.baseUrls, ...override.baseUrls };
  return { ...entry, auth, baseUrls };
}

/**
 * The `PROVIDERS` setting in a service's config schema: JSON, parsed and checked when the config loads, so a mistake
 * fails startup with the config error.
 */
export const ProvidersSettingSchema = z
  .string()
  .optional()
  .transform((json, ctx) => {
    try {
      return parseProviderOverrides(json);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
      return z.NEVER;
    }
  });

/** A setting this version no longer reads: set, it fails startup saying what replaced it (ADR 0029). */
export const removedSetting = (replacement: string) =>
  z.never({ error: `was removed (ADR 0029): ${replacement}` }).optional();

/** The built-ins after `overrides`, plus the fake provider when the development fake model runs. */
export function catalogInForce(
  options: { overrides?: ProviderOverrides; fake?: boolean } = {},
): Catalog {
  const overrides = options.overrides ?? {};
  const entries = BUILTIN_PROVIDERS.map((entry) => {
    const override = overrides[entry.id];
    return override ? applyOverride(entry, override) : entry;
  });
  return catalogOf(options.fake ? [...entries, FAKE_PROVIDER] : entries);
}
