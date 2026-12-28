// What any entry may ask of the canvas it stands on.
import { createContext, useContext, useSyncExternalStore } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { StandingLabels } from "../src/labels.ts";
import type { StandingStream } from "./stream.ts";
import type { StandingKinds, StandingReturn, StandingSending, StandingTarget, StandingWho } from "./types.ts";

/** The entry whose actions are shown now. A store of its own: showing them
 *  draws that entry again and no other. */
export interface StandingActed {
  entry: StandingEntryDto;
  from: HTMLElement;
  /** The line under it is in sight, with its signs: they are not said twice. */
  lined?: boolean;
}
export interface StandingActing {
  get(): StandingActed | null;
  set(next: StandingActed | null): void;
  subscribe(listener: () => void): () => void;
}

export function createActing(): StandingActing {
  const listeners = new Set<() => void>();
  let now: ReturnType<StandingActing["get"]> = null;
  return {
    get: () => now,
    set(next) {
      if (next === now) return;
      now = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const useActing = (acting: StandingActing): ReturnType<StandingActing["get"]> =>
  useSyncExternalStore(acting.subscribe, acting.get);

export interface StandingContextValue {
  stream: StandingStream;
  who: StandingWho;
  kinds: StandingKinds;
  labels: StandingLabels;
  /** The chat's project, for links and files in the words. */
  projectId: string | undefined;
  /** Send the person's words, as if they had typed them: a tapped answer. */
  say(text: string, how?: StandingSending): void;
  /** Hand the word to the person: their composer, with a start or a hint in it. */
  compose(draft?: { text?: string; hint?: string }): void;
  /** What the composer asks for while it is empty, without taking the focus;
   *  null gives it its own words back. */
  hint(words: string | null): void;
  /** Bring an entry or a day into view; `back` names where the reader came from. */
  jump(target: StandingTarget, back?: StandingReturn): Promise<boolean>;
  openHistory(query?: string): void;
  /** What is about to change under this element must not move it. */
  hold(element: Element): void;
  /** Ready answers are on screen until the returned function is called: the
   *  composer says that own words will do as well. */
  asking(): () => void;
  acting: StandingActing;
  /** What opens the chat an entry stands in, whole, out of the sign that was
   *  pressed; `passage` is what to land on in it. Null where there is none. */
  whole(entry: StandingEntryDto): ((from: HTMLElement, passage?: string) => void) | null;
  /** Both sides speak in bubbles, a day is one quiet word. */
  bubbles: boolean;
  /** Everything about an entry opens on a surface of its own (press.ts). */
  detailed: boolean;
  /** The person writes in the composer of an ordinary chat (`StandingField.chat`). */
  chatField: boolean;
}

const StandingContext = createContext<StandingContextValue | null>(null);
export const StandingProvider = StandingContext.Provider;

export function useStanding(): StandingContextValue {
  const value = useContext(StandingContext);
  if (!value) throw new Error("useStanding is for entries of a standing conversation");
  return value;
}

/** The same where a piece may also stand alone: a page beside the stream, a test. */
export const useStandingOptional = (): StandingContextValue | null => useContext(StandingContext);
