// What the reflection loop did with a turn (ADR 0028), read from the api, never from the page's own state: the lessons
// the turn saw, whether it was sampled for reflection and why, and the reflection's outcome. In a reflection's own
// conversation, each `propose_lesson` call shows the curator's round: its decision and the facts it was given.
import type { CurationRound, TurnExperience } from "@kerby/contracts";
import Link from "next/link";
import { Badge } from "../../../_components/ui.tsx";

const CLASS_LABEL = {
  failed_check: "failed check",
  signal: "signal",
  passed: "passed",
} as const;

const OUTCOME_LABEL = {
  recorded: "a lesson was recorded",
  declined: "the curator declined",
  nothing_proposed: "nothing proposed",
  failed: "failed",
  error: "failed",
} as const;

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** Under a user message: the lessons its turn saw, its sampling decision, and where its reflection went. */
export function TurnInsight({ turn }: { turn: TurnExperience | undefined }) {
  if (!turn) return null;
  const { injection, decision, reflection } = turn;
  return (
    <div className="flex max-w-[85%] flex-col items-end gap-1 text-right text-xs text-muted">
      {injection && injection.lessons.length > 0 ? (
        <span>
          {injection.mode === "shadow" ? "Would have seen" : "Saw"}{" "}
          {injection.lessons.map((lesson, index) => (
            <span key={lesson.id}>
              {index > 0 ? ", " : null}
              <Link
                href={`/dashboard/memory/${lesson.id}`}
                className="text-brand-text hover:underline"
                title={lesson.cue}
              >
                {lesson.cue.length > 48 ? `${lesson.cue.slice(0, 48)}…` : lesson.cue} (r
                {lesson.revision})
              </Link>
            </span>
          ))}
        </span>
      ) : null}
      {decision ? (
        <span title={`drew ${decision.draw.toFixed(3)} against ${decision.rate}`}>
          {CLASS_LABEL[decision.class]} · rate {percent(decision.rate)} ·{" "}
          {decision.sampled ? "sampled for reflection" : "not sampled"}
        </span>
      ) : null}
      {reflection ? (
        <span className="flex items-center gap-2">
          <span>Reflected · {OUTCOME_LABEL[reflection.outcome]}</span>
          {reflection.reflectionConversationId ? (
            <Link
              href={`/dashboard/chats/${reflection.reflectionConversationId}`}
              className="font-medium text-brand-text hover:underline"
            >
              Read the reflection →
            </Link>
          ) : null}
          {reflection.lessonId ? (
            <Link
              href={`/dashboard/memory/${reflection.lessonId}`}
              className="font-medium text-brand-text hover:underline"
            >
              Lesson →
            </Link>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

const DECISION_TONE = { ask: "brand", accept: "live", decline: "neutral" } as const;

/** One round with the curator, shown under the `propose_lesson` call it answered. */
export function RoundView({ round }: { round: CurationRound }) {
  return (
    <div className="space-y-2 rounded-lg border border-line bg-raised/50 px-3 py-2 text-xs text-fg">
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Round {round.round}</span>
        <Badge tone={DECISION_TONE[round.decision]}>
          {round.decision}
          {round.direction ? ` · ${round.direction}` : ""}
          {round.action ? ` · ${round.action}` : ""}
        </Badge>
        {round.lessonId ? (
          <Link
            href={`/dashboard/memory/${round.lessonId}`}
            className="font-medium text-brand-text hover:underline"
          >
            Lesson →
          </Link>
        ) : null}
      </p>
      {round.question ? <p>Asked: {round.question}</p> : null}
      {round.rationale ? (
        <p>
          <span className="text-muted">Curator&apos;s rationale (not shown to the reflector):</span>{" "}
          {round.rationale}
        </p>
      ) : null}
      {round.firing ? (
        <div>
          <p>
            <span className="text-muted">Firing:</span> the cue would have matched{" "}
            {round.firing.matched} of the {round.firing.sampled} most recent user messages in scope
            {round.firing.wordsOnly ? " (by words; no embedding model)" : ""}.
          </p>
          {round.firing.examples.length > 0 ? (
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted">
              {round.firing.examples.map((example) => (
                <li key={`${example.conversationId}:${example.seq}`}>
                  <Link
                    href={`/dashboard/chats/${example.conversationId}#seq-${example.seq}`}
                    className="hover:underline"
                  >
                    {example.text}
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {round.lint.length > 0 ? (
        <div>
          <p className="text-muted">Lint:</p>
          <ul className="list-disc pl-5">
            {round.lint.map((problem, index) => (
              <li key={index}>
                {problem.code.replaceAll("_", " ")} ({problem.field}): {problem.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {round.nearest.length > 0 ? (
        <div>
          <p className="text-muted">Nearest lessons:</p>
          <ul className="list-disc pl-5">
            {round.nearest.map((lesson) => (
              <li key={lesson.id}>
                <Link href={`/dashboard/memory/${lesson.id}`} className="hover:underline">
                  {lesson.cue}
                </Link>{" "}
                <span className="text-muted">
                  ({lesson.status}, observed {lesson.observations}×
                  {lesson.similarity === null ? "" : `, similarity ${lesson.similarity.toFixed(2)}`}
                  )
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
