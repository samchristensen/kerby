import type { TenantContext } from "@kerby/db";
import type { TaskHandlers } from "@kerby/durable";
import { withTenant } from "@kerby/observability";
import { runEval, runEvalCase } from "../service/evals.ts";
import { runEmbedLesson, runExperiencePreview } from "../service/experience.ts";
import { runIndexBackfill, runIndexConversation, runSearchTask } from "../service/indexing.ts";
import { runJudgmentTask } from "../service/judgments.ts";
import { runAblateLesson, runProbeLesson } from "../service/probe.ts";
import { runReflection } from "../service/reflection.ts";
import type { WorkerQueue } from "../service/scheduler.ts";
import { syncToolServer } from "../service/tool-sync.ts";
import { runTurn } from "../service/turn.ts";
import type { WorkerDeps } from "../types/index.ts";

/** The Absurd task handlers for one tenant, every lane's. Every log line inside a task carries that tenant's id. */
export function createHandlers(
  deps: WorkerDeps,
): (ctx: TenantContext) => TaskHandlers<WorkerQueue> {
  return (ctx) => ({
    "run-turn": (params, run) => withTenant(ctx.tenantId, () => runTurn(deps, ctx, params, run)),
    "run-judgment": (params, run) =>
      withTenant(ctx.tenantId, () => runJudgmentTask(deps, ctx, params, run)),
    "index-conversation": (params, run) =>
      withTenant(ctx.tenantId, () => runIndexConversation(deps, ctx, params, run)),
    "index-backfill": (params, run) =>
      withTenant(ctx.tenantId, () => runIndexBackfill(deps, ctx, params, run)),
    "run-search": (params, run) =>
      withTenant(ctx.tenantId, () => runSearchTask(deps, ctx, params, run)),
    "preview-experience": (params, run) =>
      withTenant(ctx.tenantId, () => runExperiencePreview(deps, ctx, params, run)),
    "embed-lesson": (params, run) =>
      withTenant(ctx.tenantId, () => runEmbedLesson(deps, ctx, params, run)),
    "sync-tool-server": (params, run) =>
      withTenant(ctx.tenantId, () => syncToolServer(deps, ctx, params, run)),
    "reflect-conversation": (params, run) =>
      withTenant(ctx.tenantId, () => runReflection(deps, ctx, params, run)),
    "probe-lesson": (params, run) =>
      withTenant(ctx.tenantId, () => runProbeLesson(deps, ctx, params, run)),
    "ablate-lesson": (params, run) =>
      withTenant(ctx.tenantId, () => runAblateLesson(deps, ctx, params, run)),
    "run-eval": (params, run) => withTenant(ctx.tenantId, () => runEval(deps, ctx, params, run)),
    "run-eval-case": (params, run) =>
      withTenant(ctx.tenantId, () => runEvalCase(deps, ctx, params, run)),
  });
}
