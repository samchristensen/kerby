// The experience library's review loop (ADR 0026, Plan 0008 E3): proposals, the live library and retired lessons.
// Everything goes through the api with the person's session token, like Studio; the console holds no lesson. The
// edit form runs the same specificity lint as accept, before the api is called, so a rejected edit costs no request.
import {
  ExperienceAblationSchema,
  ExperienceEffectSchema,
  ExperienceProbeSchema,
  LessonComponentSchema,
  LessonKindSchema,
  LessonLintProblemSchema,
  LessonSchema,
  LessonScopeSchema,
  ListLessonsResponseSchema,
  MAX_LESSON_CUE,
  MAX_LESSON_TEXT,
  RejectLessonReasonSchema,
  UpdateLessonRequestSchema,
} from "@kerby/contracts";
import { lintLesson } from "@kerby/experience";
import { z } from "zod";
import type {
  ChatAccess,
  ConsoleDeps,
  ConsoleService,
  FormFailure,
  MemoryLessonQuery,
  MemoryLessonView,
  MemoryListView,
} from "../types/index.ts";
import { apiError, apiFault } from "./api.ts";
import { parseForm, refuse } from "./forms.ts";

const EditForm = z.object({
  cue: z
    .string()
    .trim()
    .min(1, "the cue cannot be empty")
    .max(MAX_LESSON_CUE, `at most ${MAX_LESSON_CUE} characters`),
  lesson: z
    .string()
    .trim()
    .min(1, "the lesson cannot be empty")
    .max(MAX_LESSON_TEXT, `at most ${MAX_LESSON_TEXT} characters`),
  kind: LessonKindSchema,
  component: LessonComponentSchema,
  scope: LessonScopeSchema,
});

const RejectForm = z.object({ reason: RejectLessonReasonSchema });

/** The api's refusal, with an accept-time lint's problems when it has them (Plan 0008 E3). */
const ErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    problems: z.array(LessonLintProblemSchema).optional(),
  }),
});

/** `GET /v1/experience/reflections/:id`'s shapes; the api writes them (Plan 0008 E2–E3). */
const ReflectionSchema = z.discriminatedUnion("status", [
  z.object({
    id: z.string(),
    conversationId: z.uuid(),
    seq: z.number().int().positive(),
    createdAt: z.iso.datetime(),
    status: z.enum(["pending", "running"]),
  }),
  z.object({
    id: z.string(),
    conversationId: z.uuid(),
    seq: z.number().int().positive(),
    createdAt: z.iso.datetime(),
    status: z.literal("completed"),
    outcome: z.enum(["recorded", "declined", "nothing_proposed", "failed", "error"]),
    reflectionConversationId: z.uuid().nullable(),
    lessonId: z.uuid().nullable(),
  }),
  z.object({
    id: z.string(),
    conversationId: z.uuid(),
    seq: z.number().int().positive(),
    createdAt: z.iso.datetime(),
    status: z.literal("failed"),
    error: z.string(),
  }),
]);

type Memory = Pick<
  ConsoleService,
  | "lessons"
  | "proposals"
  | "lessonCounts"
  | "lesson"
  | "editLesson"
  | "acceptLesson"
  | "rejectLesson"
  | "retireLesson"
  | "reflect"
  | "reflection"
  | "experienceEffect"
  | "probeLesson"
  | "probe"
  | "ablateLesson"
  | "ablation"
>;

/** What the person is told when the api refuses a review action; a fault on our side is thrown. */
async function refusal(response: Response): Promise<FormFailure> {
  const body = ErrorBody.safeParse(await response.json().catch(() => null));
  const code = body.data?.error.code;
  const message = body.data?.error.message;
  switch (code) {
    case "lesson_lint": {
      const known = body.data?.error.problems?.find((problem) => problem.existingLessonId);
      return {
        ...refuse(message ?? "The lesson did not pass the specificity check."),
        ...(known?.existingLessonId === undefined
          ? {}
          : { existingLessonId: known.existingLessonId }),
        ...(known?.similarity === undefined ? {} : { similarity: known.similarity }),
      };
    }
    case "invalid_request":
      return refuse(message ?? "The request was refused.");
    case "lesson_state":
      return refuse(message ?? "This lesson changed since the page loaded. Reload it.");
    case "lesson_limit":
      return refuse(message ?? "The library is full.");
    case "not_found":
      return refuse("This lesson or turn no longer exists. Reload the page.");
    case "conversation_busy":
      return refuse(message ?? "This conversation is running a turn; try again when it finishes.");
    case "rate_limited":
      return refuse("Too many requests. Try again in a moment.");
  }
  throw apiFault("memory", response.status, code);
}

function queryString(query: MemoryLessonQuery): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === "") continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

