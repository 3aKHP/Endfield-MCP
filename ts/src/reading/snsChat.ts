/**
 * One SNS chat as the snapshot stores it.
 *
 * Both the reader (`SnapshotReader.chat`) and the SNS reading
 * (`storyDialog.ts`) load chats through this one loader, so the stored
 * shape is checked in a single place.
 */

import type { Database } from "bun:sqlite";
import type { SnsChat } from "./types.js";

/** The chat `id`; throws when the snapshot does not carry a usable one. */
export function loadChat(db: Database, id: string): SnsChat {
  const row = db
    .query<{ data: string }, [string]>("select data from sns where id=?")
    .get(id);
  const chat = row ? (JSON.parse(row.data) as Partial<SnsChat> | null) : null;
  if (!chat?.nodes || !chat.start) throw Error(`未收录通讯 ${id}`);
  return chat as SnsChat;
}
