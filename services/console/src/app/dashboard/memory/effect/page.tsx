import type { Metadata } from "next";
import Link from "next/link";
import { formatDateTime } from "../../../_components/format.ts";
import { Badge, Card, EmptyState, PageHeader } from "../../../_components/ui.tsx";
import { consoleService } from "../../../_lib/console.ts";
import { requireChatAccess } from "../../../_lib/session.ts";
import { AblationPanel } from "../_components/ablation.tsx";

export const metadata: Metadata = { title: "Lesson effect" };

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** Characters per turn against the injection budget, with the console's existing bar. */
function Cost({
  average,
  budget,
  turns,
  injectedTurns,
  days,
}: {
  average: number | null;
  budget: number;
  turns: number;
  injectedTurns: number;
  days: number;
}) {
  const ratio = average === null ? 0 : Math.min(1, average / budget);
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm text-muted">Characters per turn</span>
        <span className="text-lg font-semibold tabular-nums text-fg">
          {average === null ? "—" : average}
        </span>
      </div>
      <span className="mt-2 flex h-2 overflow-hidden rounded-full bg-raised">
        <span className="block h-full bg-brand" style={{ width: percent(ratio) }} />
      </span>
      <p className="mt-1.5 text-xs text-muted">
        {turns} turns in the last {days} days · {injectedTurns} carried a lesson · budget {budget}{" "}
        characters
      </p>
    </div>
  );
}

/** A labelled share with the console's existing bar: the same shape as a judgment's probability. */
function Share({ label, value, detail }: { label: string; value: number | null; detail: string }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm text-muted">{label}</span>
        <span className="text-lg font-semibold tabular-nums text-fg">
          {value === null ? "—" : percent(value)}
        </span>
      </div>
      <span className="mt-2 flex h-2 overflow-hidden rounded-full bg-raised">
        <span
          className="block h-full bg-brand"
          style={{ width: value === null ? "0%" : percent(value) }}
        />
      </span>
      <p className="mt-1.5 text-xs text-muted">{detail}</p>
    </div>
  );
}

const CLASS_LABEL = {
  failed_check: "Failed eval checks",
  signal: "Signals (failed, refused, a tool error)",
  passed: "Passed turns",
} as const;

