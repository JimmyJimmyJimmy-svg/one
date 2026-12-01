import type { MessageView } from "./views";

/** A deleted message stays in the conversation only as the "deleted" line above its replies; with none it is gone. */
export function listed(m: MessageView): boolean {
  return !m.deletedAt || m.replyCount > 0;
}

/** Merge newer copies into a conversation list (by id), oldest first; deleted messages without replies drop out. */
export function mergeById(list: MessageView[], add: MessageView[]): MessageView[] {
  const map = new Map(list.map((m) => [m.id, m]));
  for (const m of add) map.set(m.id, m);
  return [...map.values()].filter(listed).sort((a, b) => a.seq - b.seq);
}
