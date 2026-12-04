"use client";
// The Evals tab's forms: a new suite, a run against the draft or a version, deleting a suite or a case, and keeping a
// run's page fresh while its cases finish.
import { useRouter } from "next/navigation";
import { useActionState, useEffect, useState, useTransition } from "react";
import { SubmitButton } from "../../../_components/client.tsx";
import { Alert } from "../../../_components/ui.tsx";
import {
  createEvalSuiteAction,
  deleteEvalCaseAction,
  deleteEvalSuiteAction,
  type StudioFormState,
  startEvalRunAction,
} from "../actions.ts";
import { inputClass, labelClass } from "./shared.ts";

export function NewSuiteForm({ prompt }: { prompt: string }) {
  const [state, action] = useActionState<StudioFormState, FormData>(
    createEvalSuiteAction.bind(null, prompt),
    undefined,
  );
  return (
    <form action={action} className="grid items-end gap-3 sm:grid-cols-[1fr_auto]">
      <label className={labelClass}>
        New suite
        <input
          name="name"
          required
          maxLength={100}
          defaultValue={state?.values.name}
          placeholder="regressions"
          autoComplete="off"
          className={`${inputClass} mt-1.5`}
        />
      </label>
      <SubmitButton variant="secondary" pending="Creating…">
        Create suite
      </SubmitButton>
      {state?.fields?.name || state?.error ? (
        <div className="sm:col-span-2">
          <Alert tone="error">{state.fields?.name ?? state.error}</Alert>
        </div>
      ) : null}
    </form>
  );
}

export function RunForm({
  prompt,
  suiteId,
  targets,
}: {
  prompt: string;
  suiteId: string;
  /** `draft`, `v:<n>` or `l:<label>`, each with what the person reads. */
  targets: { value: string; label: string }[];
}) {
  const [state, action] = useActionState<StudioFormState, FormData>(
    startEvalRunAction.bind(null, prompt, suiteId),
    undefined,
  );
  return (
    <form action={action} className="grid items-end gap-3 sm:grid-cols-[1fr_auto]">
      <label className={labelClass}>
        Run against
        <select
          name="target"
          defaultValue={state?.values.target ?? "draft"}
          className={`${inputClass} mt-1.5`}
        >
          {targets.map((target) => (
            <option key={target.value} value={target.value}>
              {target.label}
            </option>
          ))}
        </select>
      </label>
      <SubmitButton pending="Starting…">Run suite</SubmitButton>
      {state?.error || state?.fields?.target ? (
        <div className="sm:col-span-2">
          <Alert tone="error">{state.error ?? state.fields?.target}</Alert>
        </div>
      ) : null}
    </form>
  );
}

function DeleteButton({
  label,
  act,
}: {
  label: string;
  act: () => Promise<{ error?: string } | undefined>;
}) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | undefined>();
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        disabled={pending}
        className="text-sm text-danger hover:underline disabled:opacity-60"
        onClick={() => {
          if (!window.confirm(`${label}? This cannot be undone.`)) return;
          startTransition(async () => setError((await act())?.error));
        }}
      >
        {label}
      </button>
      {error ? <span className="text-sm text-danger">{error}</span> : null}
    </span>
  );
}

export function DeleteSuiteButton({ prompt, suiteId }: { prompt: string; suiteId: string }) {
  return <DeleteButton label="Delete suite" act={() => deleteEvalSuiteAction(prompt, suiteId)} />;
}

export function DeleteCaseButton({
  prompt,
  suiteId,
  caseId,
}: {
  prompt: string;
  suiteId: string;
  caseId: string;
}) {
  return (
    <DeleteButton label="Delete case" act={() => deleteEvalCaseAction(prompt, suiteId, caseId)} />
  );
}

/** Refresh the page every two seconds while `running`: a run's cases finish one by one. */
export function RefreshWhileRunning({ running }: { running: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => router.refresh(), 2_000);
    return () => clearInterval(timer);
  }, [running, router]);
  return null;
}
