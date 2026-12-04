// Evals (ADR 0027): suites of test cases next to a chat prompt, run as real turns and checked. `/v1/evals*`, all of
// them need the `admin` scope. A repository keeps its suites as YAML files: `import` them, `run` them, `get` the run.

import type { EvalImportResult, EvalRunWithResults } from "@kerby/contracts/tenant";
import {
  EvalImportResultSchema,
  EvalRunWithResultsSchema,
  type StartEvalRunRequestSchema,
} from "@kerby/contracts/tenant";
import { z } from "zod";
import { segment, type Transport } from "../http.ts";

type RequestOptions = { signal?: AbortSignal };

/** What to run a suite against: a published version, a label (resolved when the run starts), or the draft as it is now. */
export type EvalRunTarget = z.input<typeof StartEvalRunRequestSchema>["target"];

const StartedSchema = z.object({ id: z.uuid() });

/** How often `wait` looks at a run. */
const WAIT_POLL_MS = 1_000;

export class Evals {
  readonly #http: Transport;

  constructor(http: Transport) {
    this.#http = http;
  }

  /**
   * Makes the suite named in the YAML file hold exactly its cases, by name (added, changed, removed), creating the suite
   * when the prompt has none by that name: `POST /v1/evals/suites/import`. Needs the `admin` scope. Errors:
   * `invalid_file` (the message names the case and field), `not_found` (no such chat prompt), `storage_quota_exceeded`.
   */
  import(yaml: string, options: RequestOptions = {}): Promise<EvalImportResult> {
    return this.#http.request({
      method: "POST",
      path: "/v1/evals/suites/import",
      text: { body: yaml, contentType: "application/yaml" },
      signal: options.signal,
      schema: EvalImportResultSchema,
    });
  }

  /**
   * The suite as its YAML file: `GET /v1/evals/suites/:id/export`. The same suite is the same bytes, so a repository can
   * keep it and diff it. Needs the `admin` scope.
   */
  export(suiteId: string, options: RequestOptions = {}): Promise<string> {
    return this.#http.requestText({
      method: "GET",
      path: `/v1/evals/suites/${segment(suiteId)}/export`,
      signal: options.signal,
    });
  }

  /**
   * Starts a run of the suite against `target`; each case runs as a real turn: `POST /v1/evals/suites/:id/runs`. Answers
   * the run's id at once. Needs the `admin` scope. Errors: `not_found` (no such version or label), `invalid_model` (no
   * key for the prompt's model or a semantic check's grader).
   */
  async run(suiteId: string, target: EvalRunTarget, options: RequestOptions = {}): Promise<string> {
    const { id } = await this.#http.request({
      method: "POST",
      path: `/v1/evals/suites/${segment(suiteId)}/runs`,
      body: { target },
      signal: options.signal,
      schema: StartedSchema,
    });
    return id;
  }

  /** A run and each case's result so far: `GET /v1/evals/runs/:id`. Needs the `admin` scope. */
  get(runId: string, options: RequestOptions = {}): Promise<EvalRunWithResults> {
    return this.#http.request({
      method: "GET",
      path: `/v1/evals/runs/${segment(runId)}`,
      signal: options.signal,
      schema: EvalRunWithResultsSchema,
    });
  }

  /** `get` until the run is `completed` or `failed`. A case's turn is a real turn: allow minutes, not seconds. */
  async wait(
    runId: string,
    options: RequestOptions & { timeoutMs?: number } = {},
  ): Promise<EvalRunWithResults> {
    const deadline = Date.now() + (options.timeoutMs ?? 30 * 60 * 1000);
    for (;;) {
      const run = await this.get(runId, options);
      if (run.status === "completed" || run.status === "failed") return run;
      if (Date.now() > deadline) throw new Error(`eval run ${runId} is still ${run.status}`);
      await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
    }
  }
}
