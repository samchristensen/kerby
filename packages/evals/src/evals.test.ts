import type { EvalCaseBody, EvalSuiteFile } from "@kerby/contracts";
import { MAX_EVAL_CASES_PER_SUITE, MAX_EVAL_SUITES_PER_PROMPT } from "@kerby/contracts";
import { insertConversation } from "@kerby/conversations";
import { createTestTenant } from "@kerby/conversations/testing";
import { StorageQuotaExceededError } from "@kerby/prompts";
import { describe, expect, it } from "vitest";
import {
  createCase,
  createSuite,
  deleteCase,
  deleteSuite,
  EvalCaseTooLargeError,
  EvalFileError,
  EvalLimitError,
  EvalNameTakenError,
  EvalNotFoundError,
  exportSuite,
  getRun,
  getSuite,
  importSuite,
  insertRunInTx,
  listRuns,
  listSuites,
  readEvalSettings,
  recordResult,
  renameSuite,
  startRun,
  suiteFromYaml,
  suiteToYaml,
  updateCase,
  updateEvalSettings,
} from "./index.ts";

const QUOTA = { storageBytes: 1024 ** 3 };

const body = (name: string, question = "Which NFL team plays in Minnesota?"): EvalCaseBody => ({
  name,
  input: { messages: [{ role: "user", text: question }], variables: {} },
  fixtures: [],
  checks: [{ kind: "text", op: "contains", value: "Vikings", caseSensitive: false }],
});

describe("suites and cases", () => {
  it("creates, lists, renames and deletes suites and cases, each name unique where it lives", async () => {
    await using tenant = await createTestTenant();
    const suite = await createSuite(tenant.db, { prompt: "support", name: "smoke" });
    expect(suite).toMatchObject({ prompt: "support", name: "smoke", caseCount: 0 });
    await expect(createSuite(tenant.db, { prompt: "support", name: "smoke" })).rejects.toThrow(
      EvalNameTakenError,
    );
    // Another prompt may use the name.
    await createSuite(tenant.db, { prompt: "sales", name: "smoke" });
    expect((await listSuites(tenant.db, "support")).map((s) => s.name)).toEqual(["smoke"]);
    expect(await listSuites(tenant.db)).toHaveLength(2);

    const conversation = await insertConversation(tenant.db, {
      integrationId: null,
      model: "m",
      system: "",
    });
    const made = await createCase(
      tenant.db,
      suite.id,
      { ...body("nfl"), source: { conversationId: conversation.id, seq: 1 } },
      QUOTA,
    );
    expect(made.source).toEqual({ conversationId: conversation.id, seq: 1 });
    await expect(createCase(tenant.db, suite.id, body("nfl"), QUOTA)).rejects.toThrow(
      EvalNameTakenError,
    );
    const edited = await updateCase(tenant.db, made.id, { name: "minnesota" }, QUOTA);
    expect(edited.name).toBe("minnesota");
    expect(edited.checks).toEqual(made.checks);
    expect((await getSuite(tenant.db, suite.id))?.cases.map((c) => c.name)).toEqual(["minnesota"]);

    expect((await renameSuite(tenant.db, suite.id, "regressions")).name).toBe("regressions");
    await deleteCase(tenant.db, made.id);
    await expect(deleteCase(tenant.db, made.id)).rejects.toThrow(EvalNotFoundError);
    await deleteSuite(tenant.db, suite.id);
    expect(await getSuite(tenant.db, suite.id)).toBeUndefined();
    await expect(createCase(tenant.db, suite.id, body("x"), QUOTA)).rejects.toThrow(
      EvalNotFoundError,
    );
  });

  it("caps suites per prompt, cases per suite, a case's size and the tenant's stored bytes", async () => {
    await using tenant = await createTestTenant();
    await tenant.db.query(
      `insert into eval_suites (prompt_name, name) select 'support', 's' || n from generate_series(1, $1) n`,
      [MAX_EVAL_SUITES_PER_PROMPT],
    );
    await expect(createSuite(tenant.db, { prompt: "support", name: "more" })).rejects.toThrow(
      EvalLimitError,
    );
    const suite = await createSuite(tenant.db, { prompt: "sales", name: "smoke" });
    await tenant.db.query(
      `insert into eval_cases (suite_id, name, input, bytes)
       select $1, 'c' || n, '{}'::jsonb, 0 from generate_series(1, $2) n`,
      [suite.id, MAX_EVAL_CASES_PER_SUITE],
    );
    await expect(createCase(tenant.db, suite.id, body("more"), QUOTA)).rejects.toThrow(
      EvalLimitError,
    );
    await tenant.db.query("delete from eval_cases");

    const huge = body("huge", "x".repeat(30_000));
    huge.input.messages.unshift({ role: "user", text: "y".repeat(30_000) });
    huge.input.messages.unshift({ role: "assistant", text: "z".repeat(10_000) });
    await expect(createCase(tenant.db, suite.id, huge, QUOTA)).rejects.toThrow(
      EvalCaseTooLargeError,
    );
    // A case counts against the quota, like a prompt body.
    const made = await createCase(tenant.db, suite.id, body("first"), QUOTA);
    expect(made.name).toBe("first");
    await expect(
      createCase(tenant.db, suite.id, body("second"), { storageBytes: 100 }),
    ).rejects.toThrow(StorageQuotaExceededError);
  });
});

