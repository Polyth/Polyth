// Which conversation messages the "New task" dialog is open over. The entry
// lives in the composer's selection bar, the dialog in the app layers.
import { useSyncExternalStore } from "react";

export interface NewTaskRequest {
  conversationId: string;
  seqs: readonly number[];
  /** Leaves the host's selection mode once the task exists. */
  done?: () => void;
}

let request: NewTaskRequest | null = null;
const listeners = new Set<() => void>();
const read = () => request;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const set = (next: NewTaskRequest | null) => {
  request = next;
  for (const listener of listeners) listener();
};

export const openNewTask = (next: NewTaskRequest): void => set({ ...next, seqs: [...next.seqs] });
export const closeNewTask = (): void => set(null);
export const useNewTaskRequest = (): NewTaskRequest | null => useSyncExternalStore(subscribe, read, read);
