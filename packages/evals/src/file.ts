// A suite as a file (ADR 0027): YAML a repository keeps next to its code. Export is stable (the same suite is the same
// bytes, so a diff shows only what changed); import parses at the boundary and names the case and field that is wrong.
import { type EvalSuiteFile, EvalSuiteFileSchema } from "@kerby/contracts";
import { parse, stringify } from "yaml";
import { EvalFileError } from "./errors.ts";

/** A value with its object keys sorted, at every depth: stored JSON keeps no key order. */
export function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
  );
}

/**
 * @public The suite's file as YAML, the same bytes for the same suite: every field in the schema's order (parsing emits
 * that order, whatever order the database kept), `args` sorted by key, and no line folding.
 */
export function suiteToYaml(file: EvalSuiteFile): string {
  const ordered = EvalSuiteFileSchema.parse(file);
  const cases = ordered.cases.map((body) => ({
    ...body,
    fixtures: body.fixtures.map((fixture) =>
      fixture.args === undefined ? fixture : { ...fixture, args: sorted(fixture.args) },
    ),
    checks: body.checks.map((check) =>
      "args" in check && check.args !== undefined ? { ...check, args: sorted(check.args) } : check,
    ),
  }));
  return stringify({ ...ordered, cases }, { lineWidth: 0 });
}

/** Where an issue is, in the words of the file: the case by its name, then the field. */
function where(path: readonly PropertyKey[], raw: unknown): string {
  if (path[0] !== "cases" || typeof path[1] !== "number") {
    return path.length === 0 ? "the file" : path.map(String).join(".");
  }
  const cases = (raw as { cases?: unknown }).cases;
  const named = Array.isArray(cases)
    ? (cases[path[1]] as { name?: unknown } | undefined)
    : undefined;
  const label = typeof named?.name === "string" ? `case "${named.name}"` : `case ${path[1] + 1}`;
  const rest = path
    .slice(2)
    .map((part) => (typeof part === "number" ? `[${part}]` : `.${String(part)}`))
    .join("");
  return rest === "" ? label : `${label} ${rest.replace(/^\./, "")}`;
}

/** @public Parse a suite file; anything wrong is an `EvalFileError` naming the case and the field. */
export function suiteFromYaml(text: string): EvalSuiteFile {
  let raw: unknown;
  try {
    raw = parse(text, { maxAliasCount: 0 });
  } catch (error) {
    throw new EvalFileError(`the file is not YAML: ${(error as Error).message}`, { cause: error });
  }
  const parsed = EvalSuiteFileSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .slice(0, 10)
      .map((issue) => `${where(issue.path, raw)}: ${issue.message}`);
    throw new EvalFileError(`the suite file is invalid: ${problems.join("; ")}`);
  }
  return parsed.data;
}
