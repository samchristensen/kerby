"use client";
// One eval case (ADR 0027): the messages it sends (earlier turns, then the user message), the prompt's variables, canned
// tool results, and its checks, each kind with its own fields. The case is built here and parsed by the api, as the
// draft editor builds a draft.
import type { Check, EvalCaseBody } from "@kerby/contracts";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert } from "../../../_components/ui.tsx";
import { saveEvalCaseAction } from "../actions.ts";
import { inputClass, labelClass, newRowKey } from "./shared.ts";

type MessageRow = { key: number; role: "user" | "assistant"; text: string };
type VariableRow = { key: number; name: string; value: string };
type FixtureRow = { key: number; tool: string; args: string; text: string; isError: boolean };
type CheckRow = {
  key: number;
  kind: Check["kind"];
  op: string;
  value: string;
  caseSensitive: boolean;
  name: string;
  args: string;
  count: string;
  outcomes: string[];
  expected: string;
  pass: string;
  model: string;
};

const OUTCOMES = ["completed", "failed", "refused", "blocked"] as const;
const TEXT_OPS = ["contains", "not_contains", "equals", "regex"] as const;
const TOOL_OPS = ["called", "not_called", "max_calls"] as const;

const blankCheck = (kind: Check["kind"]): CheckRow => ({
  key: newRowKey(),
  kind,
  op: kind === "text" ? "contains" : "called",
  value: "",
  caseSensitive: false,
  name: "",
  args: "",
  count: "1",
  outcomes: ["completed"],
  expected: "",
  pass: "3",
  model: "",
});

function toRow(check: Check): CheckRow {
  const row = blankCheck(check.kind);
  switch (check.kind) {
    case "text":
      return { ...row, op: check.op, value: check.value, caseSensitive: check.caseSensitive };
    case "tool":
      return {
        ...row,
        op: check.op,
        name: check.name ?? "",
        args: check.op === "called" && check.args ? JSON.stringify(check.args) : "",
        count: check.op === "max_calls" ? String(check.count) : row.count,
      };
    case "outcome":
      return { ...row, outcomes: [...check.in] };
    case "semantic":
      return {
        ...row,
        expected: check.expected,
        pass: String(check.pass),
        model: check.model ?? "",
      };
  }
}

/** A JSON object typed in a field, or why it is not one. */
function jsonObject(text: string, where: string): Record<string, unknown> | undefined {
  if (text.trim() === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${where} is not valid JSON.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${where} must be a JSON object, like {"id": "42"}.`);
  return value as Record<string, unknown>;
}

function fromRow(row: CheckRow, index: number): Check {
  const where = `Check ${index + 1}`;
  switch (row.kind) {
    case "text":
      return {
        kind: "text",
        op: row.op as (typeof TEXT_OPS)[number],
        value: row.value,
        caseSensitive: row.caseSensitive,
      };
    case "tool": {
      if (row.op === "max_calls") {
        return {
          kind: "tool",
          op: "max_calls",
          ...(row.name.trim() ? { name: row.name.trim() } : {}),
          count: Number(row.count),
        };
      }
      if (row.op === "not_called") return { kind: "tool", op: "not_called", name: row.name.trim() };
      const args = jsonObject(row.args, `${where}'s arguments`);
      return { kind: "tool", op: "called", name: row.name.trim(), ...(args ? { args } : {}) };
    }
    case "outcome":
      return { kind: "outcome", in: row.outcomes as (typeof OUTCOMES)[number][] };
    case "semantic":
      return {
        kind: "semantic",
        expected: row.expected,
        pass: Number(row.pass),
        ...(row.model.trim() ? { model: row.model.trim() } : {}),
      };
  }
}

