import type { Use } from "@kerby/providers";
import type { ApiDeps } from "../types/index.ts";

/** A model id the api refuses: malformed, the wrong kind of provider, not offered here, or no key stored for it. */
export class InvalidModelError extends Error {
  override name = "InvalidModelError";
}

/**
 * `model` must be one the tenant may use for `use` (ADR 0029). Checked here and not only in the worker, where the same
 * request would be refused later; a worker still checks, for a key removed in between.
 */
export async function assertModel(
  deps: ApiDeps,
  tenantId: string,
  model: string,
  use: Use,
): Promise<void> {
  const checked = await deps.models.check(tenantId, model, use);
  if (!checked.ok) throw new InvalidModelError(checked.message);
}
