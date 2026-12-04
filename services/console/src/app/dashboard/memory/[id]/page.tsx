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
              {lesson.pendingRevision !== null ? (
                <Badge tone="brand">refinement waiting</Badge>
              ) : null}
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
                { term: "Revision", value: `${lesson.revision}` },
                {
                  term: "Observations",
                  value:
                    lesson.observations === 1
                      ? "1 reflection arrived at it"
                      : `${lesson.observations} reflections arrived at it`,
                },
                {
                  term: "Evidence",
                  value:
                    lesson.evidence.length === 1
                      ? "1 observation"
                      : `${lesson.evidence.length} observations`,
                },
                { term: "Uses", value: `${lesson.uses} turns saw it` },
                { term: "Created", value: formatDateTime(lesson.createdAt) },
                { term: "Updated", value: formatDateTime(lesson.updatedAt) },
                {
                  term: "Last used",
                  value: lesson.lastUsedAt ? formatDateTime(lesson.lastUsedAt) : "never",
                },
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
