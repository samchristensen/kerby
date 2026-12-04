// The eval tables (ADR 0027). Suites and cases are bounded (`MAX_EVAL_*`), and a case's stored size counts against the
// tenant's storage quota as a prompt body does. A run records each case's result once, however often its task runs, and
// the result that completes the count completes the run, in the same transaction.
import {
  type CheckResult,
  type EvalCase,
  type EvalCaseBody,
  type EvalImportResult,
  type EvalOutcome,
  type EvalResult,
  type EvalRun,
  type EvalRunWithResults,
  type EvalSettings,
  type EvalSuite,
  type EvalSuiteFile,
  type EvalSuiteWithCases,
  type EvalTarget,
  MAX_EVAL_CASE_BYTES,
  MAX_EVAL_CASES_PER_SUITE,
  MAX_EVAL_SUITES_PER_PROMPT,
  type PromptBody,
} from "@kerby/contracts";
import { isUuid, type TenantDb, type TenantQueryable, type TenantTx } from "@kerby/db";
import { errorCode } from "@kerby/observability";
import { StorageQuotaExceededError, storedBytes } from "@kerby/prompts";
import {
  EvalCaseTooLargeError,
  EvalLimitError,
  EvalNameTakenError,
  EvalNotFoundError,
} from "./errors.ts";
import { sorted } from "./file.ts";

/** `limits.storageBytes` of the tenant, or the service's default. */
type Quota = { storageBytes: number };

type SuiteRow = {
  id: string;
  prompt_name: string;
  name: string;
  case_count: number;
  created_at: Date;
  updated_at: Date;
};

type CaseRow = {
  id: string;
  suite_id: string;
  name: string;
  input: EvalCase["input"];
  fixtures: EvalCase["fixtures"];
  checks: EvalCase["checks"];
  bytes: number;
  source_conversation_id: string | null;
  source_seq: number | null;
  created_at: Date;
  updated_at: Date;
};

type RunRow = {
  id: string;
  suite_id: string;
  target: EvalTarget;
  status: EvalRun["status"];
  total: number;
  passed: number;
  failed: number;
  errored: number;
  error: string | null;
  created_by: string;
  created_at: Date;
  finished_at: Date | null;
  lesson_id: string | null;
  baseline: EvalRun["baseline"];
};

type ResultRow = {
  case_id: string | null;
  case_name: string;
  conversation_id: string | null;
  seq: number | null;
  outcome: EvalOutcome;
  checks: CheckResult[];
  error: string | null;
  created_at: Date;
};

const SUITE_COLUMNS = `s.id, s.prompt_name, s.name, s.created_at, s.updated_at,
  (select count(*)::int from eval_cases c where c.suite_id = s.id) as case_count`;
const CASE_COLUMNS =
  "id, suite_id, name, input, fixtures, checks, bytes, source_conversation_id, source_seq, created_at, updated_at";
const RUN_COLUMNS =
  "id, suite_id, target, status, total, passed, failed, errored, error, created_by, created_at, finished_at, lesson_id, baseline";
const RESULT_COLUMNS =
  "case_id, case_name, conversation_id, seq, outcome, checks, error, created_at";

