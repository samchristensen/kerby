// A run's results (ADR 0027): one row per case with its outcome, and under it each check with why it passed or failed:
// the text that was missing, the calls that were made, a semantic check's level and its whole distribution. Plain
// markup, no client state and no framework imports, so it renders anywhere (and in a test).
import type { Check, CheckResult, EvalRunWithResults } from "@kerby/contracts";

const outcomeTone = {
  passed: "bg-live/10 text-live-text",
  failed: "bg-danger/10 text-danger",
  errored: "bg-brand/10 text-brand-text",
} as const;

/** A check in a few words: what it expected. */
function describeCheck(check: Check): string {
  switch (check.kind) {
    case "text":
      return `text ${check.op.replace("_", " ")} ${JSON.stringify(check.value)}${check.caseSensitive ? " (case-sensitive)" : ""}`;
    case "tool":
      if (check.op === "max_calls")
        return `at most ${check.count} calls of ${check.name ?? "any tool"}`;
      return `${check.name} ${check.op === "called" ? "called" : "not called"}${
        check.op === "called" && check.args ? ` with ${JSON.stringify(check.args)}` : ""
      }`;
    case "outcome":
      return `ends ${check.in.join(" or ")}`;
    case "semantic":
      return `means ${JSON.stringify(check.expected)} (passes at ${check.pass})`;
  }
}

/** The nine levels as bars, −4 to 4: the chosen level marked, each bar as tall as its probability. */
function Distribution({ semantic }: { semantic: NonNullable<CheckResult["semantic"]> }) {
  return (
    <span
      className="ml-2 inline-flex items-end gap-px align-middle"
      role="img"
      aria-label={`distribution over levels −4 to 4: ${semantic.distribution.map((p) => p.toFixed(2)).join(", ")}`}
    >
      {semantic.distribution.map((probability, index) => (
        <span
          key={index}
          title={`level ${index - 4}: ${(probability * 100).toFixed(0)}%`}
          className={`inline-block w-1.5 ${index - 4 === semantic.level ? "bg-brand" : "bg-muted/40"}`}
          style={{ height: `${Math.max(2, Math.round(probability * 20))}px` }}
        />
      ))}
    </span>
  );
}

function CheckRow({ result }: { result: CheckResult }) {
  const mark = result.passed === true ? "✓" : result.passed === false ? "✗" : "?";
  const tone =
    result.passed === true
      ? "text-live-text"
      : result.passed === false
        ? "text-danger"
        : "text-brand-text";
  return (
    <li className="flex gap-2 text-sm">
      <span
        className={`font-semibold ${tone}`}
        role="img"
        aria-label={
          result.passed === true ? "passed" : result.passed === false ? "failed" : "not evaluated"
        }
      >
        {mark}
      </span>
      <span className="min-w-0">
        <span className="font-medium text-fg">{describeCheck(result.check)}</span>
        <span className="block text-muted">{result.reason}</span>
        {result.semantic ? (
          <span className="block text-xs text-muted">
            level {result.semantic.level} (score {result.semantic.score.toFixed(2)}, confidence{" "}
            {result.semantic.confidence.toFixed(2)})
            <Distribution semantic={result.semantic} />
          </span>
        ) : null}
      </span>
    </li>
  );
}

export function EvalResults({
  run,
  chatHref,
}: {
  run: EvalRunWithResults;
  /** Where a case's conversation opens. */
  chatHref: (conversationId: string) => string;
}) {
  if (run.results.length === 0) {
    return <p className="text-sm text-muted">No case has finished yet.</p>;
  }
  return (
    <ul className="divide-y divide-line">
      {run.results.map((result) => (
        <li key={result.caseName} className="space-y-2 py-3 first:pt-0 last:pb-0">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="font-medium text-fg">{result.caseName}</span>
            <span
              className={`rounded px-1.5 py-0.5 text-xs font-medium ${outcomeTone[result.outcome]}`}
            >
              {result.outcome}
            </span>
            {result.conversationId ? (
              <a
                href={chatHref(result.conversationId)}
                className="text-xs text-brand-text hover:underline"
              >
                transcript
              </a>
            ) : null}
          </div>
          {result.error ? <p className="text-sm text-brand-text">{result.error}</p> : null}
          <ul className="space-y-1.5">
            {result.checks.map((check, index) => (
              <CheckRow key={index} result={check} />
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}
