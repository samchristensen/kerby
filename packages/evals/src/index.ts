// Evals (ADR 0027): suites of test cases kept next to a chat prompt, runs of them, and the YAML file a repository keeps.
import { join } from "node:path";

/** The eval tables' migrations; `tenantMigrationDirs` (packages/conversations) applies them after prompts. */
export const evalsMigrationsDir = join(import.meta.dirname, "..", "migrations", "tenant");

export {
  EvalCaseTooLargeError,
  EvalFileError,
  EvalLimitError,
  EvalNameTakenError,
  EvalNotFoundError,
} from "./errors.ts";
export { suiteFromYaml, suiteToYaml } from "./file.ts";
/** @public `failRun`, `getCase` and `readRunSpec` are the worker's (plan 0009 E3). */
export {
  createCase,
  createSuite,
  deleteCase,
  deleteSuite,
  type EvalConversation,
  exportSuite,
  failRun,
  findCaseToMeasure,
  findEvalConversation,
  findEvalResultByConversation,
  getCase,
  getRun,
  getSuite,
  importSuite,
  insertEvalConversationInTx,
  insertRunInTx,
  listLessonRuns,
  listRuns,
  listSuites,
  readEvalConversation,
  readEvalSettings,
  readRunSpec,
  recordResult,
  renameSuite,
  skipCase,
  startRun,
  updateCase,
  updateEvalSettings,
} from "./repo.ts";