const suiteFromRow = (row: SuiteRow): EvalSuite => ({
  id: row.id,
  prompt: row.prompt_name,
  name: row.name,
  caseCount: row.case_count,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

const caseFromRow = (row: CaseRow): EvalCase => ({
  id: row.id,
  suiteId: row.suite_id,
  name: row.name,
  input: row.input,
  fixtures: row.fixtures,
  checks: row.checks,
  source:
    row.source_conversation_id === null || row.source_seq === null
      ? null
      : { conversationId: row.source_conversation_id, seq: row.source_seq },
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

const runFromRow = (row: RunRow): EvalRun => ({
  id: row.id,
  suiteId: row.suite_id,
  target: row.target,
  status: row.status,
  total: row.total,
  passed: row.passed,
  failed: row.failed,
  errored: row.errored,
  error: row.error,
  createdBy: row.created_by,
  createdAt: row.created_at.toISOString(),
  finishedAt: row.finished_at?.toISOString() ?? null,
  lessonId: row.lesson_id,
  baseline: row.baseline,
});

const resultFromRow = (row: ResultRow): EvalResult => ({
  caseId: row.case_id,
  caseName: row.case_name,
  conversationId: row.conversation_id,
  seq: row.seq,
  outcome: row.outcome,
  checks: row.checks,
  error: row.error,
  createdAt: row.created_at.toISOString(),
});

/** What a case stores, as the quota and the size cap count it. */
function caseBytes(body: Pick<EvalCaseBody, "input" | "fixtures" | "checks">): number {
  const bytes = Buffer.byteLength(
    JSON.stringify({ input: body.input, fixtures: body.fixtures, checks: body.checks }),
  );
  if (bytes > MAX_EVAL_CASE_BYTES) {
    throw new EvalCaseTooLargeError(
      `a case's input, fixtures and checks are at most ${MAX_EVAL_CASE_BYTES} bytes, not ${bytes}`,
    );
  }
  return bytes;
}

function refuseOverQuota(stored: number, adding: number, quota: Quota): void {
  if (adding <= 0 || stored + adding <= quota.storageBytes) return;
  throw new StorageQuotaExceededError(
    `the tenant stores ${stored} bytes and these cases add ${adding}, past its storage quota of ${quota.storageBytes} bytes; delete conversations or cases, or ask the operator to raise limits.storageBytes`,
  );
}

function nameTaken(error: unknown, what: string): unknown {
  return errorCode(error) === "23505"
    ? new EvalNameTakenError(`another ${what} has that name`)
    : error;
}

async function suiteRow(db: TenantQueryable, id: string): Promise<SuiteRow | undefined> {
  if (!isUuid(id)) return undefined;
  const { rows } = await db.query<SuiteRow>(
    `select ${SUITE_COLUMNS} from eval_suites s where s.id = $1`,
    [id],
  );
  return rows[0];
}

/** @public A suite of a chat prompt. At most `MAX_EVAL_SUITES_PER_PROMPT` per prompt; a name is unique per prompt. */
export async function createSuite(
  db: TenantDb,
  input: { prompt: string; name: string },
): Promise<EvalSuite> {
  return db.transaction(async (tx) => {
    // Creations serialize, so two at once cannot both take the last place under the limit.
    await tx.query("select pg_advisory_xact_lock(hashtext('kerby.eval_suites.create'))");
    const { rows } = await tx.query<{ count: number }>(
      "select count(*)::int as count from eval_suites where prompt_name = $1",
      [input.prompt],
    );
    if ((rows[0]?.count ?? 0) >= MAX_EVAL_SUITES_PER_PROMPT) {
      throw new EvalLimitError(
        `a prompt keeps at most ${MAX_EVAL_SUITES_PER_PROMPT} suites: delete one first`,
      );
    }
    const inserted = await tx
      .query<{ id: string }>(
        "insert into eval_suites (prompt_name, name) values ($1, $2) returning id",
        [input.prompt, input.name],
      )
      .catch((error: unknown) => {
        throw nameTaken(error, "suite of this prompt");
      });
    const id = inserted.rows[0]?.id;
    const row = id ? await suiteRow(tx, id) : undefined;
    if (!row) throw new Error("inserting a suite returned no row");
    return suiteFromRow(row);
  });
}

/** @public The suites of one chat prompt (or of every prompt), by name. */
export async function listSuites(db: TenantQueryable, prompt?: string): Promise<EvalSuite[]> {
  const { rows } = await db.query<SuiteRow>(
    `select ${SUITE_COLUMNS} from eval_suites s
      where $1::text is null or s.prompt_name = $1
      order by s.prompt_name, s.name`,
    [prompt ?? null],
  );
  return rows.map(suiteFromRow);
}

/** @public A suite and its cases, by name; undefined if there is none with that id. */
export async function getSuite(
  db: TenantQueryable,
  id: string,
): Promise<EvalSuiteWithCases | undefined> {
  const row = await suiteRow(db, id);
  if (!row) return undefined;
  const { rows } = await db.query<CaseRow>(
    `select ${CASE_COLUMNS} from eval_cases where suite_id = $1 order by name`,
    [id],
  );
  return { ...suiteFromRow(row), cases: rows.map(caseFromRow) };
}

/** @public Rename a suite; the new name must be free among the prompt's suites. */
export async function renameSuite(
  db: TenantQueryable,
  id: string,
  name: string,
): Promise<EvalSuite> {
  if (!isUuid(id)) throw new EvalNotFoundError("suite not found");
  const { rowCount } = await db
    .query("update eval_suites set name = $2, updated_at = now() where id = $1", [id, name])
    .catch((error: unknown) => {
      throw nameTaken(error, "suite of this prompt");
    });
  const row = rowCount > 0 ? await suiteRow(db, id) : undefined;
  if (!row) throw new EvalNotFoundError("suite not found");
  return suiteFromRow(row);
}

/** @public Delete a suite, its cases and its runs. */
export async function deleteSuite(db: TenantQueryable, id: string): Promise<void> {
  if (!isUuid(id)) throw new EvalNotFoundError("suite not found");
  const { rowCount } = await db.query("delete from eval_suites where id = $1", [id]);
  if (rowCount === 0) throw new EvalNotFoundError("suite not found");
}

/** Lock a suite (so case writes to it serialize) and count its cases. */
async function lockSuite(tx: TenantTx, suiteId: string): Promise<number> {
  if (!isUuid(suiteId)) throw new EvalNotFoundError("suite not found");
  const { rows } = await tx.query<{ id: string }>(
    "select id from eval_suites where id = $1 for update",
    [suiteId],
  );
  if (!rows[0]) throw new EvalNotFoundError("suite not found");
  const counted = await tx.query<{ count: number }>(
    "select count(*)::int as count from eval_cases where suite_id = $1",
    [suiteId],
  );
  return counted.rows[0]?.count ?? 0;
}

async function insertCase(
  tx: TenantTx,
  suiteId: string,
  body: EvalCaseBody,
  bytes: number,
  source: { conversationId: string; seq: number } | undefined,
): Promise<CaseRow> {
  const { rows } = await tx
    .query<CaseRow>(
      `insert into eval_cases (suite_id, name, input, fixtures, checks, bytes, source_conversation_id, source_seq)
       values ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7, $8)
       returning ${CASE_COLUMNS}`,
      [
        suiteId,
        body.name,
        JSON.stringify(body.input),
        JSON.stringify(body.fixtures),
        JSON.stringify(body.checks),
        bytes,
        source?.conversationId ?? null,
        source?.seq ?? null,
      ],
    )
    .catch((error: unknown) => {
      throw nameTaken(error, "case of this suite");
    });
  const row = rows[0];
  if (!row) throw new Error("inserting a case returned no row");
  return row;
}

/** @public Add a case to a suite: at most `MAX_EVAL_CASES_PER_SUITE`, and its bytes within the tenant's quota. */
export async function createCase(
  db: TenantDb,
  suiteId: string,
  body: EvalCaseBody & { source?: { conversationId: string; seq: number } | undefined },
  quota: Quota,
): Promise<EvalCase> {
  const bytes = caseBytes(body);
  return db.transaction(async (tx) => {
    const count = await lockSuite(tx, suiteId);
    if (count >= MAX_EVAL_CASES_PER_SUITE) {
      throw new EvalLimitError(
        `a suite keeps at most ${MAX_EVAL_CASES_PER_SUITE} cases: delete one first`,
      );
    }
    refuseOverQuota(await storedBytes(tx), bytes, quota);
    // A turn saved as a case keeps a link to it while the conversation exists; one that is gone is no source.
    let source = body.source;
    if (source) {
      const exists = await tx.query("select 1 from conversations where id = $1", [
        source.conversationId,
      ]);
      if (exists.rowCount === 0) source = undefined;
    }
    const row = await insertCase(tx, suiteId, body, bytes, source);
    await tx.query("update eval_suites set updated_at = now() where id = $1", [suiteId]);
    return caseFromRow(row);
  });
}

/** @public One case; undefined if there is none with that id. */
export async function getCase(db: TenantQueryable, id: string): Promise<EvalCase | undefined> {
  if (!isUuid(id)) return undefined;
  const { rows } = await db.query<CaseRow>(`select ${CASE_COLUMNS} from eval_cases where id = $1`, [
    id,
  ]);
  return rows[0] ? caseFromRow(rows[0]) : undefined;
}

/** @public Change any part of a case; a case that grows counts against the quota. */
export async function updateCase(
  db: TenantDb,
  id: string,
  patch: { [K in keyof EvalCaseBody]?: EvalCaseBody[K] | undefined },
  quota: Quota,
): Promise<EvalCase> {
  if (!isUuid(id)) throw new EvalNotFoundError("case not found");
  return db.transaction(async (tx) => {
    const { rows } = await tx.query<CaseRow>(
      `select ${CASE_COLUMNS} from eval_cases where id = $1 for update`,
      [id],
    );
    const current = rows[0];
    if (!current) throw new EvalNotFoundError("case not found");
    const next: EvalCaseBody = {
      name: patch.name ?? current.name,
      input: patch.input ?? current.input,
      fixtures: patch.fixtures ?? current.fixtures,
      checks: patch.checks ?? current.checks,
    };
    const bytes = caseBytes(next);
    refuseOverQuota(await storedBytes(tx), bytes - current.bytes, quota);
    const updated = await tx
      .query<CaseRow>(
        `update eval_cases
            set name = $2, input = $3::jsonb, fixtures = $4::jsonb, checks = $5::jsonb, bytes = $6, updated_at = now()
          where id = $1
         returning ${CASE_COLUMNS}`,
        [
          id,
          next.name,
          JSON.stringify(next.input),
          JSON.stringify(next.fixtures),
          JSON.stringify(next.checks),
          bytes,
        ],
      )
      .catch((error: unknown) => {
        throw nameTaken(error, "case of this suite");
      });
    const row = updated.rows[0];
    if (!row) throw new EvalNotFoundError("case not found");
    await tx.query("update eval_suites set updated_at = now() where id = $1", [row.suite_id]);
    return caseFromRow(row);
  });
}

/** @public Delete a case; past runs keep its results by name. */
export async function deleteCase(db: TenantQueryable, id: string): Promise<void> {
  if (!isUuid(id)) throw new EvalNotFoundError("case not found");
  const { rowCount } = await db.query("delete from eval_cases where id = $1", [id]);
  if (rowCount === 0) throw new EvalNotFoundError("case not found");
}

/** A case's body as a file holds it, in a fixed key order, for comparing and exporting. */
function fileCase(body: EvalCaseBody): EvalCaseBody {
  return {
    name: body.name,
    input: { messages: body.input.messages, variables: body.input.variables },
    fixtures: body.fixtures,
    checks: body.checks,
  };
}

const sameCase = (a: EvalCaseBody, b: EvalCaseBody): boolean =>
  JSON.stringify(sorted(fileCase(a))) === JSON.stringify(sorted(fileCase(b)));

/**
 * @public Make the prompt's suite named in `file` hold exactly the file's cases, by name, in one transaction: a case it
 * lacks is added, one that differs is replaced, one it no longer has is removed. The suite is made if there is none.
 */
export async function importSuite(
  db: TenantDb,
  file: EvalSuiteFile,
  quota: Quota,
): Promise<EvalImportResult> {
  const sizes = new Map(file.cases.map((body) => [body.name, caseBytes(body)]));
  const result = await db.transaction(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext('kerby.eval_suites.create'))");
    let found = await tx.query<{ id: string }>(
      "select id from eval_suites where prompt_name = $1 and name = $2",
      [file.prompt, file.suite],
    );
    if (!found.rows[0]) {
      const { rows } = await tx.query<{ count: number }>(
        "select count(*)::int as count from eval_suites where prompt_name = $1",
        [file.prompt],
      );
      if ((rows[0]?.count ?? 0) >= MAX_EVAL_SUITES_PER_PROMPT) {
        throw new EvalLimitError(
          `a prompt keeps at most ${MAX_EVAL_SUITES_PER_PROMPT} suites: delete one first`,
        );
      }
      found = await tx.query<{ id: string }>(
        "insert into eval_suites (prompt_name, name) values ($1, $2) returning id",
        [file.prompt, file.suite],
      );
    }
    const suiteId = found.rows[0]?.id;
    if (!suiteId) throw new Error("finding or making a suite returned no row");
    await lockSuite(tx, suiteId);
    const { rows: existing } = await tx.query<CaseRow>(
      `select ${CASE_COLUMNS} from eval_cases where suite_id = $1`,
      [suiteId],
    );
    const byName = new Map(existing.map((row) => [row.name, row]));
    const wanted = new Set(file.cases.map((body) => body.name));
    const added: string[] = [];
    const changed: string[] = [];
    const removed: string[] = [];
    let delta = 0;
    for (const row of existing) {
      if (wanted.has(row.name)) continue;
      await tx.query("delete from eval_cases where id = $1", [row.id]);
      removed.push(row.name);
      delta -= row.bytes;
    }
    for (const body of file.cases) {
      const bytes = sizes.get(body.name) ?? 0;
      const row = byName.get(body.name);
      if (!row) {
        await insertCase(tx, suiteId, body, bytes, undefined);
        added.push(body.name);
        delta += bytes;
      } else if (!sameCase(caseFromRow(row), body)) {
        await tx.query(
          `update eval_cases set input = $2::jsonb, fixtures = $3::jsonb, checks = $4::jsonb, bytes = $5,
                  updated_at = now()
            where id = $1`,
          [
            row.id,
            JSON.stringify(body.input),
            JSON.stringify(body.fixtures),
            JSON.stringify(body.checks),
            bytes,
          ],
        );
        changed.push(body.name);
        delta += bytes - row.bytes;
      }
    }
    // Counted once the whole change is known: the bytes it stores now, past what it stored before.
    if (delta > 0) refuseOverQuota((await storedBytes(tx)) - delta, delta, quota);
    if (added.length + changed.length + removed.length > 0) {
      await tx.query("update eval_suites set updated_at = now() where id = $1", [suiteId]);
    }
    const row = await suiteRow(tx, suiteId);
    if (!row) throw new Error("the imported suite is gone");
    return { suite: suiteFromRow(row), added, changed, removed };
  });
  return result;
}

/** @public The suite as its file: no ids, cases by name, each in a fixed key order (ADR 0027). */
export async function exportSuite(
  db: TenantQueryable,
  id: string,
): Promise<EvalSuiteFile | undefined> {
  const suite = await getSuite(db, id);
  if (!suite) return undefined;
  return {
    version: 1,
    prompt: suite.prompt,
    suite: suite.name,
    cases: suite.cases.map(fileCase),
  };
}

/**
 * @public Record a run of a suite in the caller's transaction (which also spawns its task): its target and the prompt body
 * it resolved to, and how many cases it has now.
 */
export async function insertRunInTx(
  tx: TenantTx,
  input: {
    suiteId: string;
    target: EvalTarget;
    body: PromptBody;
    createdBy: string;
    /** The tenant's storage quota now: each case's messages are posted against it. */
    storageBytes: number;
    /** Only these cases of the suite; every case when absent. */
    caseIds?: readonly string[];
    /** The lesson the run measures, and for a re-run of its case the outcome before (ADR 0028). */
    lessonId?: string;
    baseline?: EvalRun["baseline"];
  },
): Promise<EvalRun> {
  const { rows } = await tx.query<RunRow>(
    `insert into eval_runs (suite_id, target, body, total, created_by, storage_bytes, case_ids, lesson_id, baseline)
     values ($1, $2::jsonb, $3::jsonb,
             (select count(*) from eval_cases where suite_id = $1 and ($6::uuid[] is null or id = any($6::uuid[]))),
             $4, $5, $6::uuid[], $7, $8::jsonb)
     returning ${RUN_COLUMNS}`,
    [
      input.suiteId,
      JSON.stringify(input.target),
      JSON.stringify(input.body),
      input.createdBy,
      input.storageBytes,
      input.caseIds ?? null,
      input.lessonId ?? null,
      input.baseline ? JSON.stringify(input.baseline) : null,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("inserting a run returned no row");
  return runFromRow(row);
}

/** @public What a run's tasks need: its suite, target and the prompt body every case renders. */
export async function readRunSpec(
  db: TenantQueryable,
  runId: string,
): Promise<
  | {
      suiteId: string;
      target: EvalTarget;
      body: PromptBody;
      status: EvalRun["status"];
      storageBytes: number;
      /** The lesson the run measures, if it does (ADR 0028). */
      lessonId: string | null;
    }
  | undefined
> {
  if (!isUuid(runId)) return undefined;
  const { rows } = await db.query<{
    suite_id: string;
    target: EvalTarget;
    body: PromptBody;
    status: EvalRun["status"];
    storage_bytes: string;
    lesson_id: string | null;
  }>(
    "select suite_id, target, body, status, storage_bytes, lesson_id from eval_runs where id = $1",
    [runId],
  );
  const row = rows[0];
  return row
    ? {
        suiteId: row.suite_id,
        target: row.target,
        body: row.body,
        status: row.status,
        storageBytes: Number(row.storage_bytes),
        lessonId: row.lesson_id,
      }
    : undefined;
}

/** @public A case's conversation in a run, with the fixtures and checks the case had when the run reached it. */
export type EvalConversation = {
  conversationId: string;
  runId: string;
  caseId: string | null;
  caseName: string;
  input: EvalCase["input"];
  fixtures: EvalCase["fixtures"];
  checks: EvalCase["checks"];
};

/** @public Record that `conversationId` is a case's, in the transaction that makes the conversation. */
export async function insertEvalConversationInTx(
  tx: TenantTx,
  input: EvalConversation,
): Promise<void> {
  await tx.query(
    `insert into eval_conversations (conversation_id, run_id, case_id, case_name, input, fixtures, checks)
     values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb)`,
    [
      input.conversationId,
      input.runId,
      input.caseId,
      input.caseName,
      JSON.stringify(input.input),
      JSON.stringify(input.fixtures),
      JSON.stringify(input.checks),
    ],
  );
}

/** @public The case a conversation runs, if it is an eval's: what its turn's tools and checks are read from. */
export async function readEvalConversation(
  db: TenantQueryable,
  conversationId: string,
): Promise<EvalConversation | undefined> {
  if (!isUuid(conversationId)) return undefined;
  const { rows } = await db.query<{
    conversation_id: string;
    run_id: string;
    case_id: string | null;
    case_name: string;
    input: EvalCase["input"];
    fixtures: EvalCase["fixtures"];
    checks: EvalCase["checks"];
  }>(
    `select conversation_id, run_id, case_id, case_name, input, fixtures, checks
       from eval_conversations where conversation_id = $1`,
    [conversationId],
  );
  const row = rows[0];
  return row
    ? {
        conversationId: row.conversation_id,
        runId: row.run_id,
        caseId: row.case_id,
        caseName: row.case_name,
        input: row.input,
        fixtures: row.fixtures,
        checks: row.checks,
      }
    : undefined;
}

/** @public The conversation a run already made for a case, so a retried case task does not make a second. */
export async function findEvalConversation(
  db: TenantQueryable,
  runId: string,
  caseName: string,
): Promise<EvalConversation | undefined> {
  const { rows } = await db.query<{ conversation_id: string }>(
    "select conversation_id from eval_conversations where run_id = $1 and case_name = $2",
    [runId, caseName],
  );
  const id = rows[0]?.conversation_id;
  return id ? readEvalConversation(db, id) : undefined;
}

/**
 * @public Start a pending run: it is `running` with as many cases as its suite holds now, which it returns. A run that
 * already started returns the same cases, less those deleted since. A run with no case completes at once.
 */
export async function startRun(
  db: TenantDb,
  runId: string,
): Promise<{ id: string; name: string }[]> {
  return db.transaction(async (tx) => {
    const { rows } = await tx.query<{
      suite_id: string;
      status: EvalRun["status"];
      case_ids: string[] | null;
    }>("select suite_id, status, case_ids from eval_runs where id = $1 for update", [runId]);
    const run = rows[0];
    if (!run) throw new EvalNotFoundError("run not found");
    const { rows: cases } = await tx.query<{ id: string; name: string }>(
      `select id, name from eval_cases
        where suite_id = $1 and ($2::uuid[] is null or id = any($2::uuid[]))
        order by name`,
      [run.suite_id, run.case_ids],
    );
    if (run.status === "pending") {
      await tx.query(
        `update eval_runs
            set status = case when $2 = 0 then 'completed' else 'running' end, total = $2,
                finished_at = case when $2 = 0 then now() end
          where id = $1`,
        [runId, cases.length],
      );
    }
    return cases;
  });
}

/**
 * @public Record one case's result in a run, once: a repeat for the same case changes nothing. The result that brings the
 * count to the run's total completes the run. True when this call recorded it.
 */
export async function recordResult(
  db: TenantDb,
  input: {
    runId: string;
    caseId: string;
    caseName: string;
    conversationId: string | null;
    seq: number | null;
    outcome: EvalOutcome;
    checks: CheckResult[];
    error: string | null;
  },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const inserted = await tx.query(
      `insert into eval_results (run_id, case_id, case_name, conversation_id, seq, outcome, checks, error)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       on conflict (run_id, case_name) do nothing`,
      [
        input.runId,
        input.caseId,
        input.caseName,
        input.conversationId,
        input.seq,
        input.outcome,
        JSON.stringify(input.checks),
        input.error,
      ],
    );
    if (inserted.rowCount === 0) return false;
    await tx.query(
      `update eval_runs
          set passed = passed + case when $2 = 'passed' then 1 else 0 end,
              failed = failed + case when $2 = 'failed' then 1 else 0 end,
              errored = errored + case when $2 = 'errored' then 1 else 0 end
        where id = $1`,
      [input.runId, input.outcome],
    );
    await tx.query(
      `update eval_runs set status = 'completed', finished_at = now()
        where id = $1 and status = 'running' and passed + failed + errored >= total`,
      [input.runId],
    );
    return true;
  });
}

/**
 * @public A case deleted after its run started is not part of it: the run counts one case fewer, and completes if that
 * was the last it waited for. Call it once per case (the case task does, in a step).
 */
export async function skipCase(db: TenantDb, runId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query(
      "update eval_runs set total = greatest(total - 1, 0) where id = $1 and status = 'running'",
      [runId],
    );
    await tx.query(
      `update eval_runs set status = 'completed', finished_at = now()
        where id = $1 and status = 'running' and passed + failed + errored >= total`,
      [runId],
    );
  });
}

