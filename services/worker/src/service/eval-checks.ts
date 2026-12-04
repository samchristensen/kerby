// An eval case's deterministic checks (ADR 0027): pure functions of what the turn did, each saying why it passed or
// failed (the text that was missing, the calls that were made). A `regex` is a tenant's pattern run in this process, so
// it runs on RE2 (`re2js`): linear in its input, no backreferences, no lookaround.
import {
  type Check,
  type CheckResult,
  type EvalResult,
  type EvalTurnOutcome,
  MAX_EVAL_REGEX_CHARS,
} from "@kerby/contracts";
import { RE2JS } from "re2js";

/** What one turn did, as the checks read it. */
export type TurnObserved = {
  /** The final assistant message's text: what the user was answered. */
  text: string;
  /** Every tool call of the turn, in order, by the name the model saw. */
  calls: { name: string; input: unknown }[];
  outcome: EvalTurnOutcome;
};

/** How much of the answer a reason quotes. */
const QUOTE_CHARS = 200;

const quote = (text: string): string =>
  text.length <= QUOTE_CHARS
    ? JSON.stringify(text)
    : `${JSON.stringify(text.slice(0, QUOTE_CHARS))}…`;

/** Each field `expected` names equals the input's, compared as JSON; fields it does not name are not compared. */
export function argsMatch(expected: Record<string, unknown> | undefined, input: unknown): boolean {
  if (expected === undefined) return true;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const actual = input as Record<string, unknown>;
  return Object.entries(expected).every(
    ([key, value]) => key in actual && canonical(actual[key]) === canonical(value),
  );
}

/** JSON with object keys sorted, so `{a,b}` and `{b,a}` compare equal. */
function canonical(value: unknown): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort);
    if (item === null || typeof item !== "object") return item;
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .map((key) => [key, sort((item as Record<string, unknown>)[key])]),
    );
  };
  return JSON.stringify(sort(value)) ?? "undefined";
}

/** A tenant's pattern compiled on RE2, or why it cannot be. */
export function compileRegex(
  pattern: string,
  caseSensitive: boolean,
): { matches(text: string): boolean } | { error: string } {
  try {
    const compiled = RE2JS.compile(pattern, caseSensitive ? 0 : RE2JS.CASE_INSENSITIVE);
    return { matches: (text) => compiled.test(text) };
  } catch (error) {
    return {
      error: `the pattern is not one RE2 runs (no backreferences or lookaround): ${(error as Error).message}`,
    };
  }
}

function textCheck(check: Extract<Check, { kind: "text" }>, text: string): CheckResult {
  const fold = (value: string) => (check.caseSensitive ? value : value.toLowerCase());
  const haystack = fold(text);
  const needle = fold(check.value);
  switch (check.op) {
    case "contains":
      return haystack.includes(needle)
        ? { check, passed: true, reason: `the answer contains ${quote(check.value)}` }
        : {
            check,
            passed: false,
            reason: `the answer does not contain ${quote(check.value)}; it was ${quote(text)}`,
          };
    case "not_contains":
      return haystack.includes(needle)
        ? { check, passed: false, reason: `the answer contains ${quote(check.value)}` }
        : { check, passed: true, reason: `the answer does not contain ${quote(check.value)}` };
    case "equals":
      return haystack.trim() === needle.trim()
        ? { check, passed: true, reason: "the answer is exactly the expected text" }
        : {
            check,
            passed: false,
            reason: `the answer is ${quote(text)}, not ${quote(check.value)}`,
          };
    case "regex": {
      // The contract bounds it; a case stored before a change of that bound is checked again here.
      if (check.value.length > MAX_EVAL_REGEX_CHARS) {
        return {
          check,
          passed: null,
          reason: `the pattern is longer than ${MAX_EVAL_REGEX_CHARS} characters`,
        };
      }
      const compiled = compileRegex(check.value, check.caseSensitive);
      if ("error" in compiled) return { check, passed: null, reason: compiled.error };
      return compiled.matches(text)
        ? { check, passed: true, reason: `the answer matches /${check.value}/` }
        : {
            check,
            passed: false,
            reason: `the answer does not match /${check.value}/; it was ${quote(text)}`,
          };
    }
  }
}