describe("the suite file", () => {
  const file: EvalSuiteFile = {
    version: 1,
    prompt: "support",
    suite: "smoke",
    cases: [
      body("nfl"),
      {
        name: "refund",
        input: {
          messages: [
            { role: "user", text: "I bought a jacket" },
            { role: "assistant", text: "How can I help?" },
            { role: "user", text: "Refund it, order 1234" },
          ],
          variables: { tone: "warm" },
        },
        fixtures: [
          {
            tool: "shop__lookup_order",
            args: { id: "1234" },
            result: { text: '{"status":"delivered"}', isError: false },
          },
        ],
        checks: [
          { kind: "tool", op: "called", name: "shop__lookup_order", args: { id: "1234" } },
          { kind: "tool", op: "not_called", name: "shop__refund" },
          { kind: "outcome", in: ["completed"] },
          { kind: "semantic", expected: "Offers a refund within policy", pass: 3 },
        ],
      },
    ],
  };

  it("imports, exports the same bytes, and re-imports to no change", async () => {
    await using tenant = await createTestTenant();
    const yaml = suiteToYaml(file);
    const imported = await importSuite(tenant.db, suiteFromYaml(yaml), QUOTA);
    expect(imported).toMatchObject({ added: ["nfl", "refund"], changed: [], removed: [] });
    const exported = await exportSuite(tenant.db, imported.suite.id);
    if (!exported) throw new Error("no export");
    expect(suiteToYaml(exported)).toBe(yaml);
    // The same file again changes nothing.
    expect(await importSuite(tenant.db, suiteFromYaml(yaml), QUOTA)).toMatchObject({
      added: [],
      changed: [],
      removed: [],
    });
  });

  it("replaces cases by name in one transaction: added, changed, removed", async () => {
    await using tenant = await createTestTenant();
    const first = await importSuite(tenant.db, file, QUOTA);
    const nfl = (await getSuite(tenant.db, first.suite.id))?.cases.find((c) => c.name === "nfl");
    const next: EvalSuiteFile = {
      ...file,
      cases: [
        {
          ...body("nfl"),
          checks: [{ kind: "text", op: "equals", value: "Vikings", caseSensitive: true }],
        },
        body("weather", "What is the weather in Oslo?"),
      ],
    };
    expect(await importSuite(tenant.db, next, QUOTA)).toMatchObject({
      added: ["weather"],
      changed: ["nfl"],
      removed: ["refund"],
    });
    const after = await getSuite(tenant.db, first.suite.id);
    // A changed case keeps its id, so its results and links stay with it.
    expect(after?.cases.find((c) => c.name === "nfl")?.id).toBe(nfl?.id);
    expect(after?.cases.map((c) => c.name)).toEqual(["nfl", "weather"]);

    // Over the quota, nothing of the import is kept.
    const bigger: EvalSuiteFile = { ...file, cases: [...next.cases, body("one more")] };
    await expect(importSuite(tenant.db, bigger, { storageBytes: 10 })).rejects.toThrow(
      StorageQuotaExceededError,
    );
    expect((await getSuite(tenant.db, first.suite.id))?.cases.map((c) => c.name)).toEqual([
      "nfl",
      "weather",
    ]);
  });

  it("names the case and the field of an invalid file", () => {
    const bad = suiteToYaml(file).replace("op: not_called", "op: never_called");
    expect(() => suiteFromYaml(bad)).toThrow(EvalFileError);
    expect(() => suiteFromYaml(bad)).toThrow(/case "refund" checks\[1\]/);
    expect(() => suiteFromYaml("version: 2\nprompt: x\nsuite: y\ncases: []\n")).toThrow(/version/);
    expect(() => suiteFromYaml("cases: [\n")).toThrow(/not YAML/);
    const twice = suiteToYaml(file).replace("name: refund", "name: nfl");
    expect(() => suiteFromYaml(twice)).toThrow(/unique/);
  });
});