/** @public A run that cannot go on (its target is gone, its task failed for good): `failed`, with why. */
export async function failRun(db: TenantQueryable, runId: string, error: string): Promise<void> {
  await db.query(
    `update eval_runs set status = 'failed', error = $2, finished_at = now()
      where id = $1 and status in ('pending', 'running')`,
    [runId, error],
  );
}

/** @public A run with every result recorded so far, by case name; undefined if there is none with that id. */
export async function getRun(
  db: TenantQueryable,
  runId: string,
): Promise<EvalRunWithResults | undefined> {
  if (!isUuid(runId)) return undefined;
  const { rows } = await db.query<RunRow>(`select ${RUN_COLUMNS} from eval_runs where id = $1`, [
    runId,
  ]);
  const row = rows[0];
  if (!row) return undefined;
  const results = await db.query<ResultRow>(
    `select ${RESULT_COLUMNS} from eval_results where run_id = $1 order by case_name`,
    [runId],
  );
  return { ...runFromRow(row), results: results.rows.map(resultFromRow) };
}

/** @public A suite's runs, newest first. */
export async function listRuns(
  db: TenantQueryable,
  suiteId: string,
  limit = 50,
): Promise<EvalRun[]> {
  if (!isUuid(suiteId)) return [];
  const { rows } = await db.query<RunRow>(
    `select ${RUN_COLUMNS} from eval_runs where suite_id = $1 order by created_at desc, id desc limit $2`,
    [suiteId, limit],
  );
  return rows.map(runFromRow);
}

