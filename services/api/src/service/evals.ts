// Evals over HTTP (ADR 0027): suites of test cases next to a chat prompt, their YAML file, runs against a version, a
// label or the draft, and the grader setting. Every change is audited by id only: a case's text is the tenant's words.
// A run resolves its target here, once, and stores the prompt body it resolved to, so every case renders the same text.
import {
  type ChatPromptBody,
  type CreateEvalCaseRequest,
  type CreateEvalSuiteRequest,
  DEFAULT_JUDGMENT_MODEL,
  type EvalCase,
  type EvalImportResult,
  type EvalRun,
  type EvalRunWithResults,
  type EvalSettings,
  type EvalSuite,
  type EvalSuiteWithCases,
  type EvalTarget,
  parseModelId,
  type StartEvalRunRequest,
  type UpdateEvalCaseRequest,
  type UpdateEvalSettingsRequest,
} from "@kerby/contracts";
import { audit, hasModelKey, hintTenantWork } from "@kerby/control-plane";
import type { TenantContext } from "@kerby/db";
import { spawnInTx } from "@kerby/durable";
import {
  createCase,
  createSuite,
  deleteCase,
  deleteSuite,
  EvalNotFoundError,
  exportSuite,
  getCase,
  getRun,
  getSuite,
  importSuite,
  insertRunInTx,
  listRuns,
  listSuites,
  readEvalSettings,
  renameSuite,
  suiteFromYaml,
  suiteToYaml,
  updateCase,
  updateEvalSettings,
} from "@kerby/evals";
import { errorFields, log } from "@kerby/observability";
import { getPrompt, getPromptVersion, PromptKindError, PromptNotFoundError } from "@kerby/prompts";
import type { ApiDeps, Principal } from "../types/index.ts";
import { assertJudgmentModel, InvalidModelError } from "./models.ts";

const quotaOf = (deps: ApiDeps, principal: Principal) => ({
  storageBytes: principal.limits.storageBytes ?? deps.settings.defaultStorageBytes,
});

async function audited(
  deps: ApiDeps,
  principal: Principal,
  action: string,
  detail: Record<string, string | number | null>,
): Promise<void> {
  await audit(deps.control, {
    tenantId: principal.tenantId,
    actor: principal.actor,
    action,
    detail,
  });
}

/** A suite belongs to a chat prompt the tenant has: an unknown name is a 404, a decision model a 400. */
async function assertChatPrompt(ctx: TenantContext, name: string): Promise<void> {
  const stored = await getPrompt(ctx.db, name);
  if (!stored) throw new PromptNotFoundError("no prompt by that name");
  if (stored.prompt.kind !== "chat")
    throw new PromptKindError("this is a decision model: evals test chat prompts");
}

export async function listEvalSuites(
  ctx: TenantContext,
  prompt: string | undefined,
): Promise<{ suites: EvalSuite[] }> {
  return { suites: await listSuites(ctx.db, prompt) };
}

export async function createEvalSuite(
  deps: ApiDeps,
  principal: Principal,
  ctx: TenantContext,
  request: CreateEvalSuiteRequest,
): Promise<EvalSuite> {
  await assertChatPrompt(ctx, request.prompt);
  const suite = await createSuite(ctx.db, request);
  await audited(deps, principal, "eval.suite.create", { suiteId: suite.id });
  return suite;
}

export async function getEvalSuite(ctx: TenantContext, id: string): Promise<EvalSuiteWithCases> {
  const suite = await getSuite(ctx.db, id);
  if (!suite) throw new EvalNotFoundError("suite not found");
  return suite;
}

export async function renameEvalSuite(
  deps: ApiDeps,
  principal: Principal,
  ctx: TenantContext,
  id: string,
  name: string,
): Promise<EvalSuite> {
  const suite = await renameSuite(ctx.db, id, name);
  await audited(deps, principal, "eval.suite.rename", { suiteId: id });
  return suite;
}

