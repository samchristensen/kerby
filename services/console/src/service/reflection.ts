// The reflection loop in the console (ADR 0028): what each turn saw and decided, each reflection's rounds with the
// curator, a lesson's timeline and measurements, the tool proposals and the reflection settings. All of it is read
// from the api with the person's session token; the console keeps no state of its own about it.
import {
  ConversationExperienceResponseSchema,
  EvalRunWithResultsSchema,
  ExperienceSettingsSchema,
  LessonSchema,
  ListCurationRoundsResponseSchema,
  ListLessonEventsResponseSchema,
  ListLessonReflectionsResponseSchema,
  ListReflectionOverridesResponseSchema,
  ListToolProposalsResponseSchema,
  ReasoningLevelSchema,
} from "@kerby/contracts";
import { z } from "zod";
import type { ChatAccess, ConsoleDeps, ConsoleService, FormFailure } from "../types/index.ts";
import { apiError, apiFault } from "./api.ts";
import { parseForm, refuse } from "./forms.ts";

type Reflection = Pick<
  ConsoleService,
  | "turnExperience"
  | "curationRounds"
  | "lessonHistory"
  | "decideRevision"
  | "measureLesson"
  | "toolProposals"
  | "reflectionSettings"
  | "saveReflectionSettings"
  | "setReflectionOverride"
  | "clearReflectionOverride"
>;

const RunsSchema = z.object({ runs: z.array(EvalRunWithResultsSchema.omit({ results: true })) });

/** A rate typed as a percent, 0 to 100. */
const Percent = z.coerce
  .number({ error: "a number from 0 to 100" })
  .min(0, "at least 0")
  .max(100, "at most 100")
  .transform((value) => value / 100);

/** An empty model or reasoning field means "the conversation's own" (null). */
const Optional = <S extends z.ZodType>(schema: S) =>
  z.preprocess((value) => (value === "" || value === undefined ? null : value), schema.nullable());

const SettingsForm = z.object({
  reflectionEnabled: z.preprocess((value) => value === "on" || value === "true", z.boolean()),
  approval: z.enum(["human", "auto"]),
  failedCheckRate: Percent,
  signalRate: Percent,
  passedRate: Percent,
  minSimilarity: z.coerce
    .number({ error: "a number from -1 to 1" })
    .min(-1, "at least -1")
    .max(1, "at most 1"),
  reflectorModel: Optional(z.string().trim().min(1).max(200)),
  reflectorReasoning: Optional(ReasoningLevelSchema),
  curatorModel: Optional(z.string().trim().min(1).max(200)),
  curatorReasoning: Optional(ReasoningLevelSchema),
});

const OverrideForm = z.object({
  prompt: z.string().trim().min(1, "name a chat prompt").max(200),
  failedCheckRate: Percent,
  signalRate: Percent,
  passedRate: Percent,
});

/** What the person is told when the api refuses one of these; a fault on our side is thrown. */
async function refusal(response: Response): Promise<FormFailure> {
  const { code, message } = await apiError(response);
  switch (code) {
    case "invalid_request":
    case "invalid_model":
      return refuse(message ?? "The request was refused.");
    case "lesson_state":
      return refuse(message ?? "This lesson changed since the page loaded. Reload it.");
    case "not_found":
      return refuse(message ?? "It no longer exists. Reload the page.");
    case "rate_limited":
      return refuse("Too many requests. Try again in a moment.");
  }
  throw apiFault("reflection", response.status, code);
}

