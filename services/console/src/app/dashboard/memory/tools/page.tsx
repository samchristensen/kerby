import type { Metadata } from "next";
import Link from "next/link";
import { formatDateTime } from "../../../_components/format.ts";
import { Card, EmptyState, PageHeader } from "../../../_components/ui.tsx";
import { consoleService } from "../../../_lib/console.ts";
import { requireChatAccess } from "../../../_lib/session.ts";

export const metadata: Metadata = { title: "Tools proposed" };

/** Tools the reflector said would have helped (ADR 0028). Kerby builds none: an admin registers an MCP server. */
export default async function ToolProposalsPage() {
  const access = await requireChatAccess();
  const proposals = await consoleService().toolProposals(access);
  return (
    <main className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-6 py-8">
        <PageHeader
          title="Tools proposed"
          description="Tools a reflection said would have made a turn easier, faster or cheaper. Nothing is built: register a tool server to add one."
          actions={
            <Link
              href="/dashboard/memory"
              className="text-sm font-medium text-brand-text hover:underline"
            >
              ← Back to Memory
            </Link>
          }
        />
        {proposals.length === 0 ? (
          <EmptyState title="No tools proposed">
            <p>A reflection proposes one when a turn shows the agent was missing a tool.</p>
          </EmptyState>
        ) : (
          <div className="space-y-4">
            {proposals.map((proposal) => (
              <Card key={proposal.id} title={proposal.name}>
                <p className="text-sm text-fg">{proposal.purpose}</p>
                {Object.keys(proposal.inputs).length > 0 ? (
                  <pre className="mt-3 overflow-x-auto rounded bg-raised p-2 font-mono text-xs text-fg">
                    {JSON.stringify(proposal.inputs, null, 2)}
                  </pre>
                ) : null}
                <p className="mt-3 text-sm text-muted">
                  <span className="font-medium">Evidence:</span> {proposal.evidence}
                </p>
                <p className="mt-2 text-xs text-muted">
                  <Link
                    href={`/dashboard/chats/${proposal.reflectionConversationId}`}
                    className="text-brand-text hover:underline"
                  >
                    From this reflection
                  </Link>{" "}
                  · {formatDateTime(proposal.createdAt)}
                </p>
              </Card>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