export async function deleteEvalSuite(
  deps: ApiDeps,
  principal: Principal,
  ctx: TenantContext,
  id: string,
): Promise<void> {
  await deleteSuite(ctx.db, id);
  await audited(deps, principal, "eval.suite.delete", { suiteId: id });
}

export async function createEvalCase(
  deps: ApiDeps,
  principal: Principal,
  ctx: TenantContext,
  suiteId: string,
  request: CreateEvalCaseRequest,
): Promise<EvalCase> {
  const made = await createCase(ctx.db, suiteId, request, quotaOf(deps, principal));
  await audited(deps, principal, "eval.case.create", { suiteId, caseId: made.id });
  return made;
}

export async function updateEvalCase(
  deps: ApiDeps,
  principal: Principal,
  ctx: TenantContext,
  id: string,
  patch: UpdateEvalCaseRequest,
): Promise<EvalCase> {
  const updated = await updateCase(ctx.db, id, patch, quotaOf(deps, principal));
  await audited(deps, principal, "eval.case.update", { caseId: id });
  return updated;
}

export async function deleteEvalCase(
  deps: ApiDeps,
  principal: Principal,
  ctx: TenantContext,
  id: string,
): Promise<void> {
  const existing = await getCase(ctx.db, id);
  await deleteCase(ctx.db, id);
  await audited(deps, principal, "eval.case.delete", {
    caseId: id,
    suiteId: existing?.suiteId ?? null,
  });
}

/** `GET /v1/evals/suites/:id/export`: the suite as its YAML file. */
export async function exportEvalSuite(ctx: TenantContext, id: string): Promise<string> {
  const file = await exportSuite(ctx.db, id);
  if (!file) throw new EvalNotFoundError("suite not found");
  return suiteToYaml(file);
}

/** `POST /v1/evals/suites/import`: make the file's suite hold exactly its cases, by name, in one transaction. */
export async function importEvalSuite(
  deps: ApiDeps,
  principal: Principal,
  ctx: TenantContext,
  text: string,
): Promise<EvalImportResult> {
  const file = suiteFromYaml(text);
  await assertChatPrompt(ctx, file.prompt);
  const result = await importSuite(ctx.db, file, quotaOf(deps, principal));
  await audited(deps, principal, "eval.suite.import", {
    suiteId: result.suite.id,
    added: result.added.length,
    changed: result.changed.length,
    removed: result.removed.length,
  });
  return result;
}

/** The target a run asked for, resolved now: a version (or a label's), or the draft at its current revision. */
async function resolveTarget(
  ctx: TenantContext,
  prompt: string,
  request: StartEvalRunRequest,
): Promise<{ target: EvalTarget; body: ChatPromptBody }> {
  const asChat = (body: { kind: string }): ChatPromptBody => {
    if (body.kind !== "chat")
      throw new PromptKindError("this is a decision model: evals test chat prompts");
    return body as ChatPromptBody;
  };
  if ("draft" in request.target) {
    const stored = await getPrompt(ctx.db, prompt);
    if (!stored) throw new PromptNotFoundError("no prompt by that name");
    return {
      target: { name: prompt, draft: stored.prompt.draftRevision },
      body: asChat(stored.prompt.draft),
    };
  }
  const selector = "version" in request.target ? request.target.version : request.target.label;
  const version = await getPromptVersion(ctx.db, prompt, selector);
  if (!version) throw new PromptNotFoundError("no such version or label of the suite's prompt");
  return { target: { name: prompt, version: version.version }, body: asChat(version.body) };
}

