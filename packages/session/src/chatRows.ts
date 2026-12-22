// Rows of append-only chats held in memory: read once, then only what was added
// since. A standing conversation asks the same few chats for every open, day
// and letter of a search; the log itself keeps a chat's messages among its tool
// events and in the order they were written, not by their time.

export interface ChatRows<T> {
  /** The rows of these chats, up to date; one array per chat, in the order they were written. */
  read(chatIds: readonly string[]): Promise<T[][]>;
  forget(chatId: string): void;
  clear(): void;
}

export interface ChatRowsOptions<T> {
  /** Rows written after a seq, oldest first. `read` counts what was looked at,
   *  `last` is the seq it reached; fewer than `limit` read means there are no more. */
  next(chatId: string, afterSeq: number, limit: number): { rows: readonly T[]; read: number; last: number };
  /** Rows read between two breaths of the event loop. */
  batch: number;
  sizeOf(row: T): number;
  /** Total size kept for chats that are not being read. */
  keep: number;
  /** Everything is let go this long after the last read. */
  idleMs?: number;
}

export function createChatRows<T>({ next, batch, sizeOf, keep, idleMs = 10 * 60_000 }: ChatRowsOptions<T>): ChatRows<T> {
  interface Chat { rows: T[]; seq: number; size: number; reading: Promise<void> }
  const chats = new Map<string, Chat>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const catchUp = async (id: string, chat: Chat): Promise<void> => {
    for (;;) {
      const added = next(id, chat.seq, batch);
      if (added.read) chat.seq = added.last;
      for (const row of added.rows) { chat.rows.push(row); chat.size += sizeOf(row); }
      if (added.read < batch || chats.get(id) !== chat) return;
      await new Promise((resolve) => { setImmediate(resolve); });
    }
  };

  const trim = (inUse: ReadonlySet<string>): void => {
    let size = 0;
    for (const chat of chats.values()) size += chat.size;
    for (const [id, chat] of chats) {
      if (size <= keep) return;
      if (inUse.has(id)) continue;
      chats.delete(id);
      size -= chat.size;
    }
  };

  return {
    async read(chatIds) {
      const out: T[][] = [];
      for (const id of chatIds) {
        const chat = chats.get(id) ?? { rows: [], seq: 0, size: 0, reading: Promise.resolve() };
        // The last one read is the last one let go.
        chats.delete(id);
        chats.set(id, chat);
        chat.reading = chat.reading.catch(() => undefined).then(() => catchUp(id, chat));
        await chat.reading;
        out.push(chat.rows);
      }
      trim(new Set(chatIds));
      clearTimeout(timer);
      timer = setTimeout(() => chats.clear(), idleMs);
      timer.unref?.();
      return out;
    },
    forget(chatId) { chats.delete(chatId); },
    clear() { clearTimeout(timer); chats.clear(); },
  };
}
