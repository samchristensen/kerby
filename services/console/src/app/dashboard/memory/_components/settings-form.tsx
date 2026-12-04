"use client";
// The reflection settings (ADR 0028): the switch, the rates per class of turn, approval, the reflector's and curator's
// model and reasoning, the similarity floor, and a chat prompt's own rates. Saved through the api.
import type { ExperienceSettings, ReflectionOverride } from "@kerby/contracts";
import { useActionState, useState } from "react";
import { SubmitButton } from "../../../_components/client.tsx";
import { Field } from "../../../_components/field.tsx";
import { Alert, buttonStyles } from "../../../_components/ui.tsx";
import {
  clearReflectionOverrideAction,
  type SettingsFormState,
  saveReflectionSettingsAction,
  setReflectionOverrideAction,
} from "../actions.ts";

const labelClass = "block text-sm font-medium text-fg";
const inputClass =
  "block w-full rounded-lg border border-line bg-page px-3 py-2 text-sm text-fg shadow-sm focus:outline-2 focus:outline-offset-0 focus:outline-brand";
const REASONING = ["", "off", "low", "medium", "high"] as const;

const asPercent = (rate: number) => String(Math.round(rate * 1000) / 10);

function RateFields({
  values,
  defaults,
  fields,
}: {
  values: Record<string, string> | undefined;
  defaults: { failedCheckRate: number; signalRate: number; passedRate: number };
  fields: Record<string, string> | undefined;
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-3">
      {(
        [
          ["failedCheckRate", "Failed eval checks (%)"],
          ["signalRate", "Signals (%)"],
          ["passedRate", "Passed turns (%)"],
        ] as const
      ).map(([name, label]) => (
        <Field
          key={name}
          label={label}
          name={name}
          type="number"
          min={0}
          max={100}
          step="any"
          required
          defaultValue={values?.[name] ?? asPercent(defaults[name])}
          error={fields?.[name]}
        />
      ))}
    </div>
  );
}

function ModelFields({
  who,
  model,
  reasoning,
  values,
  fields,
}: {
  who: "reflector" | "curator";
  model: string | null;
  reasoning: string | null;
  values: Record<string, string> | undefined;
  fields: Record<string, string> | undefined;
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field
        label={`The ${who}'s model`}
        name={`${who}Model`}
        placeholder="the conversation's own"
        maxLength={200}
        defaultValue={values?.[`${who}Model`] ?? model ?? ""}
        hint="<provider>/<model>; empty for the reflected conversation's model."
        error={fields?.[`${who}Model`]}
      />
      <label className={labelClass}>
        The {who}&apos;s reasoning
        <select
          name={`${who}Reasoning`}
          defaultValue={values?.[`${who}Reasoning`] ?? reasoning ?? ""}
          className={`${inputClass} mt-1.5`}
        >
          {REASONING.map((level) => (
            <option key={level} value={level}>
              {level === "" ? "the provider's default" : level}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

export function ReflectionSettingsForm({ settings }: { settings: ExperienceSettings }) {
  const [state, action] = useActionState<SettingsFormState, FormData>(
    saveReflectionSettingsAction,
    undefined,
  );
  const failure = state !== undefined && !state.ok ? state : undefined;
  const values = failure?.values;
  const fields = failure?.fields;
  return (
    <form action={action} className="space-y-5">
      <label className="flex items-center gap-2 text-sm font-medium text-fg">
        <input
          type="checkbox"
          name="reflectionEnabled"
          defaultChecked={values ? values.reflectionEnabled === "on" : settings.reflectionEnabled}
        />
        Reflect on finished turns
      </label>
      <div>
        <p className="mb-2 text-sm text-muted">
          How often a finished turn of each kind is reflected on. A turn&apos;s draw is fixed, so a
          retry decides the same way.
        </p>
        <RateFields values={values} defaults={settings} fields={fields} />
      </div>
      <label className={labelClass}>
        Approval
        <select
          name="approval"
          defaultValue={values?.approval ?? settings.approval}
          className={`${inputClass} mt-1.5`}
        >
          <option value="human">A person accepts each lesson and refinement</option>
          <option value="auto">Lessons the curator accepts go live at once</option>
        </select>
      </label>
      <ModelFields
        who="reflector"
        model={settings.reflectorModel}
        reasoning={settings.reflectorReasoning}
        values={values}
        fields={fields}
      />
      <ModelFields
        who="curator"
        model={settings.curatorModel}
        reasoning={settings.curatorReasoning}
        values={values}
        fields={fields}
      />
      <Field
        label="Similarity floor"
        name="minSimilarity"
        type="number"
        min={-1}
        max={1}
        step="any"
        required
        defaultValue={values?.minSimilarity ?? String(settings.minSimilarity)}
        hint="A lesson whose cue is less similar than this to a turn's message is not offered by meaning."
        error={fields?.minSimilarity}
      />
      {failure?.error ? <Alert tone="error">{failure.error}</Alert> : null}
      {state?.ok ? <Alert tone="success">Saved.</Alert> : null}
      <SubmitButton pending="Saving…">Save settings</SubmitButton>
    </form>
  );
}

function ClearOverride({ prompt }: { prompt: string }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="flex items-center gap-2">
      <button
        type="button"
        className={buttonStyles.secondary}
        onClick={async () => {
          const result = await clearReflectionOverrideAction(prompt);
          setError(result && !result.ok ? (result.error ?? "Not cleared.") : null);
        }}
      >
        Use the tenant&apos;s rates
      </button>
      {error ? <span className="text-xs text-danger">{error}</span> : null}
    </span>
  );
}

export function ReflectionOverrides({
  overrides,
  settings,
}: {
  overrides: ReflectionOverride[];
  settings: ExperienceSettings;
}) {
  const [state, action] = useActionState<SettingsFormState, FormData>(
    setReflectionOverrideAction,
    undefined,
  );
  const failure = state !== undefined && !state.ok ? state : undefined;
  return (
    <div className="space-y-5">
      {overrides.length === 0 ? (
        <p className="text-sm text-muted">Every chat prompt uses the tenant&apos;s rates.</p>
      ) : (
        <ul className="divide-y divide-line">
          {overrides.map((override) => (
            <li
              key={override.promptName}
              className="flex flex-wrap items-center justify-between gap-3 py-2 first:pt-0"
            >
              <span className="text-sm">
                <code className="font-mono">{override.promptName}</code>
                <span className="ml-2 text-xs text-muted">
                  failed checks {asPercent(override.failedCheckRate)}% · signals{" "}
                  {asPercent(override.signalRate)}% · passed {asPercent(override.passedRate)}%
                </span>
              </span>
              <ClearOverride prompt={override.promptName} />
            </li>
          ))}
        </ul>
      )}
      <form action={action} className="space-y-4 border-t border-line pt-4">
        <Field
          label="Chat prompt"
          name="prompt"
          required
          maxLength={200}
          defaultValue={failure?.values.prompt ?? ""}
          error={failure?.fields?.prompt}
        />
        <RateFields values={failure?.values} defaults={settings} fields={failure?.fields} />
        {failure?.error ? <Alert tone="error">{failure.error}</Alert> : null}
        {state?.ok ? <Alert tone="success">Saved.</Alert> : null}
        <SubmitButton variant="secondary" pending="Saving…">
          Set this prompt&apos;s rates
        </SubmitButton>
      </form>
    </div>
  );
}
