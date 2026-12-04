// Domain errors for evals (ADR 0027). Messages never quote a case's or a suite's text: the caller knows it.

/** No suite, case or run with that id (or the id is not a UUID). */
export class EvalNotFoundError extends Error {
  override name = "EvalNotFoundError";
}

/** Another suite of the prompt, or another case of the suite, has the name. */
export class EvalNameTakenError extends Error {
  override name = "EvalNameTakenError";
}

/** The prompt has `MAX_EVAL_SUITES_PER_PROMPT` suites, or the suite `MAX_EVAL_CASES_PER_SUITE` cases. */
export class EvalLimitError extends Error {
  override name = "EvalLimitError";
}

/** A case's input, fixtures and checks together pass `MAX_EVAL_CASE_BYTES`. */
export class EvalCaseTooLargeError extends Error {
  override name = "EvalCaseTooLargeError";
}

/** An imported file does not parse: the message names the case and the field. */
export class EvalFileError extends Error {
  override name = "EvalFileError";
}
