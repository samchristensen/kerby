// The Memory list pane's URL: which shelf is open, the filters, and the page cursor. The page owns this state so a
// filtered list is a real URL a person can reload or share, and the case file keeps the list around it (Plan 0008 E3).
import type { LessonComponent, LessonKind, LessonStatus } from "@kerby/contracts";

export const MEMORY_TABS = [
  { tab: "review", label: "Review", status: "proposed" },
  { tab: "library", label: "Library", status: "live" },
  { tab: "retired", label: "Retired", status: "retired" },
] as const;

type MemoryTab = (typeof MEMORY_TABS)[number]["tab"];

const KINDS: readonly LessonKind[] = ["fact", "procedure", "invariant", "preference"];
const COMPONENTS: readonly LessonComponent[] = [
  "system",
  "guardrails",
  "tools",
  "memory",
  "retrieval",
];

export type MemorySearch = {
  tab: MemoryTab;
  status: LessonStatus;
  q?: string;
  kind?: LessonKind;
  component?: LessonComponent;
  scope?: string;
  cursor?: string;
};

const first = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

export function parseMemorySearch(
  input: Record<string, string | string[] | undefined>,
): MemorySearch {
  const requested = first(input.tab);
  const tab = MEMORY_TABS.find((item) => item.tab === requested) ?? MEMORY_TABS[0];
  const kind = first(input.kind);
  const component = first(input.component);
  const q = first(input.q)?.trim();
  const scope = first(input.scope)?.trim();
  const cursor = first(input.cursor)?.trim();
  return {
    tab: tab.tab,
    status: tab.status,
    ...(q ? { q: q.slice(0, 200) } : {}),
    ...(KINDS.includes(kind as LessonKind) ? { kind: kind as LessonKind } : {}),
    ...(COMPONENTS.includes(component as LessonComponent)
      ? { component: component as LessonComponent }
      : {}),
    ...(scope ? { scope: scope.slice(0, 300) } : {}),
    ...(cursor ? { cursor } : {}),
  };
}

/** The same shelf and filters, with `overrides`; changing the shelf or a filter drops the page cursor. */
function memoryQuery(search: MemorySearch, overrides: Partial<MemorySearch> = {}): string {
  const next: MemorySearch = { ...search, ...overrides };
  const filterChanged =
    overrides.tab !== undefined ||
    overrides.q !== undefined ||
    overrides.kind !== undefined ||
    overrides.component !== undefined ||
    overrides.scope !== undefined;
  const params = new URLSearchParams();
  if (next.tab !== "review") params.set("tab", next.tab);
  if (next.q) params.set("q", next.q);
  if (next.kind) params.set("kind", next.kind);
  if (next.component) params.set("component", next.component);
  if (next.scope) params.set("scope", next.scope);
  if (next.cursor && !filterChanged) params.set("cursor", next.cursor);
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

/** The list pane's own address for a shelf or filter change. */
export const memoryHref = (search: MemorySearch, overrides: Partial<MemorySearch> = {}): string =>
  `/dashboard/memory${memoryQuery(search, overrides)}`;

/** One lesson's case file, with the list pane's state kept around it. */
export const lessonHref = (id: string, search: MemorySearch): string =>
  `/dashboard/memory/${id}${memoryQuery(search)}`;
