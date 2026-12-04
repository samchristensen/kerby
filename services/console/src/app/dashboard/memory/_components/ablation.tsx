"use client";
import type { ExperienceAblation, LessonSummary } from "@kerby/contracts";
import { useEffect, useRef, useState, useTransition } from "react";
// The effect view's ablation (Plan 0008 E5): choose one live lesson and a set of past conversations, replay each
// conversation's newest turn without and with the lesson, and show the delta with the sample it rests on.
import type { ChatSummaryView } from "../../../../types/index.ts";
import { formatDateTime } from "../../../_components/format.ts";
import { Alert, buttonStyles, Card, EmptyState } from "../../../_components/ui.tsx";
import { ablateLessonAction, ablationAction } from "../actions.ts";

const POLL_MS = 1_500;
const POLL_LIMIT_MS = 300_000;

type Run = {
  id: string;
  startedAt: number;
  ablation?: ExperienceAblation;
  gaveUp?: boolean;
};

const percent = (value: number) => `${Math.round(value * 100)}%`;

function DeltaBar({ value }: { value: number }) {
  const width = `${Math.min(100, Math.abs(value) * 100)}%`;
  return (
    <span className="flex h-2 overflow-hidden rounded-full bg-raised">
      <span className={`block h-full ${value >= 0 ? "bg-live" : "bg-danger"}`} style={{ width }} />
    </span>
  );
}

function ShareBar({ label, count, total }: { label: string; count: number; total: number }) {
  const share = total === 0 ? 0 : count / total;
  return (
    <div className="grid grid-cols-[8rem_1fr_4rem] items-center gap-2 text-sm">
      <span className="text-muted">{label}</span>
      <span className="h-2 overflow-hidden rounded-full bg-raised">
        <span className="block h-full bg-brand" style={{ width: percent(share) }} />
      </span>
      <span className="text-right tabular-nums text-fg">{count}</span>
    </div>
  );
}

