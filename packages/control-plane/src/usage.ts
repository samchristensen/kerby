import type { ControlQueryable } from "@kerby/db";

export type UsageEntry = {
  tenantId: string;
  /** One row per assistant message: the same key twice is the same usage (the worker retries). */
  dedupeKey: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
  costUsd?: number | undefined;
};

/** Record usage once per `dedupeKey`. Returns whether this call inserted the row. */
export async function recordUsage(db: ControlQueryable, entry: UsageEntry): Promise<boolean> {
  const { rowCount } = await db.query(
    `insert into usage (tenant_id, dedupe_key, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (tenant_id, dedupe_key) do nothing`,
    [
      entry.tenantId,
      entry.dedupeKey,
      entry.model,
      entry.inputTokens,
      entry.outputTokens,
      entry.cacheReadTokens ?? 0,
      entry.cacheWriteTokens ?? 0,
      entry.costUsd ?? null,
    ],
  );
  return rowCount === 1;
}

/** One day's usage, as the effect view charts it. */
export type UsageDay = {
  /** `YYYY-MM-DD`, UTC. */
  day: string;
  inputTokens: number;
  outputTokens: number;
  /** Null when no row of the day carried a cost. */
  costUsd: number | null;
};

/**
 * A tenant's usage per day since `since`, of the rows whose dedupe key begins `<head>:` for one of `heads` (a key's
 * first segment names what spent it: `curator`, a conversation id, ...).
 */
export async function readUsageByDay(
  db: ControlQueryable,
  tenantId: string,
  filter: { since: Date; heads: readonly string[] },
): Promise<UsageDay[]> {
  if (filter.heads.length === 0) return [];
  const { rows } = await db.query<{
    day: string;
    input_tokens: string;
    output_tokens: string;
    cost_usd: string | null;
  }>(
    `select to_char(date_trunc('day', at at time zone 'UTC'), 'YYYY-MM-DD') as day,
            sum(input_tokens) as input_tokens, sum(output_tokens) as output_tokens, sum(cost_usd) as cost_usd
       from usage
      where tenant_id = $1 and at >= $2 and split_part(dedupe_key, ':', 1) = any($3::text[])
      group by 1
      order by 1`,
    [tenantId, filter.since, filter.heads],
  );
  return rows.map((row) => ({
    day: row.day,
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
  }));
}
