// What a tenant stores, against `limits.storageBytes`: the blob index (message bodies and other objects), the prompt
// bodies, drafts and versions (ADR 0017), and eval cases (ADR 0027, `packages/evals`). The one count message posts,
// prompt writes and case writes check.
import type { TenantQueryable } from "@kerby/db";

/** The tenant's stored bytes would pass its storage quota. */
export class StorageQuotaExceededError extends Error {
  override name = "StorageQuotaExceededError";
}

/**
 * Bytes the tenant stores: its blob index, leaving out `exceptBlobId` (an object just written), plus its prompt bodies
 * and its eval cases.
 */
export async function storedBytes(db: TenantQueryable, exceptBlobId?: string): Promise<number> {
  // The eval tables are another package's, applied after this one's: a tenant one migration behind has none yet, and
  // a statement naming a missing table fails whichever branch it would take, so ask first.
  const { rows: tables } = await db.query<{ evals: boolean }>(
    "select to_regclass('eval_cases') is not null as evals",
  );
  const evals = tables[0]?.evals ? "+ (select coalesce(sum(bytes), 0) from eval_cases)" : "";
  const { rows } = await db.query<{ bytes: string }>(
    `select ((select coalesce(sum(size), 0) from blobs where id is distinct from $1)
           + (select coalesce(sum(draft_bytes), 0) from prompts)
           + (select coalesce(sum(bytes), 0) from prompt_versions)
           ${evals})::text as bytes`,
    [exceptBlobId ?? null],
  );
  return Number(rows[0]?.bytes ?? 0);
}
