// Evals in the console (ADR 0027): a chat prompt's suites and cases, runs against the draft or a version, and results
// that say why a check failed. Everything goes through the api's `/v1/evals` routes with the person's session token,
// like Studio; the case editor builds the case in the browser and the api parses it, as the draft editor does a draft.
import {
  CreateEvalCaseRequestSchema,
  CreateEvalSuiteRequestSchema,
  type EvalCaseInput,
  EvalRunWithResultsSchema,
  EvalSuiteSchema,
  EvalSuiteWithCasesSchema,
  PromptLabelSchema,
} from "@kerby/contracts";
import { z } from "zod";
import type {
  ChatAccess,
  ConsoleDeps,
  ConsoleService,
  EvalCaseDraft,
  FormFailure,
  FormInput,
} from "../types/index.ts";
import { apiError, apiFault } from "./api.ts";
import { createChats } from "./chats.ts";
import { parseForm, refuse } from "./forms.ts";

const isId = (id: string) => z.uuid().safeParse(id).success;

const SuiteForm = z.object({
  name: z.string().trim().min(1, "name the suite").max(100, "at most 100 characters"),
});

/** `draft`, `v:<number>` or `l:<label>`, as the run form's select sends it. */
const RunForm = z.object({
  target: z.string().transform((value, issue) => {
    if (value === "draft") return { draft: true as const };
    const version = /^v:(\d+)$/.exec(value)?.[1];
    if (version) return { version: Number(version) };
    const label = PromptLabelSchema.safeParse(value.replace(/^l:/, ""));
    if (value.startsWith("l:") && label.success) return { label: label.data };
    issue.addIssue({ code: "custom", message: "choose what to run against" });
    return z.NEVER;
  }),
});

const RunsSchema = z.object({ runs: z.array(EvalRunWithResultsSchema.omit({ results: true })) });
const SuitesSchema = z.object({ suites: z.array(EvalSuiteSchema) });
const CreatedSchema = z.object({ id: z.uuid() });

/** What the person is told when the api refuses an eval request; a fault on our side is thrown. */
async function refusal(response: Response): Promise<FormFailure> {
  const { code, message } = await apiError(response);
  switch (code) {
    case "name_taken":
      return {
        ok: false,
        fields: { name: "Another suite of this prompt, or case of this suite, has this name." },
      };
    case "not_found":
      return refuse("This suite, case or version no longer exists. Reload the page.");
    case "invalid_request":
    case "invalid_model":
    case "invalid_variables":
    case "eval_limit":
    case "case_too_large":
    case "storage_quota_exceeded":
    case "wrong_kind":
    case "invalid_file":
      return refuse(message ?? "The request was refused.");
    case "rate_limited":
      return refuse("Too many requests. Try again in a moment.");
  }
  throw apiFault("eval", response.status, code);
}

type Evals = Pick<
  ConsoleService,
  | "evalSuites"
  | "evalSuite"
  | "evalRuns"
  | "evalRun"
  | "evalExport"
  | "createEvalSuite"
  | "deleteEvalSuite"
  | "saveEvalCase"
  | "deleteEvalCase"
  | "startEvalRun"
  | "caseFromTurn"
>;