export function EvalCaseEditor({
  suiteId,
  caseId,
  initial,
  source,
  doneHref,
}: {
  suiteId: string;
  /** The case being edited; none for a new one. */
  caseId?: string;
  initial: EvalCaseBody;
  /** The chat turn a new case is saved from. */
  source?: { conversationId: string; seq: number };
  /** Where to go once it is saved. */
  doneHref: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | undefined>();
  const [name, setName] = useState(initial.name);
  const [messages, setMessages] = useState<MessageRow[]>(() =>
    initial.input.messages.map((m) => ({ key: newRowKey(), ...m })),
  );
  const [variables, setVariables] = useState<VariableRow[]>(() =>
    Object.entries(initial.input.variables).map(([n, value]) => ({
      key: newRowKey(),
      name: n,
      value,
    })),
  );
  const [fixtures, setFixtures] = useState<FixtureRow[]>(() =>
    initial.fixtures.map((f) => ({
      key: newRowKey(),
      tool: f.tool,
      args: f.args ? JSON.stringify(f.args) : "",
      text: f.result.text,
      isError: f.result.isError,
    })),
  );
  const [checks, setChecks] = useState<CheckRow[]>(() => initial.checks.map(toRow));

  const update = <T extends { key: number }>(
    set: (fn: (rows: T[]) => T[]) => void,
    key: number,
    change: Partial<T>,
  ) => set((rows) => rows.map((row) => (row.key === key ? { ...row, ...change } : row)));

  function build(): EvalCaseBody & { source?: { conversationId: string; seq: number } } {
    return {
      name: name.trim(),
      input: {
        messages: messages.map(({ role, text }) => ({ role, text })),
        variables: Object.fromEntries(
          variables.filter((v) => v.name.trim() !== "").map((v) => [v.name.trim(), v.value]),
        ),
      },
      fixtures: fixtures.map((f, index) => {
        const args = jsonObject(f.args, `Fixture ${index + 1}'s arguments`);
        return {
          tool: f.tool.trim(),
          ...(args ? { args } : {}),
          result: { text: f.text, isError: f.isError },
        };
      }),
      checks: checks.map(fromRow),
      ...(source ? { source } : {}),
    };
  }

  function save() {
    let body: ReturnType<typeof build>;
    try {
      body = build();
    } catch (problem) {
      setError((problem as Error).message);
      return;
    }
    startTransition(async () => {
      const result = await saveEvalCaseAction(suiteId, caseId ?? null, body);
      if (!result.ok) {
        setError(result.error ?? Object.values(result.fields ?? {})[0] ?? "The case was refused.");
        return;
      }
      setError(undefined);
      router.push(doneHref);
      router.refresh();
    });
  }

  const sectionTitle = "text-sm font-semibold text-fg";
  const remove = "text-sm text-danger hover:underline";
  const add = "text-sm text-brand-text hover:underline";

  return (
    <div className="space-y-6">
      <label className={labelClass}>
        Name
        <input
          value={name}
          maxLength={100}
          onChange={(event) => setName(event.target.value)}
          className={`${inputClass} mt-1.5`}
        />
      </label>

      <section className="space-y-3">
        <h3 className={sectionTitle}>Messages</h3>
        <p className="text-sm text-muted">
          Earlier turns are seeded as they are; the last message, the user&apos;s, is the turn under
          test.
        </p>
        {messages.map((row, index) => (
          <div key={row.key} className="grid gap-2 sm:grid-cols-[8rem_1fr_auto]">
            <select
              aria-label={`Message ${index + 1} role`}
              value={row.role}
              onChange={(event) =>
                update(setMessages, row.key, {
                  role: event.target.value === "assistant" ? "assistant" : "user",
                })
              }
              className={inputClass}
            >
              <option value="user">User</option>
              <option value="assistant">Assistant</option>
            </select>
            <textarea
              aria-label={`Message ${index + 1}`}
              value={row.text}
              rows={2}
              onChange={(event) => update(setMessages, row.key, { text: event.target.value })}
              className={inputClass}
            />
            <button
              type="button"
              className={remove}
              onClick={() => setMessages((rows) => rows.filter((r) => r.key !== row.key))}
            >
              Remove
            </button>
          </div>
        ))}
        <button
          type="button"
          className={add}
          onClick={() =>
            setMessages((rows) => [...rows, { key: newRowKey(), role: "user", text: "" }])
          }
        >
          Add a message
        </button>
      </section>

      <section className="space-y-3">
        <h3 className={sectionTitle}>Variables</h3>
        {variables.map((row) => (
          <div key={row.key} className="grid gap-2 sm:grid-cols-[12rem_1fr_auto]">
            <input
              aria-label="Variable name"
              value={row.name}
              placeholder="customer"
              onChange={(event) => update(setVariables, row.key, { name: event.target.value })}
              className={inputClass}
            />
            <input
              aria-label="Variable value"
              value={row.value}
              onChange={(event) => update(setVariables, row.key, { value: event.target.value })}
              className={inputClass}
            />
            <button
              type="button"
              className={remove}
              onClick={() => setVariables((rows) => rows.filter((r) => r.key !== row.key))}
            >
              Remove
            </button>
          </div>
        ))}
        <button
          type="button"
          className={add}
          onClick={() =>
            setVariables((rows) => [...rows, { key: newRowKey(), name: "", value: "" }])
          }
        >
          Add a variable
        </button>
      </section>

      <section className="space-y-3">
        <h3 className={sectionTitle}>Fixtures</h3>
        <p className="text-sm text-muted">
          A call to the tool (with these arguments, when given) gets this result and runs nothing. A
          write tool with no fixture never runs in an eval.
        </p>
        {fixtures.map((row, index) => (
          <div key={row.key} className="space-y-2 rounded-lg border border-line p-3">
            <div className="grid gap-2 sm:grid-cols-2">
              <input
                aria-label={`Fixture ${index + 1} tool`}
                value={row.tool}
                placeholder="crm__lookup"
                onChange={(event) => update(setFixtures, row.key, { tool: event.target.value })}
                className={inputClass}
              />
              <input
                aria-label={`Fixture ${index + 1} arguments`}
                value={row.args}
                placeholder='{"id": "42"} (optional)'
                onChange={(event) => update(setFixtures, row.key, { args: event.target.value })}
                className={`${inputClass} font-mono`}
              />
            </div>
            <textarea
              aria-label={`Fixture ${index + 1} result`}
              value={row.text}
              rows={2}
              placeholder="The result the model reads"
              onChange={(event) => update(setFixtures, row.key, { text: event.target.value })}
              className={inputClass}
            />
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-2 text-sm text-fg">
                <input
                  type="checkbox"
                  checked={row.isError}
                  onChange={(event) =>
                    update(setFixtures, row.key, { isError: event.target.checked })
                  }
                />
                An error result
              </label>
              <button
                type="button"
                className={remove}
                onClick={() => setFixtures((rows) => rows.filter((r) => r.key !== row.key))}
              >
                Remove
              </button>
            </div>
          </div>
        ))}
        <button
          type="button"
          className={add}
          onClick={() =>
            setFixtures((rows) => [
              ...rows,
              { key: newRowKey(), tool: "", args: "", text: "", isError: false },
            ])
          }
        >
          Add a fixture
        </button>
      </section>

      <section className="space-y-3">
        <h3 className={sectionTitle}>Checks</h3>
        {checks.map((row, index) => (
          <div key={row.key} className="space-y-2 rounded-lg border border-line p-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-fg">
                {index + 1}.{" "}
                {row.kind === "text"
                  ? "Text"
                  : row.kind === "tool"
                    ? "Tool calls"
                    : row.kind === "outcome"
                      ? "Outcome"
                      : "Meaning (judged)"}
              </span>
              <button
                type="button"
                className={remove}
                onClick={() => setChecks((rows) => rows.filter((r) => r.key !== row.key))}
              >
                Remove
              </button>
            </div>
            {row.kind === "text" ? (
              <div className="grid gap-2 sm:grid-cols-[10rem_1fr]">
                <select
                  aria-label={`Check ${index + 1} operation`}
                  value={row.op}
                  onChange={(event) => update(setChecks, row.key, { op: event.target.value })}
                  className={inputClass}
                >
                  {TEXT_OPS.map((op) => (
                    <option key={op} value={op}>
                      {op.replace("_", " ")}
                    </option>
                  ))}
                </select>
                <input
                  aria-label={`Check ${index + 1} text`}
                  value={row.value}
                  placeholder={row.op === "regex" ? "RE2 pattern, no backreferences" : "Vikings"}
                  onChange={(event) => update(setChecks, row.key, { value: event.target.value })}
                  className={`${inputClass} ${row.op === "regex" ? "font-mono" : ""}`}
                />
                <label className="flex items-center gap-2 text-sm text-fg sm:col-span-2">
                  <input
                    type="checkbox"
                    checked={row.caseSensitive}
                    onChange={(event) =>
                      update(setChecks, row.key, { caseSensitive: event.target.checked })
                    }
                  />
                  Case-sensitive
                </label>
              </div>
            ) : null}
            {row.kind === "tool" ? (
              <div className="grid gap-2 sm:grid-cols-[10rem_1fr_1fr]">
                <select
                  aria-label={`Check ${index + 1} operation`}
                  value={row.op}
                  onChange={(event) => update(setChecks, row.key, { op: event.target.value })}
                  className={inputClass}
                >
                  {TOOL_OPS.map((op) => (
                    <option key={op} value={op}>
                      {op.replace("_", " ")}
                    </option>
                  ))}
                </select>
                <input
                  aria-label={`Check ${index + 1} tool`}
                  value={row.name}
                  placeholder={row.op === "max_calls" ? "any tool" : "crm__lookup"}
                  onChange={(event) => update(setChecks, row.key, { name: event.target.value })}
                  className={inputClass}
                />
                {row.op === "called" ? (
                  <input
                    aria-label={`Check ${index + 1} arguments`}
                    value={row.args}
                    placeholder='{"id": "42"} (optional)'
                    onChange={(event) => update(setChecks, row.key, { args: event.target.value })}
                    className={`${inputClass} font-mono`}
                  />
                ) : row.op === "max_calls" ? (
                  <input
                    aria-label={`Check ${index + 1} count`}
                    type="number"
                    min={0}
                    value={row.count}
                    onChange={(event) => update(setChecks, row.key, { count: event.target.value })}
                    className={inputClass}
                  />
                ) : null}
              </div>
            ) : null}
            {row.kind === "outcome" ? (
              <div className="flex flex-wrap gap-4">
                {OUTCOMES.map((outcome) => (
                  <label key={outcome} className="flex items-center gap-2 text-sm text-fg">
                    <input
                      type="checkbox"
                      checked={row.outcomes.includes(outcome)}
                      onChange={(event) =>
                        update(setChecks, row.key, {
                          outcomes: event.target.checked
                            ? [...row.outcomes, outcome]
                            : row.outcomes.filter((o) => o !== outcome),
                        })
                      }
                    />
                    {outcome}
                  </label>
                ))}
              </div>
            ) : null}
            {row.kind === "semantic" ? (
              <div className="grid gap-2 sm:grid-cols-[1fr_8rem]">
                <textarea
                  aria-label={`Check ${index + 1} expected answer`}
                  value={row.expected}
                  rows={2}
                  placeholder="The Minnesota Vikings"
                  onChange={(event) => update(setChecks, row.key, { expected: event.target.value })}
                  className={inputClass}
                />
                <select
                  aria-label={`Check ${index + 1} lowest passing level`}
                  value={row.pass}
                  onChange={(event) => update(setChecks, row.key, { pass: event.target.value })}
                  className={inputClass}
                >
                  {[4, 3, 2, 1, 0, -1, -2, -3, -4].map((level) => (
                    <option key={level} value={level}>
                      passes at {level}
                    </option>
                  ))}
                </select>
                <input
                  aria-label={`Check ${index + 1} grader model`}
                  value={row.model}
                  placeholder="grader model (optional: the evals setting)"
                  onChange={(event) => update(setChecks, row.key, { model: event.target.value })}
                  className={`${inputClass} sm:col-span-2`}
                />
              </div>
            ) : null}
          </div>
        ))}
        <div className="flex flex-wrap gap-4">
          {(["text", "tool", "outcome", "semantic"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              className={add}
              onClick={() => setChecks((rows) => [...rows, blankCheck(kind)])}
            >
              {kind === "text"
                ? "Add a text check"
                : kind === "tool"
                  ? "Add a tool check"
                  : kind === "outcome"
                    ? "Add an outcome check"
                    : "Add a meaning check"}
            </button>
          ))}
        </div>
      </section>

      {error ? <Alert tone="error">{error}</Alert> : null}
      <button
        type="button"
        disabled={pending}
        onClick={save}
        className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-on-brand disabled:opacity-60"
      >
        {pending ? "Saving…" : "Save case"}
      </button>
    </div>
  );
}