describe("runs", () => {
  it("starts a run with its suite's cases, records each result once, and completes on the last", async () => {
    await using tenant = await createTestTenant();
    const suite = await createSuite(tenant.db, { prompt: "support", name: "smoke" });
    const a = await createCase(tenant.db, suite.id, body("a"), QUOTA);
    const b = await createCase(tenant.db, suite.id, body("b"), QUOTA);
    const run = await tenant.db.transaction((tx) =>
      insertRunInTx(tx, {
        suiteId: suite.id,
        target: { name: "support", version: 1 },
        body: { kind: "chat", text: "Be brief.", guardrails: [], tools: [], variables: [] },
        createdBy: "user:1",
        storageBytes: QUOTA.storageBytes,
      }),
    );
    expect(run).toMatchObject({ status: "pending", total: 2 });
    expect((await startRun(tenant.db, run.id)).map((c) => c.id)).toEqual([a.id, b.id]);
    expect((await getRun(tenant.db, run.id))?.status).toBe("running");

    const result = {
      runId: run.id,
      conversationId: null,
      seq: null,
      checks: [],
      error: null,
    };
    expect(
      await recordResult(tenant.db, { ...result, caseId: a.id, caseName: "a", outcome: "passed" }),
    ).toBe(true);
    // A retried case task records nothing more.
    expect(
      await recordResult(tenant.db, { ...result, caseId: a.id, caseName: "a", outcome: "failed" }),
    ).toBe(false);
    expect((await getRun(tenant.db, run.id))?.status).toBe("running");
    await recordResult(tenant.db, { ...result, caseId: b.id, caseName: "b", outcome: "errored" });
    const done = await getRun(tenant.db, run.id);
    expect(done).toMatchObject({ status: "completed", passed: 1, failed: 0, errored: 1 });
    expect(done?.finishedAt).not.toBeNull();
    expect(done?.results.map((r) => [r.caseName, r.outcome])).toEqual([
      ["a", "passed"],
      ["b", "errored"],
    ]);
    expect((await listRuns(tenant.db, suite.id)).map((r) => r.id)).toEqual([run.id]);
  });

  it("keeps the grader model, defaulting to the one it is given", async () => {
    await using tenant = await createTestTenant();
    expect(await readEvalSettings(tenant.db, "typesafe/jev-latest")).toEqual({
      graderModel: "typesafe/jev-latest",
      updatedAt: null,
    });
    expect(
      (
        await updateEvalSettings(
          tenant.db,
          { graderModel: "opencode/judge" },
          "typesafe/jev-latest",
        )
      ).graderModel,
    ).toBe("opencode/judge");
  });
});
