// Where a standing conversation is read from: the routes its owner mounted
// with `standingRoutes`, through the owner's own way of asking its server.
import type { JsonObject } from "@polyth/contracts";
import type { StandingContentsDto, StandingDayEntriesDto, StandingMatterDto, StandingMatterPageDto, StandingMattersDto, StandingResultDto, StandingSearchDto } from "@polyth/contracts/standing";

export interface StandingQuery {
  q: string;
  /** Only these kinds; absent means every kind. */
  kinds?: readonly string[];
  /** Civil days, both included. */
  from?: string;
  to?: string;
  before?: string;
}

export interface StandingSource {
  contents(before?: string): Promise<StandingContentsDto>;
  days(days: readonly string[]): Promise<StandingDayEntriesDto[]>;
  search(query: StandingQuery, signal?: AbortSignal): Promise<StandingSearchDto>;
  seen(at: number): Promise<unknown>;
  /** What branched off it; absent when its owner has no matters. */
  matters?: StandingMattersSource;
}

export interface StandingMattersSource {
  /** Those under way and the last that are over; or just these, however old. */
  list(ids?: readonly string[]): Promise<readonly StandingMatterDto[]>;
  start(text: string, from?: string): Promise<StandingMatterDto>;
  close(id: string): Promise<StandingMatterDto>;
  reopen(id: string): Promise<StandingMatterDto>;
  /** No reminders of it, or again; absent where nobody reminds. */
  mute?(id: string, muted: boolean): Promise<StandingMatterDto>;
  /** It and the versions of its result, oldest first. */
  page(id: string): Promise<StandingMatterPageDto>;
  /** A version by hand, made from the newest; refused with `status: 409` when there is a newer one. */
  edit(id: string, version: { from: string; kind: string; value: JsonObject }): Promise<StandingResultDto>;
  /** `said` is false while a question is open: then the choice is its answer, given by the page. */
  /** `words` are how the person says it; without them the option speaks for itself. */
  choose(id: string, result: string, option: string, words?: string): Promise<{ result: StandingResultDto; said: boolean }>;
}

export type StandingRequest = (path: string, init?: { method?: "POST"; body?: unknown; signal?: AbortSignal }) => Promise<unknown>;

/** `prefix` is the one given to `standingRoutes`; `params` go with every request
 *  (a project, an agent); `matters` for an owner whose book has them. */
export function standingSource(
  request: StandingRequest, prefix: string, params: Readonly<Record<string, string>> = {}, { matters = false }: { matters?: boolean } = {},
): StandingSource {
  const path = (what: string, query: ReadonlyArray<readonly [string, string | undefined]> = []): string => {
    const search = new URLSearchParams(params);
    for (const [name, value] of query) if (value) search.append(name, value);
    return `${prefix}/${what}${search.size ? `?${search}` : ""}`;
  };
  const act = (id: string, what: "close" | "reopen" | "mute" | "unmute") =>
    request(path(`matters/${encodeURIComponent(id)}/${what}`), { method: "POST", body: {} }) as Promise<StandingMatterDto>;
  return {
    ...(matters ? {
      matters: {
        list: async (ids: readonly string[] = []) => (await request(path("matters", ids.map((id) => ["id", id] as const))) as StandingMattersDto).matters,
        start: (text: string, from?: string) =>
          request(path("matters"), { method: "POST", body: { text, ...(from ? { from } : {}) } }) as Promise<StandingMatterDto>,
        close: (id: string) => act(id, "close"),
        reopen: (id: string) => act(id, "reopen"),
        mute: (id: string, muted: boolean) => act(id, muted ? "mute" : "unmute"),
        page: (id: string) => request(path(`matters/${encodeURIComponent(id)}`)) as Promise<StandingMatterPageDto>,
        edit: (id: string, body: { from: string; kind: string; value: JsonObject }) =>
          request(path(`matters/${encodeURIComponent(id)}/results`), { method: "POST", body }) as Promise<StandingResultDto>,
        choose: (id: string, result: string, option: string, words?: string) =>
          request(path(`matters/${encodeURIComponent(id)}/choose`), { method: "POST", body: { result, option, ...(words ? { words } : {}) } }) as Promise<{ result: StandingResultDto; said: boolean }>,
      },
    } : {}),
    contents: (before) => request(path("contents", [["before", before]])) as Promise<StandingContentsDto>,
    days: async (days) => (await request(path("day", days.map((day) => ["day", day] as const))) as { days: StandingDayEntriesDto[] }).days,
    search: ({ q, kinds = [], from, to, before }, signal) => request(
      path("search", [["q", q], ...kinds.map((kind) => ["kind", kind] as const), ["from", from], ["to", to], ["before", before]]),
      signal ? { signal } : {},
    ) as Promise<StandingSearchDto>,
    seen: (at) => request(path("seen"), { method: "POST", body: { at } }),
  };
}
