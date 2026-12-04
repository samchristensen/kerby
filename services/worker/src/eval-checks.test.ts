import type { Check, CheckResult } from "@kerby/contracts";
import { describe, expect, it } from "vitest";
import {
  argsMatch,
  caseOutcome,
  compileRegex,
  runCheck,
  type TurnObserved,
} from "./service/eval-checks.ts";

const turn: TurnObserved = {
  text: "The Minnesota Vikings play in Minneapolis.",
  calls: [
    { name: "shop__lookup_order", input: { id: "1234", verbose: true } },
    { name: "shop__lookup_order", input: { id: "9999" } },
  ],
  outcome: "completed",
};

const text = (
  op: "contains" | "not_contains" | "equals" | "regex",
  value: string,
  caseSensitive = false,
) => runCheck({ kind: "text", op, value, caseSensitive }, turn);

describe("text checks", () => {
  it("contains, not_contains and equals, case-insensitive unless asked, and says what the answer was", () => {
    expect(text("contains", "vikings")).toMatchObject({ passed: true });
    expect(text("contains", "vikings", true)).toMatchObject({ passed: false });
    const missing = text("contains", "Packers");
    expect(missing.passed).toBe(false);
    expect(missing.reason).toContain('"Packers"');
    expect(missing.reason).toContain("Minnesota Vikings");
    expect(text("not_contains", "Packers")).toMatchObject({ passed: true });
    expect(text("not_contains", "VIKINGS")).toMatchObject({ passed: false });
    expect(text("equals", "  the minnesota vikings play in minneapolis.  ")).toMatchObject({
      passed: true,
    });
    expect(text("equals", "The Vikings")).toMatchObject({ passed: false });
  });

  it("matches a regex on RE2, and cannot evaluate a backreference, lookaround or an overlong pattern", () => {
    expect(text("regex", "minnesota\\s+vikings")).toMatchObject({ passed: true });
    expect(text("regex", "^vikings")).toMatchObject({ passed: false });
    expect(text("regex", "(viking)s \\1")).toMatchObject({ passed: null });
    expect(text("regex", "(?=Vikings)")).toMatchObject({ passed: null });
    expect(text("regex", "a".repeat(1001))).toMatchObject({ passed: null });
    expect("error" in compileRegex("(a)\\1", false)).toBe(true);
    // Linear time: the classic catastrophic pattern on a long input returns at once.
    const started = performance.now();
    const compiled = compileRegex("(a+)+$", false);
    if ("error" in compiled) throw new Error(compiled.error);
    expect(compiled.matches(`${"a".repeat(50_000)}!`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("tool and outcome checks", () => {
  it("finds a call by name and an args subset, refuses one made, and counts calls", () => {
    const tool = (check: Record<string, unknown>) =>
      runCheck({ kind: "tool", ...check } as Check, turn);
    expect(tool({ op: "called", name: "shop__lookup_order", args: { id: "1234" } })).toMatchObject({
      passed: true,
    });
    const wrongArgs = tool({ op: "called", name: "shop__lookup_order", args: { id: "1" } });
    expect(wrongArgs.passed).toBe(false);
    expect(wrongArgs.reason).toContain('shop__lookup_order({"id":"1234","verbose":true})');
    expect(tool({ op: "called", name: "shop__refund" }).reason).toContain("was not called");
    expect(tool({ op: "not_called", name: "shop__refund" })).toMatchObject({ passed: true });
    expect(tool({ op: "not_called", name: "shop__lookup_order" }).reason).toBe(
      "shop__lookup_order was called 2 times",
    );
    expect(tool({ op: "max_calls", count: 2 })).toMatchObject({ passed: true });
    expect(tool({ op: "max_calls", name: "shop__lookup_order", count: 1 })).toMatchObject({
      passed: false,
    });
  });

  it("checks the outcome against a set, and leaves a semantic check unevaluated here", () => {
    expect(runCheck({ kind: "outcome", in: ["completed"] }, turn)).toMatchObject({ passed: true });
    expect(runCheck({ kind: "outcome", in: ["refused"] }, turn).reason).toBe(
      "the turn ended completed, not refused",
    );
    expect(runCheck({ kind: "semantic", expected: "Vikings", pass: 3 }, turn).passed).toBeNull();
  });

  it("compares args as JSON, field by field, whatever the key order", () => {
    expect(argsMatch({ filter: { b: 1, a: [1, 2] } }, { filter: { a: [1, 2], b: 1 }, x: 1 })).toBe(
      true,
    );
    expect(argsMatch({ id: 1 }, { id: "1" })).toBe(false);
    expect(argsMatch({ id: null }, {})).toBe(false);
    expect(argsMatch(undefined, "anything")).toBe(true);
  });

  it("passes a case only when every check passes, and errors one with a check it could not evaluate", () => {
    const passed: CheckResult = {
      check: { kind: "outcome", in: ["completed"] },
      passed: true,
      reason: "",
    };
    expect(caseOutcome([passed, passed])).toBe("passed");
    expect(caseOutcome([passed, { ...passed, passed: false }])).toBe("failed");
    expect(
      caseOutcome([
        { ...passed, passed: false },
        { ...passed, passed: null },
      ]),
    ).toBe("errored");
    expect(caseOutcome([])).toBe("passed");
  });
});