export function createMemory(deps: ConsoleDeps): Memory {
  const { api } = deps;

  async function readLesson(access: ChatAccess, id: string): Promise<MemoryLessonView | undefined> {
    const response = await api({
      method: "GET",
      path: `/v1/experience/lessons/${encodeURIComponent(id)}`,
      token: access.token,
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw apiFault("memory", response.status, (await apiError(response)).code);
    return LessonSchema.parse(await response.json());
  }

  async function list(access: ChatAccess, query: MemoryLessonQuery = {}): Promise<MemoryListView> {
    const response = await api({
      method: "GET",
      path: `/v1/experience/lessons${queryString(query)}`,
      token: access.token,
    });
    if (!response.ok) throw apiFault("memory", response.status, (await apiError(response)).code);
    return ListLessonsResponseSchema.parse(await response.json());
  }

  /** A mutating call that answers the lesson it changed. */
  async function changed(
    access: ChatAccess,
    path: string,
    method: "POST" | "PATCH",
    body?: unknown,
  ): Promise<{ ok: true; lesson: MemoryLessonView } | FormFailure> {
    const response = await api({
      method,
      path,
      token: access.token,
      ...(body === undefined ? {} : { body }),
    });
    if (!response.ok) return refusal(response);
    return { ok: true, lesson: LessonSchema.parse(await response.json()) };
  }

  return {
    lessons: list,

    async proposals(access) {
      return (await list(access, { status: "proposed" })).lessons;
    },

    async lessonCounts(access) {
      return (await list(access, { limit: 1 })).counts;
    },

    lesson: readLesson,

    async editLesson(access, id, form) {
      const parsed = parseForm(EditForm, form);
      if (!parsed.ok) return parsed;
      // The same lint accept runs, minus the nearest-live check: that needs an embedding, which only a worker can
      // make. The api runs it again on accept.
      const problems = lintLesson({
        cue: parsed.data.cue,
        lesson: parsed.data.lesson,
        component: parsed.data.component,
        scope: parsed.data.scope,
      });
      if (problems.length > 0) {
        const fields: Record<string, string> = {};
        for (const problem of problems) fields[problem.field] ??= problem.message;
        return { ok: false, fields };
      }
      return changed(
        access,
        `/v1/experience/lessons/${encodeURIComponent(id)}`,
        "PATCH",
        UpdateLessonRequestSchema.parse(parsed.data),
      );
    },

    async acceptLesson(access, id) {
      return changed(access, `/v1/experience/lessons/${encodeURIComponent(id)}/accept`, "POST");
    },

    async rejectLesson(access, id, form) {
      const parsed = parseForm(RejectForm, form);
      if (!parsed.ok) return parsed;
      return changed(
        access,
        `/v1/experience/lessons/${encodeURIComponent(id)}/reject`,
        "POST",
        parsed.data,
      );
    },

    async retireLesson(access, id) {
      return changed(access, `/v1/experience/lessons/${encodeURIComponent(id)}/retire`, "POST");
    },

    async reflect(access, conversationId, seq) {
      const response = await api({
        method: "POST",
        path: "/v1/experience/reflect",
        token: access.token,
        body: { conversationId, seq },
      });
      if (!response.ok) return refusal(response);
      const body = z.object({ id: z.string() }).safeParse(await response.json());
      if (!body.success) throw new Error("the api answered a reflection with no id");
      return { ok: true, id: body.data.id };
    },

    async reflection(access, id) {
      const response = await api({
        method: "GET",
        path: `/v1/experience/reflections/${encodeURIComponent(id)}`,
        token: access.token,
      });
      if (response.status === 404) return undefined;
      if (!response.ok) throw apiFault("memory", response.status, (await apiError(response)).code);
      const parsed = ReflectionSchema.safeParse(await response.json());
      if (!parsed.success)
        throw new Error("the api answered a reflection in a shape it does not publish");
      return parsed.data;
    },

    async experienceEffect(access) {
      const response = await api({
        method: "GET",
        path: "/v1/experience/effect",
        token: access.token,
      });
      if (!response.ok) throw apiFault("memory", response.status, (await apiError(response)).code);
      return ExperienceEffectSchema.parse(await response.json());
    },

    async probeLesson(access, lessonId, conversationId, seq) {
      const response = await api({
        method: "POST",
        path: `/v1/experience/lessons/${encodeURIComponent(lessonId)}/probe`,
        token: access.token,
        body: { conversationId, seq },
      });
      if (!response.ok) return refusal(response);
      const body = z.object({ id: z.string() }).safeParse(await response.json());
      if (!body.success) throw new Error("the api answered a probe with no id");
      return { ok: true, id: body.data.id };
    },

    async probe(access, id) {
      const response = await api({
        method: "GET",
        path: `/v1/experience/probes/${encodeURIComponent(id)}`,
        token: access.token,
      });
      if (response.status === 404) return undefined;
      if (!response.ok) throw apiFault("memory", response.status, (await apiError(response)).code);
      const parsed = ExperienceProbeSchema.safeParse(await response.json());
      if (!parsed.success)
        throw new Error("the api answered a probe in a shape it does not publish");
      return parsed.data;
    },

    async ablateLesson(access, lessonId, conversationIds) {
      const response = await api({
        method: "POST",
        path: `/v1/experience/lessons/${encodeURIComponent(lessonId)}/ablation`,
        token: access.token,
        body: { conversationIds },
      });
      if (!response.ok) return refusal(response);
      const body = z.object({ id: z.string() }).safeParse(await response.json());
      if (!body.success) throw new Error("the api answered an ablation with no id");
      return { ok: true, id: body.data.id };
    },

    async ablation(access, id) {
      const response = await api({
        method: "GET",
        path: `/v1/experience/ablations/${encodeURIComponent(id)}`,
        token: access.token,
      });
      if (response.status === 404) return undefined;
      if (!response.ok) throw apiFault("memory", response.status, (await apiError(response)).code);
      const parsed = ExperienceAblationSchema.safeParse(await response.json());
      if (!parsed.success)
        throw new Error("the api answered an ablation in a shape it does not publish");
      return parsed.data;
    },
  };
}