function describeCalls(calls: TurnObserved["calls"]): string {
  if (calls.length === 0) return "no tool was called";
  return `the calls were ${calls.map((call) => `${call.name}(${canonical(call.input)})`).join(", ")}`;
}

function toolCheck(
  check: Extract<Check, { kind: "tool" }>,
  calls: TurnObserved["calls"],
): CheckResult {
  switch (check.op) {
    case "called": {
      const named = calls.filter((call) => call.name === check.name);
      if (named.some((call) => argsMatch(check.args, call.input))) {
        return { check, passed: true, reason: `${check.name} was called as expected` };
      }
      return {
        check,
        passed: false,
        reason:
          named.length === 0
            ? `${check.name} was not called; ${describeCalls(calls)}`
            : `${check.name} was called, but never with ${canonical(check.args)}; ${describeCalls(named)}`,
      };
    }
    case "not_called": {
      const named = calls.filter((call) => call.name === check.name);
      return named.length === 0
        ? { check, passed: true, reason: `${check.name} was not called` }
        : {
            check,
            passed: false,
            reason: `${check.name} was called ${named.length} time${named.length === 1 ? "" : "s"}`,
          };
    }
    case "max_calls": {
      const counted =
        check.name === undefined ? calls : calls.filter((call) => call.name === check.name);
      const what = check.name ?? "tools";
      return counted.length <= check.count
        ? {
            check,
            passed: true,
            reason: `${what} called ${counted.length} of at most ${check.count} times`,
          }
        : {
            check,
            passed: false,
            reason: `${what} called ${counted.length} times, more than ${check.count}; ${describeCalls(counted)}`,
          };
    }
  }
}

/**
 * The verdict of one deterministic check on what the turn did. A semantic check is not deterministic: it is judged
 * elsewhere, and here it is `null` (not evaluated).
 */
export function runCheck(check: Check, observed: TurnObserved): CheckResult {
  switch (check.kind) {
    case "text":
      return textCheck(check, observed.text);
    case "tool":
      return toolCheck(check, observed.calls);
    case "outcome":
      return check.in.includes(observed.outcome)
        ? { check, passed: true, reason: `the turn ended ${observed.outcome}` }
        : {
            check,
            passed: false,
            reason: `the turn ended ${observed.outcome}, not ${check.in.join(" or ")}`,
          };
    case "semantic":
      return { check, passed: null, reason: "a semantic check is judged, not run here" };
  }
}

/** A case passes when every check passes; one that could not be evaluated makes it `errored`, never `passed`. */
export function caseOutcome(results: readonly CheckResult[]): "passed" | "failed" | "errored" {
  if (results.some((result) => result.passed === null)) return "errored";
  return results.every((result) => result.passed === true) ? "passed" : "failed";
}

/**
 * An eval case's result as the reflector reads it (ADR 0028): how the case came out and, for each check, what was
 * expected, what happened, and a semantic check's level and distribution.
 */
export function describeEvalResult(result: EvalResult): string {
  const lines = [`This turn was eval case "${result.caseName}"; it ${result.outcome}.`];
  if (result.error) lines.push(`Why it could not be checked: ${result.error}`);
  for (const [index, check] of result.checks.entries()) {
    const verdict =
      check.passed === true ? "passed" : check.passed === false ? "FAILED" : "not evaluated";
    lines.push(
      `Check ${index + 1} (${verdict}): expected ${JSON.stringify(check.check)}; ${check.reason}`,
    );
    if (check.semantic) {
      lines.push(
        `  judged level ${check.semantic.level} on −4…4 (score ${check.semantic.score.toFixed(2)}, distribution ${check.semantic.distribution.map((p) => p.toFixed(2)).join(" ")})`,
      );
    }
  }
  return lines.join("\n");
}
