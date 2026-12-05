import type { JsonObject } from "@polyth/contracts";

/** What `reduceEvent` computes once per event and hands to every family reducer. */
export interface ReduceContext {
  d: JsonObject;
  messageCountBefore: number;
}
