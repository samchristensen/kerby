"use client";
// The conversations pane: the first page from the server, refreshed every few seconds (a chat the tenant's code
// starts through the API shows up without a reload), and further pages on demand.
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import type { ChatListView, ChatSummaryView } from "../../../types/index.ts";
import { NavLink } from "../../_components/client.tsx";
import { formatDateTime } from "../../_components/format.ts";
import { Badge } from "../../_components/ui.tsx";
import { listItemActiveClass, listItemClass } from "../_components/panes.tsx";
import { listChatsAction } from "./actions.ts";

const REFRESH_MS = 8_000;

function ChatItem({ chat }: { chat: ChatSummaryView }) {
  return (
    <li>
      <NavLink
        href={`/dashboard/chats/${chat.id}`}
        className={listItemClass}
        activeClassName={listItemActiveClass}
      >
        <span className="flex items-center justify-between gap-2">
          <span
            className={`truncate text-sm font-medium ${chat.title ? "text-fg" : "text-muted italic"}`}
          >
            {chat.title ?? "Untitled chat"}
          </span>
          {chat.kind !== "chat" ? (
            <Badge tone="neutral">{chat.kind === "eval" ? "Eval" : "Reflection"}</Badge>
          ) : chat.origin === "console" ? (
            <Badge tone="brand">Console</Badge>
          ) : chat.origin === "studio" ? (
            <Badge tone="live">Studio</Badge>
          ) : (
            <Badge tone="neutral">API</Badge>
          )}
        </span>
        <span className="mt-1 flex items-center justify-between gap-2 text-xs text-muted">
          <code className="truncate font-mono">{chat.model}</code>
          <span className="shrink-0">{formatDateTime(chat.updatedAt)}</span>
        </span>
        {chat.origin === "api" && chat.externalUserId ? (
          <span className="mt-0.5 block truncate text-xs text-muted">
            user {chat.externalUserId}
          </span>
        ) : null}
      </NavLink>
    </li>
  );
}

export function ChatList({ initial }: { initial: ChatListView }) {
  // The newest page, refreshed; and the pages "Load older chats" added after it, with where the next one starts.
  const [head, setHead] = useState(initial);
  const [older, setOlder] = useState<ChatListView | undefined>();
  const [loading, setLoading] = useState(false);
  // Eval cases and reflections are conversations too, hidden unless the person asks for them.
  const [all, setAll] = useState(false);
  const pathname = usePathname();

  // Again on every navigation too: a chat just made is at the top.
  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      if (document.visibilityState === "hidden") return;
      const page = await listChatsAction(undefined, all).catch(() => undefined);
      if (!cancelled && page) setHead(page);
    };
    void refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pathname, all]);

  const cursor = older ? older.nextCursor : head.nextCursor;
  const inHead = new Set(head.chats.map((chat) => chat.id));
  const chats = [...head.chats, ...(older?.chats ?? []).filter((chat) => !inHead.has(chat.id))];

  async function loadOlder() {
    if (!cursor) return;
    setLoading(true);
    try {
      const page = await listChatsAction(cursor, all);
      setOlder({ chats: [...(older?.chats ?? []), ...page.chats], nextCursor: page.nextCursor });
    } finally {
      setLoading(false);
    }
  }

  const toggle = (
    <label className="flex items-center gap-2 px-4 py-2 text-xs text-muted">
      <input
        type="checkbox"
        checked={all}
        onChange={(event) => {
          setOlder(undefined);
          setAll(event.target.checked);
        }}
      />
      Show eval cases and reflections
    </label>
  );
  if (chats.length === 0) {
    return (
      <>
        {toggle}
        <p className="px-4 py-8 text-center text-sm text-muted">
          No conversations yet. Start one here, or call the API.
        </p>
      </>
    );
  }
  return (
    <>
      {toggle}
      <ul>
        {chats.map((chat) => (
          <ChatItem key={chat.id} chat={chat} />
        ))}
      </ul>
      {cursor ? (
        <div className="p-3">
          <button
            type="button"
            onClick={loadOlder}
            disabled={loading}
            className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm font-medium text-fg shadow-sm hover:bg-raised disabled:opacity-60"
          >
            {loading ? "Loading…" : "Load older chats"}
          </button>
        </div>
      ) : null}
    </>
  );
}