export function AblationPanel({
  lessons,
  conversations,
}: {
  lessons: LessonSummary[];
  conversations: ChatSummaryView[];
}) {
  const [lessonId, setLessonId] = useState(lessons[0]?.id ?? "");
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [run, setRun] = useState<Run | undefined>();
  const [pending, startTransition] = useTransition();
  const runId = run?.id;
  const startedAt = run?.startedAt;
  const runRef = useRef(runId);
  runRef.current = runId;

  useEffect(() => {
    if (!runId || startedAt === undefined) return;
    let timer = 0;
    const poll = async () => {
      const ablation = await ablationAction(runId).catch(() => undefined);
      if (runRef.current !== runId) return;
      const elapsedMs = Date.now() - startedAt;
      const settled =
        ablation?.status === "completed" ||
        ablation?.status === "failed" ||
        elapsedMs >= POLL_LIMIT_MS;
      if (settled) {
        setRun({ id: runId, startedAt, ...(ablation ? { ablation } : {}), gaveUp: !ablation });
        return;
      }
      setRun((current) => (current?.id === runId && ablation ? { ...current, ablation } : current));
      timer = window.setTimeout(poll, POLL_MS);
    };
    timer = window.setTimeout(poll, POLL_MS / 2);
    return () => window.clearTimeout(timer);
  }, [runId, startedAt]);

  const toggle = (id: string) =>
    setSelected((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );

  const submit = () =>
    startTransition(async () => {
      setError(undefined);
      setRun(undefined);
      if (selected.length === 0) {
        setError("Choose at least one conversation to replay.");
        return;
      }
      const result = await ablateLessonAction(lessonId, selected);
      if (!result.ok) {
        setError(result.error ?? "The ablation was refused.");
        return;
      }
      setRun({ id: result.id, startedAt: Date.now() });
    });

  const ablation = run?.ablation;
  const running =
    run !== undefined && ablation?.status !== "completed" && ablation?.status !== "failed";
  const completed = ablation?.status === "completed" ? ablation : undefined;

  return (
    <Card title="Ablation">
      <p className="mb-4 text-sm text-muted">
        Each conversation&apos;s newest turn is replayed twice — without the lesson, then with it —
        and a calibrated judgment says which answer is better. Only turns whose tools are all
        read-only are replayed; anything else is skipped, never counted.
      </p>
      {lessons.length === 0 || conversations.length === 0 ? (
        <EmptyState title="Not enough to compare">
          <p>Accept a lesson and have a few finished chats to replay them against.</p>
        </EmptyState>
      ) : (
        <div className="space-y-4">
          <label className="block text-sm font-medium text-fg">
            Lesson
            <select
              value={lessonId}
              onChange={(event) => setLessonId(event.target.value)}
              className="mt-1.5 block w-full rounded-lg border border-line bg-page px-3 py-2 text-sm text-fg"
            >
              {lessons.map((lesson) => (
                <option key={lesson.id} value={lesson.id}>
                  {lesson.cue} · {lesson.component}
                </option>
              ))}
            </select>
          </label>
          <fieldset>
            <legend className="text-sm font-medium text-fg">Conversations</legend>
            <ul className="mt-2 max-h-64 divide-y divide-line overflow-y-auto rounded-lg border border-line">
              {conversations.map((conversation) => (
                <li key={conversation.id}>
                  <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-raised">
                    <input
                      type="checkbox"
                      checked={selected.includes(conversation.id)}
                      onChange={() => toggle(conversation.id)}
                    />
                    <span className="min-w-0 flex-1 truncate text-fg">
                      {conversation.title ?? "Untitled chat"}
                    </span>
                    <span className="shrink-0 text-xs text-muted">
                      {formatDateTime(conversation.updatedAt)}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
          {error ? <Alert tone="error">{error}</Alert> : null}
          <button
            type="button"
            className={buttonStyles.primary}
            disabled={pending || running || lessonId === ""}
            onClick={submit}
          >
            {pending || running ? "Replaying…" : `Replay ${selected.length || ""} conversations`}
          </button>
        </div>
      )}

      {run ? (
        <div className="mt-6 border-t border-line pt-4">
          {completed ? (
            <div className="space-y-4">
              <p className="text-sm text-fg">
                <span className="text-2xl font-semibold tabular-nums">
                  {completed.delta === null
                    ? "—"
                    : `${completed.delta > 0 ? "+" : ""}${Math.round(completed.delta * 100)}%`}
                </span>{" "}
                <span className="text-muted">
                  over {completed.samples} compared {completed.samples === 1 ? "turn" : "turns"}
                  {completed.skipped > 0 ? ` · ${completed.skipped} skipped` : ""}
                </span>
              </p>
              <div className="grid gap-2">
                <DeltaBar value={completed.delta ?? 0} />
                <ShareBar label="better" count={completed.better} total={completed.samples} />
                <ShareBar label="same" count={completed.same} total={completed.samples} />
                <ShareBar label="worse" count={completed.worse} total={completed.samples} />
                <ShareBar
                  label="confounded"
                  count={completed.confounded}
                  total={completed.samples}
                />
              </div>
              {completed.skipped > 0 ? (
                <details className="text-sm text-muted">
                  <summary className="cursor-pointer">Skipped turns</summary>
                  <ul className="mt-2 space-y-1">
                    {completed.turns
                      .filter((turn) => turn.verdict === null)
                      .map((turn) => (
                        <li key={turn.conversationId}>
                          {turn.conversationId.slice(0, 8)}: {turn.reason ?? "not replayed"}
                        </li>
                      ))}
                  </ul>
                </details>
              ) : null}
            </div>
          ) : ablation?.status === "failed" ? (
            <Alert tone="error">{ablation.error}</Alert>
          ) : run.gaveUp ? (
            <Alert tone="warning">
              No answer after {POLL_LIMIT_MS / 1000} seconds. It may still finish; reload later.
            </Alert>
          ) : (
            <p className="text-sm text-muted">
              {ablation?.status === "running" ? "Replaying…" : "Waiting for a worker…"}
            </p>
          )}
        </div>
      ) : null}
    </Card>
  );
}
