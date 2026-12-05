// A direct conversation is the one chat two people of a Space share. It is
// found again by its pair, not by a client's operation id, so the key is
// derived from the Space and both ids and stored on `session/created`.
import { createHash } from "node:crypto";

/** The two people of a direct chat in the stable order every reader sees. */
export function directPeoplePair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/** Lookup key of a pair's direct chat. Hashed: it sits in event data, and
 *  nobody reading a raw log should learn a pair from a key alone. */
export function directConversationKey(spaceId: string | undefined, a: string, b: string): string {
  const [first, second] = directPeoplePair(a, b);
  return `direct-${createHash("sha256").update(`${spaceId ?? ""}\0${first}\0${second}`).digest("hex")}`;
}
