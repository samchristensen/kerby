import type { Metadata } from "next";
import { EmptyState } from "../../_components/ui.tsx";
import { parseMemorySearch } from "./query.ts";
import { MemoryShell } from "./shell.tsx";

export const metadata: Metadata = { title: "Memory" };

export default async function MemoryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const search = parseMemorySearch(await searchParams);
  return (
    <MemoryShell search={search}>
      <EmptyState title="Lessons the agent keeps">
        <p>
          A reflection reads one finished turn and proposes at most one lesson: a cue that describes
          the situation and an operation that names the component it changes.
        </p>
        <p>
          Review a proposal, correct it, then accept it. Only accepted lessons become live; nothing
          is injected into a turn yet.
        </p>
      </EmptyState>
    </MemoryShell>
  );
}
