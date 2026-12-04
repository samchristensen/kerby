"use client";
// The case file's edit form and review actions (Plan 0008 E3): edit with the same lint accept runs, then accept,
// reject with a reason, or retire. Every action is a server action through the console service.
import type { ExperienceProbe, Lesson } from "@kerby/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useActionState, useEffect, useRef, useState } from "react";
import type { FormFailure } from "../../../../types/index.ts";
import { SubmitButton } from "../../../_components/client.tsx";
import { Field } from "../../../_components/field.tsx";
import { Alert, buttonStyles } from "../../../_components/ui.tsx";
import {
  acceptLessonAction,
  decideRevisionAction,
  editLessonAction,
  type MemoryFormState,
  measureLessonAction,
  probeAction,
  probeLessonAction,
  rejectLessonAction,
  retireLessonAction,
} from "../actions.ts";

const labelClass = "block text-sm font-medium text-fg";
const inputClass =
  "block w-full rounded-lg border border-line bg-page px-3 py-2 text-sm text-fg shadow-sm placeholder:text-muted/60 focus:outline-2 focus:outline-offset-0 focus:outline-brand";

const KINDS = ["fact", "procedure", "invariant", "preference"] as const;
const COMPONENTS = ["system", "guardrails", "tools", "memory", "retrieval"] as const;

const REASONS = [
  { value: "too_generic", label: "Too generic" },
  { value: "too_specific", label: "Too specific" },
  { value: "wrong_component", label: "Wrong component" },
  { value: "not_true", label: "Not true" },
  { value: "already_known", label: "Already known" },
  { value: "not_worth_it", label: "Not worth it" },
] as const;

type ActionState = { ok: true } | FormFailure | undefined;

