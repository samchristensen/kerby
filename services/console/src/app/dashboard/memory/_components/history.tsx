// A lesson's history in its case file (ADR 0028): every change with who made it and what it was before and after, the
// reflections that arrived at it, and the eval runs that measured it. Server-rendered from the api's record.
import type { EvalRun, LessonEvent, LessonReflection } from "@kerby/contracts";
import Link from "next/link";
import { formatDateTime } from "../../../_components/format.ts";
import { Badge } from "../../../_components/ui.tsx";

const EVENT_LABEL: Record<LessonEvent["type"], string> = {
  created: "Created",
  revision_proposed: "Refinement proposed",
  refined: "Refined",
  corroborated: "Observed again",
  accepted: "Accepted",
  rejected: "Rejected",
  edited: "Edited",
  retired: "Retired",
  measured: "Measured",
  embedded: "Cue embedded",
};

/** Who made a change, linked where it can be read. */
function Actor({ actor }: { actor: string }) {
  const [kind, id] = actor.split(":", 2);
  if (kind === "reflection" && id) {
    return (
      <Link href={`/dashboard/chats/${id}`} className="text-brand-text hover:underline">
        a reflection
      </Link>
    );
  }
  if (kind === "eval_run" && id) return <span>eval run {id.slice(0, 8)}</span>;
  if (kind === "user") return <span>a person</span>;
  if (kind === "key") return <span>API key {id}</span>;
  return <span>{actor}</span>;
}

/** The fields that differ between before and after, each as `field: before → after`. */
function Changes({ event }: { event: LessonEvent }) {
  if (event.type === "measured") {
    const after = event.after ?? {};
    if (event.before && "outcome" in event.before) {
      return (
        <p className="text-sm text-fg">
          Case <span className="font-medium">{String(after.caseName ?? "")}</span>:{" "}
          {String(event.before.outcome)} →{" "}
          <span className="font-medium">{String(after.outcome)}</span>
        </p>
      );
    }
    return (
      <p className="text-sm text-fg">
        Suite with the lesson live: {String(after.passed)} passed, {String(after.failed)} failed,{" "}
        {String(after.errored)} errored of {String(after.total)}
      </p>
    );
  }
  const before = event.before ?? {};
  const after = event.after ?? {};
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]),
  );
  if (fields.length === 0) return null;
  return (
    <dl className="mt-1 space-y-1 text-xs">
      {fields.map((field) => (
        <div key={field} className="grid grid-cols-[6rem_1fr] gap-2">
          <dt className="text-muted">{field}</dt>
          <dd className="break-words text-fg">
            {field in before ? (
              <span className="text-muted line-through">{String(before[field])}</span>
            ) : null}
            {field in before && field in after ? " → " : null}
            {field in after ? <span>{String(after[field])}</span> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function Timeline({ events }: { events: LessonEvent[] }) {
  if (events.length === 0) return <p className="text-sm text-muted">No changes recorded.</p>;
  return (
    <ol className="space-y-4 border-l border-line pl-4">
      {[...events].reverse().map((event) => (
        <li key={event.id} className="relative">
          <span className="absolute -left-[1.3rem] top-1.5 h-2 w-2 rounded-full bg-brand" />
          <p className="flex flex-wrap items-baseline gap-x-2 text-sm">
            <span className="font-medium text-fg">{EVENT_LABEL[event.type]}</span>
            {event.revision !== null ? (
              <span className="text-xs text-muted">revision {event.revision}</span>
            ) : null}
            <span className="text-xs text-muted">
              by <Actor actor={event.actor} /> · {formatDateTime(event.createdAt)}
            </span>
            {event.conversationId && event.seq !== null ? (
              <Link
                href={`/dashboard/chats/${event.conversationId}#seq-${event.seq}`}
                className="text-xs text-brand-text hover:underline"
              >
                from turn {event.seq}
              </Link>
            ) : null}
          </p>
          <Changes event={event} />
        </li>
      ))}
    </ol>
  );
}

const OUTCOME_LABEL = {
  recorded: "recorded",
  declined: "declined",
  nothing_proposed: "nothing proposed",
  failed: "failed",
  error: "failed",
} as const;

export function Reflections({ reflections }: { reflections: LessonReflection[] }) {
  if (reflections.length === 0) {
    return <p className="text-sm text-muted">No reflection has recorded this lesson.</p>;
  }
  return (
    <ul className="divide-y divide-line">
      {reflections.map((reflection) => (
        <li
          key={`${reflection.conversationId}:${reflection.seq}`}
          className="flex flex-wrap items-baseline justify-between gap-3 py-2 first:pt-0 last:pb-0"
        >
          <span className="text-sm">
            <Link
              href={`/dashboard/chats/${reflection.conversationId}#seq-${reflection.seq}`}
              className="text-brand-text hover:underline"
            >
              Turn {reflection.seq} of {reflection.conversationId.slice(0, 8)}
            </Link>
            {reflection.reflectionConversationId ? (
              <>
                {" · "}
                <Link
                  href={`/dashboard/chats/${reflection.reflectionConversationId}`}
                  className="text-brand-text hover:underline"
                >
                  the reflection and its rounds
                </Link>
              </>
            ) : null}
          </span>
          <span className="text-xs text-muted">
            {OUTCOME_LABEL[reflection.outcome]} · {formatDateTime(reflection.createdAt)}
          </span>
        </li>
      ))}
    </ul>
  );
}

const RUN_TONE = {
  pending: "neutral",
  running: "brand",
  completed: "live",
  failed: "neutral",
} as const;

export function MeasuringRuns({ runs }: { runs: EvalRun[] }) {
  if (runs.length === 0) {
    return <p className="text-sm text-muted">No eval run has measured this lesson yet.</p>;
  }
  return (
    <ul className="divide-y divide-line">
      {runs.map((run) => (
        <li
          key={run.id}
          className="flex flex-wrap items-baseline justify-between gap-3 py-2 first:pt-0 last:pb-0"
        >
          <span className="text-sm">
            <Link
              href={`/dashboard/studio/prompts/${run.target.name}?view=evals&suite=${run.suiteId}&run=${run.id}`}
              className="text-brand-text hover:underline"
            >
              {run.baseline ? `Re-run of case ${run.baseline.caseName}` : "Suite run"}
            </Link>
            <span className="ml-2 text-xs text-muted">
              {run.baseline ? `was ${run.baseline.outcome} · ` : ""}
              {run.passed} passed, {run.failed} failed, {run.errored} errored of {run.total}
            </span>
          </span>
          <span className="flex items-center gap-2 text-xs text-muted">
            <Badge tone={RUN_TONE[run.status]}>{run.status}</Badge>
            {formatDateTime(run.createdAt)}
          </span>
        </li>
      ))}
    </ul>
  );
}
