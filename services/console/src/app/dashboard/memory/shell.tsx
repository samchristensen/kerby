// The Memory section's list pane, shared by the inbox and the case file: Review, Library and Retired shelves, a word
// and field filter, one cue per row, and the counts the nav badges (Plan 0008 E3). Server-rendered from the URL.
import Link from "next/link";
import type { ReactNode } from "react";
import { NavLink } from "../../_components/client.tsx";
import { Badge } from "../../_components/ui.tsx";
import { consoleService } from "../../_lib/console.ts";
import { requireChatAccess } from "../../_lib/session.ts";
import {
  ListPane,
  listItemActiveClass,
  listItemClass,
  SectionShell,
} from "../_components/panes.tsx";
import { lessonHref, MEMORY_TABS, type MemorySearch, memoryHref } from "./query.ts";

const STATUS_TONE = { proposed: "brand", live: "live", retired: "neutral" } as const;

const inputClass =
  "w-full rounded-md border border-line bg-page px-2.5 py-1.5 text-sm text-fg placeholder:text-muted/60 focus:outline-2 focus:outline-offset-0 focus:outline-brand";

export async function MemoryShell({
  search,
  children,
}: {
  search: MemorySearch;
  children: ReactNode;
}) {
  const access = await requireChatAccess();
  const service = consoleService();
  const page = await service.lessons(access, {
    status: search.status,
    ...(search.q === undefined ? {} : { q: search.q }),
    ...(search.kind === undefined ? {} : { kind: search.kind }),
    ...(search.component === undefined ? {} : { component: search.component }),
    ...(search.scope === undefined ? {} : { scope: search.scope }),
    ...(search.cursor === undefined ? {} : { cursor: search.cursor }),
    limit: 50,
  });
  const { counts } = page;
  const countFor = (tab: MemorySearch["tab"]) =>
    tab === "review" ? counts.pending : tab === "library" ? counts.live : counts.retired;

  const list = (
    <ListPane
      title="Memory"
      actions={
        <span className="flex items-center gap-3">
          <span className="text-xs font-medium text-muted">
            {counts.pending === 1 ? "1 awaiting review" : `${counts.pending} awaiting review`}
          </span>
          <Link
            href="/dashboard/memory/effect"
            className="text-xs font-medium text-brand-text hover:underline"
          >
            Effect
          </Link>
          <Link
            href="/dashboard/memory/tools"
            className="text-xs font-medium text-brand-text hover:underline"
          >
            Tools proposed
          </Link>
          <Link
            href="/dashboard/memory/settings"
            className="text-xs font-medium text-brand-text hover:underline"
          >
            Settings
          </Link>
        </span>
      }
    >
      <div role="tablist" className="flex gap-1 border-b border-line px-3 py-2">
        {MEMORY_TABS.map((tab) => {
          const active = search.tab === tab.tab;
          return (
            <Link
              key={tab.tab}
              href={memoryHref(search, { tab: tab.tab })}
              aria-current={active ? "page" : undefined}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-sm font-medium ${
                active ? "bg-brand/10 text-brand-text" : "text-muted hover:bg-raised"
              }`}
            >
              {tab.label}
              <span className={`text-xs ${active ? "text-brand-text" : "text-muted"}`}>
                {countFor(tab.tab)}
              </span>
            </Link>
          );
        })}
      </div>
      <form
        method="get"
        action="/dashboard/memory"
        className="space-y-2 border-b border-line px-3 py-3"
      >
        {search.tab === "review" ? null : <input type="hidden" name="tab" value={search.tab} />}
        <input
          type="search"
          name="q"
          defaultValue={search.q ?? ""}
          placeholder="Search cues and lessons"
          aria-label="Search cues and lessons"
          maxLength={200}
          className={inputClass}
        />
        <div className="grid grid-cols-2 gap-2">
          <select
            name="kind"
            defaultValue={search.kind ?? ""}
            aria-label="Kind"
            className={inputClass}
          >
            <option value="">Any kind</option>
            {["fact", "procedure", "invariant", "preference"].map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
          <select
            name="component"
            defaultValue={search.component ?? ""}
            aria-label="Component"
            className={inputClass}
          >
            <option value="">Any component</option>
            {["system", "guardrails", "tools", "memory", "retrieval"].map((component) => (
              <option key={component} value={component}>
                {component}
              </option>
            ))}
          </select>
        </div>
        <input
          type="text"
          name="scope"
          defaultValue={search.scope ?? ""}
          placeholder="Scope: global, prompt:…, user:…"
          aria-label="Scope"
          maxLength={300}
          className={inputClass}
        />
        <div className="flex items-center justify-between gap-2">
          <a
            href={memoryHref({ tab: search.tab, status: search.status })}
            className="text-xs text-muted hover:text-fg"
          >
            Clear filters
          </a>
          <button
            type="submit"
            className="rounded-md border border-line bg-panel px-2.5 py-1 text-xs font-medium text-fg shadow-sm hover:bg-raised"
          >
            Filter
          </button>
        </div>
      </form>
      {page.lessons.length === 0 ? (
        <p className="px-4 py-8 text-center text-sm text-muted">
          {search.tab === "review"
            ? "No lessons awaiting review."
            : search.tab === "library"
              ? "No live lessons yet."
              : "No retired lessons."}
        </p>
      ) : (
        <ul>
          {page.lessons.map((lesson) => (
            <li key={lesson.id}>
              <NavLink
                href={lessonHref(lesson.id, search)}
                className={`${listItemClass} block py-3`}
                activeClassName={listItemActiveClass}
              >
                <span className="flex items-start justify-between gap-2">
                  <span className="line-clamp-2 text-sm font-medium text-fg">{lesson.cue}</span>
                  <Badge tone={STATUS_TONE[lesson.status]}>{lesson.kind}</Badge>
                </span>
                <span className="mt-1 flex items-center justify-between gap-2 text-xs text-muted">
                  <span className="truncate">
                    {lesson.component} · {lesson.scope}
                  </span>
                  <span className="shrink-0">
                    {lesson.uses === 1 ? "1 use" : `${lesson.uses} uses`}
                  </span>
                </span>
              </NavLink>
            </li>
          ))}
        </ul>
      )}
      {page.nextCursor ? (
        <div className="border-t border-line px-4 py-3 text-center">
          <a
            href={memoryHref(search, { cursor: page.nextCursor })}
            className="text-sm font-medium text-brand-text hover:underline"
          >
            Older lessons
          </a>
        </div>
      ) : null}
    </ListPane>
  );

  return <SectionShell list={list}>{children}</SectionShell>;
}
