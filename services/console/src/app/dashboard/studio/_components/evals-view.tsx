// A chat prompt's Evals tab (ADR 0027): its suites; a suite's cases, runs and its YAML file; a case's editor; a run's
// results. A chat's turn arrives here as `from` and `seq` to be saved as a case of one of the prompt's suites.
import type { EvalCaseBody, Prompt } from "@kerby/contracts";
import Link from "next/link";
import type { ChatAccess } from "../../../../types/index.ts";
import { formatDateTime } from "../../../_components/format.ts";
import { Badge, Card, CodeBlock } from "../../../_components/ui.tsx";
import { consoleService } from "../../../_lib/console.ts";
import { EvalCaseEditor } from "./eval-case-editor.tsx";
import {
  DeleteCaseButton,
  DeleteSuiteButton,
  NewSuiteForm,
  RefreshWhileRunning,
  RunForm,
} from "./eval-forms.tsx";
import { EvalResults } from "./eval-results.tsx";

export type EvalsQuery = {
  suite?: string;
  case?: string;
  run?: string;
  from?: string;
  seq?: string;
};

const blankCase: EvalCaseBody = {
  name: "",
  input: { messages: [{ role: "user", text: "" }], variables: {} },
  fixtures: [],
  checks: [],
};

const chatHref = (id: string) => `/dashboard/chats/${id}`;

/** What a run can target: the draft, each label, each published version. */
function targetsOf(prompt: Prompt): { value: string; label: string }[] {
  const targets = [{ value: "draft", label: `the draft (revision ${prompt.draftRevision})` }];
  for (const [label, version] of Object.entries(prompt.labels)) {
    targets.push({ value: `l:${label}`, label: `${label} (v${version})` });
  }
  for (const version of prompt.versions) {
    targets.push({ value: `v:${version.version}`, label: `v${version.version}` });
  }
  return targets;
}

const targetText = (target: { name: string; version?: number; draft?: number }) =>
  target.version !== undefined ? `v${target.version}` : `draft r${target.draft}`;