/** What the reflector and the curator spent per day: tokens always, dollars when the provider priced them. */
function ReflectionCost({
  days,
  window,
}: {
  days: { day: string; inputTokens: number; outputTokens: number; costUsd: number | null }[];
  window: number;
}) {
  if (days.length === 0) {
    return <p className="text-sm text-muted">No reflection ran in the last {window} days.</p>;
  }
  const total = days.reduce((sum, day) => sum + (day.costUsd ?? 0), 0);
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm text-muted">Last {window} days</span>
        <span className="text-lg font-semibold tabular-nums text-fg">${total.toFixed(2)}</span>
      </div>
      <table className="mt-3 w-full text-xs">
        <thead className="text-left text-muted">
          <tr>
            <th className="font-medium">Day</th>
            <th className="text-right font-medium">Tokens in</th>
            <th className="text-right font-medium">Tokens out</th>
            <th className="text-right font-medium">Cost</th>
          </tr>
        </thead>
        <tbody className="tabular-nums text-fg">
          {days.map((day) => (
            <tr key={day.day}>
              <td>{day.day}</td>
              <td className="text-right">{day.inputTokens}</td>
              <td className="text-right">{day.outputTokens}</td>
              <td className="text-right">
                {day.costUsd === null ? "—" : `$${day.costUsd.toFixed(4)}`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function EffectPage() {
  const access = await requireChatAccess();
  const service = consoleService();
  const [effect, live, chats] = await Promise.all([
    service.experienceEffect(access),
    service.lessons(access, { status: "live", limit: 100 }),
    service.chats(access).catch(() => ({ chats: [], nextCursor: null })),
  ]);

  return (
    <main className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-5xl px-6 py-8">
        <PageHeader
          title="Lesson effect"
          description="Whether the library earns its place: what got in, what it cost, and what has gone stale."
          actions={
            <Link
              href="/dashboard/memory"
              className="text-sm font-medium text-brand-text hover:underline"
            >
              ← Back to Memory
            </Link>
          }
        />

        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Admission">
            <Share
              label="Reflections that recorded a lesson"
              value={effect.admission.rate}
              detail={`${effect.admission.recorded} of ${effect.admission.total} attempts · ${effect.admission.declined} declined · ${effect.admission.nothingProposed} found nothing · ${effect.admission.failed} failed`}
            />
          </Card>
          <Card title="Injection cost">
            <Cost
              average={effect.injection.averagePerTurn}
              budget={effect.injection.budget}
              turns={effect.injection.turns}
              injectedTurns={effect.injection.injectedTurns}
              days={effect.injection.days}
            />
          </Card>
        </div>

        <div className="mt-6 grid gap-6 lg:grid-cols-2">
          <Card title="Reflection sampling">
            {effect.reflection.decisions.length === 0 ? (
              <p className="text-sm text-muted">
                No finished turn has been decided on in the last {effect.injection.days} days.
              </p>
            ) : (
              <div className="space-y-4">
                {effect.reflection.decisions.map((row) => (
                  <Share
                    key={row.class}
                    label={CLASS_LABEL[row.class]}
                    value={row.decided === 0 ? null : row.sampled / row.decided}
                    detail={`${row.sampled} of ${row.decided} turns sampled for reflection`}
                  />
                ))}
              </div>
            )}
          </Card>
          <Card title="Reflection cost">
            <ReflectionCost days={effect.reflection.cost} window={effect.injection.days} />
          </Card>
        </div>

        <div className="mt-6 space-y-6">
          <AblationPanel lessons={live.lessons} conversations={chats.chats} />

          <Card
            title="Stale lessons"
            actions={
              <Badge tone={effect.stale.length > 0 ? "brand" : "neutral"}>
                {effect.stale.length}
              </Badge>
            }
          >
            {effect.stale.length === 0 ? (
              <p className="text-sm text-muted">
                Every live lesson has been applied in the last {effect.staleDays} days.
              </p>
            ) : (
              <ul className="divide-y divide-line">
                {effect.stale.map((lesson) => (
                  <li
                    key={lesson.id}
                    className="flex flex-wrap items-baseline gap-2 py-3 first:pt-0 last:pb-0"
                  >
                    <Link
                      href={`/dashboard/memory/${lesson.id}`}
                      className="min-w-0 flex-1 truncate text-sm font-medium text-brand-text hover:underline"
                    >
                      {lesson.cue}
                    </Link>
                    <span className="text-xs text-muted">
                      {lesson.lastUsedAt
                        ? `last applied ${formatDateTime(lesson.lastUsedAt)}`
                        : "never applied"}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card
            title="Refinements awaiting a decision"
            actions={
              <Badge tone={effect.pendingRevisions.length > 0 ? "brand" : "neutral"}>
                {effect.pendingRevisions.length}
              </Badge>
            }
          >
            {effect.pendingRevisions.length === 0 ? (
              <p className="text-sm text-muted">
                No lesson has a refinement waiting to be accepted or rejected.
              </p>
            ) : (
              <ul className="divide-y divide-line">
                {effect.pendingRevisions.map((lesson) => (
                  <li key={lesson.id} className="py-3 first:pt-0 last:pb-0">
                    <Link
                      href={`/dashboard/memory/${lesson.id}`}
                      className="text-sm font-medium text-brand-text hover:underline"
                    >
                      {lesson.cue}
                    </Link>
                    <span className="ml-2 text-xs text-muted">
                      revision {lesson.pendingRevision} waits
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {effect.admission.total === 0 && effect.stale.length === 0 ? (
            <EmptyState title="No lessons yet">
              <p>
                The effect view fills in once a reflection has run and a lesson has been accepted.
              </p>
            </EmptyState>
          ) : null}
        </div>
      </div>
    </main>
  );
}