/** The chat model a run's cases use must run conversations and have a key, or every case would fail the same way. */
async function assertChatModel(deps: ApiDeps, tenantId: string, model: string): Promise<void> {
  const parsed = parseModelId(model);
  if (!parsed) throw new InvalidModelError(`model "${model}" must look like <provider>/<modelId>`);
  // As `createConversation` decides: a provider that only runs judgments answers no chat.
  if (
    deps.settings.judgmentProviders.includes(parsed.provider) &&
    !deps.settings.modelProviders.includes(parsed.provider)
  )
    throw new InvalidModelError(`"${parsed.provider}" runs judgments, not conversations`);
  if (
    !deps.settings.keylessProviders.includes(parsed.provider) &&
    !(await hasModelKey(deps.control, tenantId, parsed.provider))
  )
    throw new InvalidModelError(
      `no model key for provider "${parsed.provider}": PUT /v1/model-keys/${parsed.provider} first`,
    );
}

/**
 * `POST /v1/evals/suites/:id/runs`: resolve the target, check the models it needs (the chat model, and the grader of
 * each semantic check) have keys, and start the run: 202 `{ id }`. A refusal here is a 400 for the whole run, not an
 * error in every case.
 */
export async function startEvalRun(
  deps: ApiDeps,
  principal: Principal,
  ctx: TenantContext,
  suiteId: string,
  request: StartEvalRunRequest,
): Promise<{ id: string }> {
  const suite = await getSuite(ctx.db, suiteId);
  if (!suite) throw new EvalNotFoundError("suite not found");
  const resolved = await resolveTarget(ctx, suite.prompt, request);
  const model = resolved.body.model ?? deps.settings.defaultModel;
  if (!model)
    throw new InvalidModelError(
      "the prompt names no model and the deployment has no default: give the prompt one",
    );
  await assertChatModel(deps, principal.tenantId, model);
  const settings = await readEvalSettings(ctx.db, DEFAULT_JUDGMENT_MODEL);
  const graders = new Set(
    suite.cases.flatMap((evalCase) =>
      evalCase.checks.flatMap((check) =>
        check.kind === "semantic" ? [check.model ?? settings.graderModel] : [],
      ),
    ),
  );
  for (const grader of graders) await assertJudgmentModel(deps, principal.tenantId, grader);
  const run = await ctx.db.transaction(async (tx) => {
    const made = await insertRunInTx(tx, {
      suiteId,
      target: resolved.target,
      body: { ...resolved.body, model },
      createdBy: principal.actor,
      storageBytes: quotaOf(deps, principal).storageBytes,
    });
    await spawnInTx(tx, "run-eval", { runId: made.id }, { idempotencyKey: `eval:${made.id}` });
    return made;
  });
  await audited(deps, principal, "eval.run.start", { suiteId, runId: run.id });
  await hintTenantWork(deps.control, ctx.tenantId).catch((error: unknown) => {
    log(
      "warn",
      "could not hint workers; the full sweep will find the eval run",
      errorFields(error),
    );
  });
  return { id: run.id };
}

export async function getEvalRun(ctx: TenantContext, id: string): Promise<EvalRunWithResults> {
  const run = await getRun(ctx.db, id);
  if (!run) throw new EvalNotFoundError("run not found");
  return run;
}

export async function listEvalRuns(
  ctx: TenantContext,
  suiteId: string,
): Promise<{ runs: EvalRun[] }> {
  if (!(await getSuite(ctx.db, suiteId))) throw new EvalNotFoundError("suite not found");
  return { runs: await listRuns(ctx.db, suiteId) };
}

export async function getEvalSettings(ctx: TenantContext): Promise<EvalSettings> {
  return readEvalSettings(ctx.db, DEFAULT_JUDGMENT_MODEL);
}

/** `PUT /v1/evals/settings`: the grader must be a judgment model the tenant holds a key for. */
export async function putEvalSettings(
  deps: ApiDeps,
  principal: Principal,
  ctx: TenantContext,
  request: UpdateEvalSettingsRequest,
): Promise<EvalSettings> {
  await assertJudgmentModel(deps, principal.tenantId, request.graderModel);
  const settings = await updateEvalSettings(ctx.db, request, DEFAULT_JUDGMENT_MODEL);
  await audited(deps, principal, "eval.settings.put", { graderModel: request.graderModel });
  return settings;
}
