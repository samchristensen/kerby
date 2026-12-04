import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { formatDateTime } from "../../../_components/format.ts";
import { Badge, Card, DetailList, PageHeader } from "../../../_components/ui.tsx";
import { consoleService } from "../../../_lib/console.ts";
import { requireChatAccess } from "../../../_lib/session.ts";
import { LessonActions, LessonEditor, ProbeControl } from "../_components/case-file.tsx";
import { parseMemorySearch } from "../query.ts";
import { MemoryShell } from "../shell.tsx";

export const metadata: Metadata = { title: "Lesson" };

const VERDICT_TONE = {
  helped: "live",
  hurt: "danger",
  no_observed_effect: "neutral",
  confounded: "neutral",
} as const;

const STATUS_TONE = { proposed: "brand", live: "live", retired: "neutral" } as const;

export default async function LessonPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const access = await requireChatAccess();
  const { id } = await params;
  const search = parseMemorySearch(await searchParams);
  const lesson = await consoleService().lesson(access, id);
  if (!lesson) notFound();

  return (
    <MemoryShell search={search}>
      <div className="mx-auto max-w-3xl px-6 py-8">
        <PageHeader
          title="Lesson"
          description={`${lesson.kind} · ${lesson.component} · ${lesson.scope}`}
          actions={
            <span className="flex items-center gap-2">
              <Badge tone={STATUS_TONE[lesson.status]}>{lesson.status}</Badge>
              <Badge tone={VERDICT_TONE[lesson.verdict]}>
                {lesson.verdict.replaceAll("_", " ")}
              </Badge>
            </span>
          }
        />
        <div className="space-y-6">
          <Card title="Cue">
            <p className="text-base font-medium text-fg">{lesson.cue}</p>
            <p className="mt-2 text-sm text-muted">
              The shape of the situation: when a turn looks like this, the lesson applies.
            </p>
          </Card>
          <Card title="Operation">
            <p className="text-sm break-words whitespace-pre-wrap text-fg">{lesson.lesson}</p>
          </Card>
          <Card title="The record">
            <DetailList
              items={[
                {
                  term: "Status",
                  value: <Badge tone={STATUS_TONE[lesson.status]}>{lesson.status}</Badge>,
                },
                {
                  term: "Verdict",
                  value: (
                    <span className="flex items-center gap-2">
                      <Badge tone={VERDICT_TONE[lesson.verdict]}>
                        {lesson.verdict.replaceAll("_", " ")}
                      </Badge>
                      <span className="text-muted">
                        confidence {(lesson.confidence * 100).toFixed(0)}%
                      </span>
                    </span>
                  ),
                },
                {
                  term: "Evidence",
                  value:
                    lesson.evidence.length === 1
                      ? "1 observation"
                      : `${lesson.evidence.length} observations`,
                },
                { term: "Effect", value: effectOf(lesson) },
                { term: "Created", value: formatDateTime(lesson.createdAt) },
                { term: "Updated", value: formatDateTime(lesson.updatedAt) },
                {
                  term: "Last used",
                  value: lesson.lastUsedAt ? formatDateTime(lesson.lastUsedAt) : "never",
                },
                ...(lesson.supersededBy
                  ? [{ term: "Superseded by", value: <SupersededLink id={lesson.supersededBy} /> }]
                  : []),
                ...(lesson.retiredReason
                  ? [{ term: "Retired because", value: lesson.retiredReason.replaceAll("_", " ") }]
                  : []),
              ]}
            />
          </Card>
          <Card title="Evidence">
            {lesson.evidence.length === 0 ? (
              <p className="text-sm text-muted">
                No evidence rows: the conversation was purged after the lesson was written.
              </p>
            ) : (
              <ul className="divide-y divide-line">
                {lesson.evidence.map((evidence) => (
                  <li
                    key={evidence.id}
                    className="flex flex-wrap items-baseline justify-between gap-3 py-3 first:pt-0 last:pb-0"
                  >
                    <span className="min-w-0">
                      <Link
                        href={`/dashboard/chats/${evidence.conversationId}#seq-${evidence.seq}`}
                        className="font-medium text-brand-text hover:underline"
                      >
                        Conversation {evidence.conversationId.slice(0, 8)}
                      </Link>
                      <span className="ml-2 text-sm text-muted">turn {evidence.seq}</span>
                      {evidence.edit ? (
                        <pre className="mt-2 overflow-x-auto rounded bg-raised p-2 font-mono text-xs text-fg">
                          {JSON.stringify(evidence.edit, null, 2)}
                        </pre>
                      ) : null}
                      <span className="mt-2 block">
                        <ProbeControl
                          lessonId={lesson.id}
                          conversationId={evidence.conversationId}
                          seq={evidence.seq}
                          disabled={lesson.status === "retired"}
                        />
                      </span>
                    </span>
                    <span className="text-xs text-muted">
                      {evidence.kind} · {formatDateTime(evidence.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          {lesson.status === "retired" ? null : (
            <Card title="Review">
              <LessonActions lesson={lesson} />
            </Card>
          )}
          {lesson.status === "retired" ? null : (
            <Card title="Edit">
              <p className="mb-4 text-sm text-muted">
                The same specificity check runs here and again on accept. Saving a new cue embeds it
                with the tenant&apos;s embedding model, so retrieval and the accept-time duplicate
                check compare the cue as it reads now.
              </p>
              <LessonEditor key={lesson.updatedAt} lesson={lesson} />
            </Card>
          )}
        </div>
      </div>
    </MemoryShell>
  );
}

/** Uses before a win rate means anything (packages/experience `MIN_EFFECT_USES`, Plan 0008 E4). */
const MIN_EFFECT_USES = 10;

/** Counts always; a rate only once the sample can say something (Plan 0008 E4). */
function effectOf(lesson: { uses: number; wins: number; losses: number }): string {
  const counts = `${lesson.uses} uses · ${lesson.wins} wins · ${lesson.losses} losses`;
  if (lesson.uses < MIN_EFFECT_USES) return `${counts} · too few uses to show a rate`;
  const decided = lesson.wins + lesson.losses;
  if (decided === 0) return `${counts} · no decided outcomes yet`;
  return `${counts} · ${Math.round((lesson.wins / decided) * 100)}% helped`;
}

function SupersededLink({ id }: { id: string }) {
  return (
    <Link href={`/dashboard/memory/${id}`} className="text-brand-text hover:underline">
      the replacement lesson
    </Link>
  );
}