export function LessonEditor({ lesson }: { lesson: Lesson }) {
  const router = useRouter();
  const [state, action] = useActionState<MemoryFormState, FormData>(
    editLessonAction.bind(null, lesson.id),
    undefined,
  );
  const saved = state?.ok === true;
  useEffect(() => {
    if (saved) router.refresh();
  }, [saved, router]);
  const failure = state !== undefined && !state.ok ? state : undefined;
  const values = failure?.values;
  const fields = failure?.fields;
  const error = failure?.error;
  return (
    <form action={action} className="space-y-4">
      <Field
        label="Cue"
        name="cue"
        defaultValue={values?.cue ?? lesson.cue}
        hint="The shape of the situation, with no date, id or amount."
        required
        maxLength={500}
        error={fields?.cue}
      />
      <label className={labelClass}>
        Lesson
        <textarea
          name="lesson"
          defaultValue={values?.lesson ?? lesson.lesson}
          required
          rows={5}
          maxLength={2_000}
          className={`${inputClass} mt-1.5`}
        />
      </label>
      {fields?.lesson ? <p className="text-sm text-danger">{fields.lesson}</p> : null}
      <div className="grid gap-4 sm:grid-cols-3">
        <label className={labelClass}>
          Kind
          <select
            name="kind"
            defaultValue={values?.kind ?? lesson.kind}
            className={`${inputClass} mt-1.5`}
          >
            {KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
        </label>
        <label className={labelClass}>
          Component
          <select
            name="component"
            defaultValue={values?.component ?? lesson.component}
            className={`${inputClass} mt-1.5`}
          >
            {COMPONENTS.map((component) => (
              <option key={component} value={component}>
                {component}
              </option>
            ))}
          </select>
        </label>
        <label className={labelClass}>
          Scope
          <input
            name="scope"
            defaultValue={values?.scope ?? lesson.scope}
            required
            maxLength={300}
            className={`${inputClass} mt-1.5`}
          />
        </label>
      </div>
      {fields?.kind ? <Alert tone="error">{fields.kind}</Alert> : null}
      {fields?.component ? <Alert tone="error">{fields.component}</Alert> : null}
      {fields?.scope ? <Alert tone="error">{fields.scope}</Alert> : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
      {saved ? <Alert tone="success">Saved. The lesson is ready to accept.</Alert> : null}
      <SubmitButton variant="secondary" pending="Saving…">
        Save changes
      </SubmitButton>
    </form>
  );
}

function AcceptButton({ id }: { id: string }) {
  const router = useRouter();
  const [state, action] = useActionState<ActionState, FormData>(
    () => acceptLessonAction(id),
    undefined,
  );
  useEffect(() => {
    if (state?.ok) router.refresh();
  }, [state, router]);
  return (
    <div className="space-y-2">
      <form action={action}>
        <SubmitButton pending="Accepting…">Accept lesson</SubmitButton>
      </form>
      {state && !state.ok && state.error ? (
        <Alert tone="error">
          {state.error}
          {state.existingLessonId ? (
            <>
              {" "}
              <Link
                href={`/dashboard/memory/${state.existingLessonId}`}
                className="font-medium underline"
              >
                See the lesson
              </Link>
            </>
          ) : null}
        </Alert>
      ) : null}
    </div>
  );
}

function RejectForm({ id }: { id: string }) {
  const [state, action] = useActionState<ActionState, FormData>(
    rejectLessonAction.bind(null, id),
    undefined,
  );
  return (
    <form action={action} className="flex flex-wrap items-end gap-2">
      <label className={`${labelClass} min-w-40 flex-1`}>
        Rejection reason
        <select name="reason" defaultValue="too_generic" className={`${inputClass} mt-1.5`}>
          {REASONS.map((reason) => (
            <option key={reason.value} value={reason.value}>
              {reason.label}
            </option>
          ))}
        </select>
      </label>
      <SubmitButton variant="danger" pending="Rejecting…">
        Reject
      </SubmitButton>
      {state && !state.ok && state.error ? (
        <div className="w-full">
          <Alert tone="error">{state.error}</Alert>
        </div>
      ) : null}
    </form>
  );
}

function RetireButton({ id }: { id: string }) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [state, action] = useActionState<ActionState, FormData>(
    () => retireLessonAction(id),
    undefined,
  );
  useEffect(() => {
    if (state?.ok) router.refresh();
  }, [state, router]);
  if (!asking) {
    return (
      <button type="button" className={buttonStyles.secondary} onClick={() => setAsking(true)}>
        <span className="text-danger">Retire lesson</span>
      </button>
    );
  }
  return (
    <div className="space-y-2">
      <form
        action={action}
        className="flex flex-wrap items-center gap-3 rounded-lg border border-danger/30 bg-danger/10 p-3"
      >
        <p className="flex-1 text-sm text-danger">
          Retire this lesson? Retrieval stops returning it; the row and its evidence stay.
        </p>
        <button type="button" className={buttonStyles.secondary} onClick={() => setAsking(false)}>
          Cancel
        </button>
        <SubmitButton variant="danger" pending="Retiring…">
          Retire
        </SubmitButton>
      </form>
      {state && !state.ok && state.error ? <Alert tone="error">{state.error}</Alert> : null}
    </div>
  );
}

const PROBE_POLL_MS = 2_000;
const PROBE_POLLS = 90;

type ProbeState = ExperienceProbe | { status: "requesting" } | { status: "error"; error: string };

/** Replay one evidence turn with and without this lesson; the comparison lands as another contrast row. */
export function ProbeControl({
  lessonId,
  conversationId,
  seq,
  disabled,
}: {
  lessonId: string;
  conversationId: string;
  seq: number;
  disabled: boolean;
}) {
  const router = useRouter();
  const [state, setState] = useState<ProbeState | undefined>();
  const [asking, setAsking] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const refreshOnDone = state?.status === "completed" || state?.status === "failed";
  useEffect(() => {
    if (refreshOnDone) router.refresh();
  }, [refreshOnDone, router]);

  const start = async () => {
    setAsking(true);
    setState({ status: "requesting" });
    const started = await probeLessonAction(lessonId, conversationId, seq);
    setAsking(false);
    if (!started.ok) {
      setState({ status: "error", error: started.error ?? "The probe was refused." });
      return;
    }
    const id = started.id;
    let polls = 0;
    const poll = async () => {
      polls++;
      const probe = await probeAction(id).catch(() => undefined);
      if (!probe) {
        if (polls < PROBE_POLLS) timer.current = window.setTimeout(poll, PROBE_POLL_MS);
        else setState({ status: "error", error: "The probe did not answer in time." });
        return;
      }
      if (probe.status === "pending" || probe.status === "running") {
        if (polls < PROBE_POLLS) {
          setState(probe);
          timer.current = window.setTimeout(poll, PROBE_POLL_MS);
        } else {
          setState({
            status: "error",
            error: "The probe did not answer in time; it may still finish.",
          });
        }
        return;
      }
      setState(probe);
    };
    timer.current = window.setTimeout(poll, PROBE_POLL_MS / 2);
  };

  if (state === undefined) {
    return (
      <button
        type="button"
        disabled={disabled || asking}
        onClick={start}
        title={
          disabled
            ? "Retired lessons are read-only."
            : "Replay this turn without and with the lesson, then compare the answers."
        }
        className="text-xs font-medium text-brand-text hover:underline disabled:cursor-not-allowed disabled:opacity-50"
      >
        Probe this turn
      </button>
    );
  }
  switch (state.status) {
    case "requesting":
    case "pending":
    case "running":
      return <span className="text-xs text-muted">Replaying…</span>;
    case "completed":
      return state.outcome === "probed" ? (
        <span className="text-xs">
          <span className="font-medium text-fg">{state.verdict?.replaceAll("_", " ")}</span>{" "}
          <span className="text-muted">· contrast added</span>
        </span>
      ) : (
        <span className="text-xs text-muted">Not replayed: {state.reason}</span>
      );
    case "failed":
      return (
        <span className="flex items-center gap-2 text-xs text-danger">
          Probe failed
          <button type="button" className="underline hover:no-underline" onClick={start}>
            Try again
          </button>
        </span>
      );
    case "error":
      return (
        <span className="flex items-center gap-2 text-xs text-danger">
          {state.error}
          <button type="button" className="underline hover:no-underline" onClick={start}>
            Try again
          </button>
        </span>
      );
  }
}

export function LessonActions({ lesson }: { lesson: Lesson }) {
  if (lesson.status === "proposed") {
    return (
      <div className="space-y-4">
        <AcceptButton id={lesson.id} />
        <div className="border-t border-line pt-4">
          <RejectForm id={lesson.id} />
        </div>
      </div>
    );
  }
  if (lesson.status === "live") return <RetireButton id={lesson.id} />;
  return (
    <p className="text-sm text-muted">
      Retired{lesson.retiredReason ? `: ${lesson.retiredReason.replaceAll("_", " ")}` : "."}
    </p>
  );
}

/** The refinement waiting on a lesson: accept makes it the text from the next turn; reject leaves the lesson as it is. */
export function RevisionDecision({ id, revision }: { id: string; revision: number }) {
  const router = useRouter();
  const [accepted, accept] = useActionState<ActionState, FormData>(
    () => decideRevisionAction(id, revision, true),
    undefined,
  );
  const [rejected, reject] = useActionState<ActionState, FormData>(
    () => decideRevisionAction(id, revision, false),
    undefined,
  );
  const done = accepted?.ok === true || rejected?.ok === true;
  useEffect(() => {
    if (done) router.refresh();
  }, [done, router]);
  const failure = [accepted, rejected].find((state) => state !== undefined && !state.ok);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <form action={accept}>
          <SubmitButton pending="Accepting…">Accept refinement</SubmitButton>
        </form>
        <form action={reject}>
          <SubmitButton variant="danger" pending="Rejecting…">
            Reject refinement
          </SubmitButton>
        </form>
      </div>
      {failure && !failure.ok && failure.error ? <Alert tone="error">{failure.error}</Alert> : null}
    </div>
  );
}

/** Start a run of the whole suite the lesson was learned from, with it live; the run appears below when it completes. */
export function MeasureButton({ id }: { id: string }) {
  const router = useRouter();
  const [state, action] = useActionState<
    { ok: true; runId: string } | FormFailure | undefined,
    FormData
  >(() => measureLessonAction(id), undefined);
  useEffect(() => {
    if (state?.ok) router.refresh();
  }, [state, router]);
  return (
    <div className="space-y-2">
      <form action={action}>
        <SubmitButton variant="secondary" pending="Starting…">
          Run the suite with this lesson live
        </SubmitButton>
      </form>
      {state?.ok ? (
        <Alert tone="success">
          Started. The run is listed here, and measured when it completes.
        </Alert>
      ) : state && !state.ok && state.error ? (
        <Alert tone="error">{state.error}</Alert>
      ) : null}
    </div>
  );
}
