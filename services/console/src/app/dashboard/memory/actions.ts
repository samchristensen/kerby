"use server";
// The experience library's actions (ADR 0026, Plan 0008 E3): edit a lesson, accept, reject or retire it, and ask for
// one chat turn to be reflected on. Every one goes through the console service and the api with the person's token.
import type { ExperienceAblation, ExperienceProbe } from "@kerby/contracts";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { FormFailure, MemoryLessonView, ReflectionView } from "../../../types/index.ts";
import { consoleService } from "../../_lib/console.ts";
import { requireChatAccess } from "../../_lib/session.ts";

/** A refused form also returns what was typed: React clears an uncontrolled form once its action completes. */
export type MemoryFormState =
  | (FormFailure & { values: Record<string, string> })
  | { ok: true; lesson: MemoryLessonView }
  | undefined;

type ActionState = { ok: true } | FormFailure | undefined;

const EDIT_FIELDS = ["cue", "lesson", "kind", "component", "scope"] as const;

const typed = (form: Record<string, FormDataEntryValue>) =>
  Object.fromEntries(EDIT_FIELDS.map((name) => [name, String(form[name] ?? "")]));

const refresh = (id: string) => {
  revalidatePath("/dashboard/memory", "layout");
  revalidatePath(`/dashboard/memory/${id}`);
};

export async function editLessonAction(
  id: string,
  _previous: MemoryFormState,
  formData: FormData,
): Promise<MemoryFormState> {
  const access = await requireChatAccess();
  const form = Object.fromEntries(formData);
  const result = await consoleService().editLesson(access, id, form);
  if (!result.ok) return { ...result, values: typed(form) };
  refresh(id);
  return { ok: true, lesson: result.lesson };
}

export async function acceptLessonAction(id: string): Promise<ActionState> {
  const access = await requireChatAccess();
  const result = await consoleService().acceptLesson(access, id);
  if (!result.ok) return result;
  refresh(id);
  return { ok: true };
}

export async function rejectLessonAction(
  id: string,
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const access = await requireChatAccess();
  const form = Object.fromEntries(formData);
  const result = await consoleService().rejectLesson(access, id, form);
  if (!result.ok) return result;
  revalidatePath("/dashboard/memory", "layout");
  redirect("/dashboard/memory?tab=review");
}

export async function retireLessonAction(id: string): Promise<ActionState> {
  const access = await requireChatAccess();
  const result = await consoleService().retireLesson(access, id);
  if (!result.ok) return result;
  refresh(id);
  return { ok: true };
}

/** Ask for one chat turn to be reflected on. Its result is polled with `reflectionAction`. */
export async function reflectAction(
  conversationId: string,
  seq: number,
): Promise<{ ok: true; id: string } | FormFailure> {
  return consoleService().reflect(await requireChatAccess(), conversationId, seq);
}

export async function reflectionAction(id: string): Promise<ReflectionView | undefined> {
  return consoleService().reflection(await requireChatAccess(), id);
}

/** Replay one turn without and with a lesson; the case file polls `probeAction`. */
export async function probeLessonAction(
  lessonId: string,
  conversationId: string,
  seq: number,
): Promise<{ ok: true; id: string } | FormFailure> {
  return consoleService().probeLesson(await requireChatAccess(), lessonId, conversationId, seq);
}

export async function probeAction(id: string): Promise<ExperienceProbe | undefined> {
  return consoleService().probe(await requireChatAccess(), id);
}

/** Replay a set of conversations without and with a lesson; the effect view polls `ablationAction`. */
export async function ablateLessonAction(
  lessonId: string,
  conversationIds: string[],
): Promise<{ ok: true; id: string } | FormFailure> {
  return consoleService().ablateLesson(await requireChatAccess(), lessonId, conversationIds);
}

export async function ablationAction(id: string): Promise<ExperienceAblation | undefined> {
  return consoleService().ablation(await requireChatAccess(), id);
}