type SettingsRow = { grader_model: string | null; updated_at: Date | null };

/** @public The tenant's eval settings; the grader is `fallback` (`DEFAULT_JUDGMENT_MODEL`) until one is set. */
export async function readEvalSettings(
  db: TenantQueryable,
  fallback: string,
): Promise<EvalSettings> {
  const { rows } = await db.query<SettingsRow>(
    "select grader_model, updated_at from eval_settings",
  );
  const row = rows[0];
  if (!row) {
    throw new Error(
      "eval_settings has no row: the evals migration inserts it. Fix: migrate the tenant database",
    );
  }
  return {
    graderModel: row.grader_model ?? fallback,
    updatedAt: row.updated_at?.toISOString() ?? null,
  };
}

/** @public Set the model semantic checks are judged by. */
export async function updateEvalSettings(
  db: TenantQueryable,
  patch: { graderModel: string },
  fallback: string,
): Promise<EvalSettings> {
  await db.query("update eval_settings set grader_model = $1, updated_at = now()", [
    patch.graderModel,
  ]);
  return readEvalSettings(db, fallback);
}

/** @public The result of the case that ran in `conversationId`, if it was an eval case's and has one (ADR 0028). */
export async function findEvalResultByConversation(
  db: TenantQueryable,
  conversationId: string,
): Promise<EvalResult | undefined> {
  if (!isUuid(conversationId)) return undefined;
  const { rows } = await db.query<ResultRow>(
    `select ${RESULT_COLUMNS} from eval_results where conversation_id = $1 order by created_at desc limit 1`,
    [conversationId],
  );
  return rows[0] ? resultFromRow(rows[0]) : undefined;
}

