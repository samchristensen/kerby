import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { consoleService } from "../../../_lib/console.ts";
import { requireChatAccess } from "../../../_lib/session.ts";
import { ChatThread } from "./thread.tsx";

export const metadata: Metadata = { title: "Chat" };

export default async function ChatPage({ params }: { params: Promise<{ chatId: string }> }) {
  const access = await requireChatAccess();
  const { chatId } = await params;
  const service = consoleService();
  const chat = await service.chat(access, chatId);
  if (!chat) notFound();
  // What the reflection loop did with each turn comes from the api's record, as does a reflection's talk with the
  // curator (ADR 0028).
  const [experience, rounds] = await Promise.all([
    service.turnExperience(access, chat.id),
    chat.kind === "reflection" ? service.curationRounds(access, chat.id) : Promise.resolve([]),
  ]);
  // Keyed, so moving from one conversation to another starts its state afresh.
  return <ChatThread key={chat.id} chat={chat} experience={experience} rounds={rounds} />;
}