export function createReflection(deps: ConsoleDeps): Reflection {
  const { api } = deps;

  /**
   * A read whose 404 is "nothing there", and whose 403 too: the loop's record needs scope `admin`, and a person without
   * it still reads their chats. Any other failure is a fault.
   */
  async function read(access: ChatAccess, path: string): Promise<Response | undefined> {
    const response = await api({ method: "GET", path, token: access.token });
    if (response.status === 404 || response.status === 403) return undefined;
    if (!response.ok) {
      throw apiFault("reflection", response.status, (await apiError(response)).code);
    }
    return response;
  }

  return {
    async turnExperience(access, conversationId) {
      const response = await read(
        access,
        `/v1/experience/conversations/${encodeURIComponent(conversationId)}/turns`,
      );
      return response
        ? ConversationExperienceResponseSchema.parse(await response.json()).turns
        : [];
    },

    async curationRounds(access, conversationId) {
      const response = await read(
        access,
        `/v1/experience/conversations/${encodeURIComponent(conversationId)}/rounds`,
      );
      return response ? ListCurationRoundsResponseSchema.parse(await response.json()).rounds : [];
    },

    async lessonHistory(access, id) {
      const base = `/v1/experience/lessons/${encodeURIComponent(id)}`;
      const [events, reflections, runs] = await Promise.all([
        read(access, `${base}/events`),
        read(access, `${base}/reflections`),
        read(access, `${base}/runs`),
      ]);
      if (!events || !reflections || !runs) return undefined;
      return {
        events: ListLessonEventsResponseSchema.parse(await events.json()).events,
        reflections: ListLessonReflectionsResponseSchema.parse(await reflections.json())
          .reflections,
        runs: RunsSchema.parse(await runs.json()).runs,
      };
    },

    async decideRevision(access, id, revision, accept) {
      const response = await api({
        method: "POST",
        path: `/v1/experience/lessons/${encodeURIComponent(id)}/revisions/${revision}/${accept ? "accept" : "reject"}`,
        token: access.token,
      });
      if (!response.ok) return refusal(response);
      return { ok: true, lesson: LessonSchema.parse(await response.json()) };
    },

    async measureLesson(access, id) {
      const response = await api({
        method: "POST",
        path: `/v1/experience/lessons/${encodeURIComponent(id)}/measure`,
        token: access.token,
      });
      if (!response.ok) return refusal(response);
      const body = z.object({ id: z.uuid() }).safeParse(await response.json());
      if (!body.success) throw new Error("the api answered a measuring run with no id");
      return { ok: true, runId: body.data.id };
    },

    async toolProposals(access) {
      const response = await read(access, "/v1/experience/tool-proposals");
      return response ? ListToolProposalsResponseSchema.parse(await response.json()).proposals : [];
    },

    async reflectionSettings(access) {
      const [settings, overrides] = await Promise.all([
        read(access, "/v1/experience/settings"),
        read(access, "/v1/experience/reflection-overrides"),
      ]);
      if (!settings || !overrides) throw new Error("the api has no experience settings");
      return {
        settings: ExperienceSettingsSchema.parse(await settings.json()),
        overrides: ListReflectionOverridesResponseSchema.parse(await overrides.json()).overrides,
      };
    },

    async saveReflectionSettings(access, form) {
      const parsed = parseForm(SettingsForm, form);
      if (!parsed.ok) return parsed;
      const response = await api({
        method: "PUT",
        path: "/v1/experience/settings",
        token: access.token,
        body: parsed.data,
      });
      if (!response.ok) return refusal(response);
      return { ok: true, settings: ExperienceSettingsSchema.parse(await response.json()) };
    },

    async setReflectionOverride(access, form) {
      const parsed = parseForm(OverrideForm, form);
      if (!parsed.ok) return parsed;
      const { prompt, ...rates } = parsed.data;
      const response = await api({
        method: "PUT",
        path: `/v1/experience/reflection-overrides/${encodeURIComponent(prompt)}`,
        token: access.token,
        body: rates,
      });
      if (response.status === 404)
        return { ok: false, fields: { prompt: "No chat prompt by that name." } };
      if (!response.ok) return refusal(response);
      return { ok: true };
    },

    async clearReflectionOverride(access, prompt) {
      const response = await api({
        method: "DELETE",
        path: `/v1/experience/reflection-overrides/${encodeURIComponent(prompt)}`,
        token: access.token,
      });
      if (response.status === 404) return { ok: true };
      if (!response.ok) return refusal(response);
      return { ok: true };
    },
  };
}