/**
 * @public What re-running the case that ran in `conversationId` takes (ADR 0028): its run's suite, target, body and quota,
 * the case, and the outcome it had. Undefined unless that conversation is an eval case's, its case still exists, and it
 * did not pass (a lesson cannot improve a pass).
 */
export async function findCaseToMeasure(
  db: TenantQueryable,
  conversationId: string,
): Promise<
  | {
      suiteId: string;
      target: EvalTarget;
      body: PromptBody;
      storageBytes: number;
      caseId: string;
      baseline: NonNullable<EvalRun["baseline"]>;
    }
  | undefined
> {
  if (!isUuid(conversationId)) return undefined;
  const { rows } = await db.query<{
    run_id: string;
    suite_id: string;
    target: EvalTarget;
    body: PromptBody;
    storage_bytes: string;
    case_id: string;
    case_name: string;
    outcome: EvalOutcome;
  }>(
    `select r.run_id, run.suite_id, run.target, run.body, run.storage_bytes, r.case_id, c.name as case_name, r.outcome
       from eval_results r
       join eval_runs run on run.id = r.run_id
       join eval_cases c on c.id = r.case_id
      where r.conversation_id = $1 and r.outcome <> 'passed'
      order by r.created_at desc
      limit 1`,
    [conversationId],
  );
  const row = rows[0];
  if (!row) return undefined;
  return {
    suiteId: row.suite_id,
    target: row.target,
    body: row.body,
    storageBytes: Number(row.storage_bytes),
    caseId: row.case_id,
    baseline: { runId: row.run_id, caseName: row.case_name, outcome: row.outcome },
  };
}

/** @public The runs that measured `lessonId` (ADR 0028), newest first. */
export async function listLessonRuns(db: TenantQueryable, lessonId: string): Promise<EvalRun[]> {
  if (!isUuid(lessonId)) return [];
  const { rows } = await db.query<RunRow>(
    `select ${RUN_COLUMNS} from eval_runs where lesson_id = $1 order by created_at desc, id desc limit 50`,
    [lessonId],
  );
  return rows.map(runFromRow);
}