export async function EvalsView({
  access,
  prompt,
  query,
}: {
  access: ChatAccess;
  prompt: Prompt;
  query: EvalsQuery;
}) {
  const service = consoleService();
  const base = `/dashboard/studio/prompts/${prompt.name}?view=evals`;
  const suites = await service.evalSuites(access, prompt.name);

  // A chat's turn to save as a case: pick a suite, write the checks.
  if (query.from && query.seq) {
    const draft = await service.caseFromTurn(access, query.from, Number(query.seq));
    const suite = suites.find((s) => s.id === query.suite) ?? suites[0];
    if (!draft || draft.prompt !== prompt.name) {
      return (
        <Card>
          <p className="text-sm text-muted">
            That turn cannot be saved here: it is not a user message of a chat started from this
            prompt.
          </p>
        </Card>
      );
    }
    return (
      <div className="space-y-6">
        <Card title="Save a chat's turn as a test case">
          {suite ? (
            <div className="space-y-4">
              <p className="text-sm text-muted">
                Into suite{" "}
                {suites.map((s) => (
                  <Link
                    key={s.id}
                    href={`${base}&from=${query.from}&seq=${query.seq}&suite=${s.id}`}
                    className={`mr-2 ${s.id === suite.id ? "font-semibold text-fg" : "text-brand-text hover:underline"}`}
                  >
                    {s.name}
                  </Link>
                ))}
                . Its history and user message are filled in: write what you expect.
              </p>
              <EvalCaseEditor
                suiteId={suite.id}
                initial={{ ...blankCase, name: `turn ${query.seq}`, input: draft.input }}
                source={draft.source}
                doneHref={`${base}&suite=${suite.id}`}
              />
            </div>
          ) : (
            <p className="text-sm text-muted">Create a suite first, then save the turn into it.</p>
          )}
        </Card>
        <Card title="Suites">
          <NewSuiteForm prompt={prompt.name} />
        </Card>
      </div>
    );
  }

  const suite = query.suite ? await service.evalSuite(access, query.suite) : undefined;
  if (!suite) {
    return (
      <div className="space-y-6">
        <Card title="Suites">
          {suites.length === 0 ? (
            <p className="mb-4 text-sm text-muted">
              No suites yet. A suite is a set of test cases this prompt runs as real turns; each
              case says what the answer should contain, which tools it calls, or what it means.
            </p>
          ) : (
            <ul className="mb-4 divide-y divide-line">
              {suites.map((s) => (
                <li key={s.id} className="flex items-baseline justify-between py-2 first:pt-0">
                  <Link
                    href={`${base}&suite=${s.id}`}
                    className="font-medium text-brand-text hover:underline"
                  >
                    {s.name}
                  </Link>
                  <span className="text-xs text-muted">
                    {s.caseCount} {s.caseCount === 1 ? "case" : "cases"}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <NewSuiteForm prompt={prompt.name} />
        </Card>
      </div>
    );
  }

  const suiteBase = `${base}&suite=${suite.id}`;
  const back = (
    <Link href={base} className="text-sm text-brand-text hover:underline">
      All suites
    </Link>
  );

  if (query.case) {
    const editing = query.case === "new" ? undefined : suite.cases.find((c) => c.id === query.case);
    return (
      <Card
        title={editing ? `Case ${editing.name}` : "New case"}
        actions={
          <span className="flex items-center gap-4">
            {editing ? (
              <DeleteCaseButton prompt={prompt.name} suiteId={suite.id} caseId={editing.id} />
            ) : null}
            <Link href={suiteBase} className="text-sm text-brand-text hover:underline">
              Back to {suite.name}
            </Link>
          </span>
        }
      >
        <EvalCaseEditor
          key={editing?.updatedAt ?? "new"}
          suiteId={suite.id}
          {...(editing ? { caseId: editing.id } : {})}
          initial={editing ?? blankCase}
          doneHref={suiteBase}
        />
      </Card>
    );
  }

  if (query.run) {
    const run = await service.evalRun(access, query.run);
    if (run) {
      const running = run.status === "pending" || run.status === "running";
      return (
        <Card
          title={`Run of ${suite.name} against ${targetText(run.target)}`}
          actions={
            <Link href={suiteBase} className="text-sm text-brand-text hover:underline">
              Back to {suite.name}
            </Link>
          }
        >
          <RefreshWhileRunning running={running} />
          <p className="mb-4 flex flex-wrap items-center gap-2 text-sm text-muted">
            <Badge
              tone={
                run.status === "completed" ? "live" : run.status === "failed" ? "danger" : "neutral"
              }
            >
              {run.status}
            </Badge>
            {run.passed} passed · {run.failed} failed · {run.errored} errored of {run.total} ·
            started {formatDateTime(run.createdAt)}
          </p>
          {run.error ? <p className="mb-4 text-sm text-danger">{run.error}</p> : null}
          <EvalResults run={run} chatHref={chatHref} />
        </Card>
      );
    }
  }

  const runs = await service.evalRuns(access, suite.id);
  const file = await service.evalExport(access, suite.id);
  return (
    <div className="space-y-6">
      <Card
        title={`Suite ${suite.name}`}
        actions={
          <span className="flex items-center gap-4">
            <DeleteSuiteButton prompt={prompt.name} suiteId={suite.id} />
            {back}
          </span>
        }
      >
        {suite.cases.length === 0 ? (
          <p className="mb-4 text-sm text-muted">No cases yet.</p>
        ) : (
          <ul className="mb-4 divide-y divide-line">
            {suite.cases.map((c) => (
              <li key={c.id} className="flex items-baseline justify-between gap-3 py-2 first:pt-0">
                <Link
                  href={`${suiteBase}&case=${c.id}`}
                  className="font-medium text-brand-text hover:underline"
                >
                  {c.name}
                </Link>
                <span className="text-xs text-muted">
                  {c.checks.length} {c.checks.length === 1 ? "check" : "checks"}
                  {c.fixtures.length > 0 ? ` · ${c.fixtures.length} fixtures` : ""}
                  {c.source ? " · from a chat" : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
        <Link href={`${suiteBase}&case=new`} className="text-sm text-brand-text hover:underline">
          Add a case
        </Link>
      </Card>
      <Card title="Run">
        <RunForm prompt={prompt.name} suiteId={suite.id} targets={targetsOf(prompt)} />
      </Card>
      <Card title="Runs">
        {runs.length === 0 ? (
          <p className="text-sm text-muted">Not run yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {runs.map((run) => (
              <li
                key={run.id}
                className="flex flex-wrap items-baseline justify-between gap-3 py-2 first:pt-0"
              >
                <Link
                  href={`${suiteBase}&run=${run.id}`}
                  className="text-brand-text hover:underline"
                >
                  {targetText(run.target)} · {run.status}
                </Link>
                <span className="text-xs text-muted">
                  {run.passed}/{run.total} passed{run.failed > 0 ? ` · ${run.failed} failed` : ""}
                  {run.errored > 0 ? ` · ${run.errored} errored` : ""} ·{" "}
                  {formatDateTime(run.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {file ? (
        <Card title="File">
          <p className="mb-3 text-sm text-muted">
            Keep this in your repository and import it with the SDK (`kerby.evals.import`): the same
            suite is always the same bytes.
          </p>
          <CodeBlock>{file}</CodeBlock>
        </Card>
      ) : null}
    </div>
  );
}