export function createEvals(deps: ConsoleDeps): Evals {
  const { api } = deps;
  const chats = createChats(deps);

  /** A read: the response, or undefined for "not found"; anything else that is not success throws. */
  async function read(access: ChatAccess, path: string): Promise<Response | undefined> {
    const response = await api({ method: "GET", path, token: access.token });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`the api refused an eval read: ${response.status}`);
    return response;
  }

  return {
    async evalSuites(access, prompt) {
      const response = await read(access, `/v1/evals/suites?${new URLSearchParams({ prompt })}`);
      return response ? SuitesSchema.parse(await response.json()).suites : [];
    },

    async evalSuite(access, id) {
      if (!isId(id)) return undefined;
      const response = await read(access, `/v1/evals/suites/${id}`);
      return response ? EvalSuiteWithCasesSchema.parse(await response.json()) : undefined;
    },

    async evalRuns(access, suiteId) {
      if (!isId(suiteId)) return [];
      const response = await read(access, `/v1/evals/suites/${suiteId}/runs`);
      return response ? RunsSchema.parse(await response.json()).runs : [];
    },

    async evalRun(access, id) {
      if (!isId(id)) return undefined;
      const response = await read(access, `/v1/evals/runs/${id}`);
      return response ? EvalRunWithResultsSchema.parse(await response.json()) : undefined;
    },

    async evalExport(access, suiteId) {
      if (!isId(suiteId)) return undefined;
      const response = await read(access, `/v1/evals/suites/${suiteId}/export`);
      return response ? response.text() : undefined;
    },

    async createEvalSuite(access, prompt, form) {
      const parsed = parseForm(SuiteForm, form);
      if (!parsed.ok) return parsed;
      const body = CreateEvalSuiteRequestSchema.safeParse({ prompt, name: parsed.data.name });
      if (!body.success) return { ok: false, fields: { name: "Choose a shorter name." } };
      const response = await api({
        method: "POST",
        path: "/v1/evals/suites",
        token: access.token,
        body: body.data,
      });
      if (!response.ok) return refusal(response);
      return { ok: true, id: EvalSuiteSchema.parse(await response.json()).id };
    },

    async deleteEvalSuite(access, id) {
      if (!isId(id)) return refuse("This suite no longer exists. Reload the page.");
      const response = await api({
        method: "DELETE",
        path: `/v1/evals/suites/${id}`,
        token: access.token,
      });
      if (!response.ok && response.status !== 404) return refusal(response);
      return { ok: true };
    },

    async saveEvalCase(access, suiteId, caseId, draft) {
      // The editor built it in the browser: parse it here, and name the first problem in the form's words.
      const parsed = CreateEvalCaseRequestSchema.safeParse(draft);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue?.path.map(String).join(" ") ?? "";
        return refuse(
          `The case is not valid${where ? ` at ${where}` : ""}: ${issue?.message ?? "check it"}.`,
        );
      }
      if (!isId(suiteId) || (caseId !== undefined && !isId(caseId))) {
        return refuse("This suite or case no longer exists. Reload the page.");
      }
      const { source, ...body } = parsed.data;
      const response =
        caseId === undefined
          ? await api({
              method: "POST",
              path: `/v1/evals/suites/${suiteId}/cases`,
              token: access.token,
              body: { ...body, ...(source ? { source } : {}) },
            })
          : await api({
              method: "PATCH",
              path: `/v1/evals/cases/${caseId}`,
              token: access.token,
              body,
            });
      if (!response.ok) return refusal(response);
      return { ok: true, id: CreatedSchema.parse(await response.json()).id };
    },

    async deleteEvalCase(access, id) {
      if (!isId(id)) return refuse("This case no longer exists. Reload the page.");
      const response = await api({
        method: "DELETE",
        path: `/v1/evals/cases/${id}`,
        token: access.token,
      });
      if (!response.ok && response.status !== 404) return refusal(response);
      return { ok: true };
    },

    async startEvalRun(access, suiteId, form: FormInput) {
      const parsed = parseForm(RunForm, form);
      if (!parsed.ok) return parsed;
      if (!isId(suiteId)) return refuse("This suite no longer exists. Reload the page.");
      const response = await api({
        method: "POST",
        path: `/v1/evals/suites/${suiteId}/runs`,
        token: access.token,
        body: { target: parsed.data.target },
      });
      if (!response.ok) return refusal(response);
      return { ok: true, id: CreatedSchema.parse(await response.json()).id };
    },

    async caseFromTurn(access, conversationId, seq): Promise<EvalCaseDraft | undefined> {
      const chat = await chats.chat(access, conversationId);
      if (!chat?.prompt) return undefined;
      const turn = chat.messages.find((stored) => stored.seq === seq);
      if (turn?.message.role !== "user") return undefined;
      // The turn's history as a case holds it: the text of each user message and each answer, up to the turn's message.
      const messages: EvalCaseInput["messages"] = [];
      for (const stored of chat.messages) {
        if (stored.seq > seq) break;
        const { message } = stored;
        if (message.role === "tool") continue;
        const text = message.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("")
          .trim();
        if (text !== "") messages.push({ role: message.role, text });
      }
      if (messages.at(-1)?.role !== "user") return undefined;
      return {
        prompt: chat.prompt.name,
        source: { conversationId, seq },
        input: { messages, variables: {} },
      };
    },
  };
}
