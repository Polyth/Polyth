// The versions of what each matter brought, one file per matter beside the
// records of its conversation. Nobody reads one without having been let to the
// matter first: this only keeps them. Node-only.
import { randomInt } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { StandingResultDto } from "@polyth/contracts/standing";
import { atomicWriteSync } from "@polyth/plugins/atomic-write";

export const RESULTS_MAX = 30;

/** As it is kept. `seen`: the matter's chat has been told of this version by hand. */
export interface StandingResult extends StandingResultDto { seen?: boolean }

export interface ResultStore {
  /** Oldest first; empty for a matter that brought nothing yet. */
  list(matter: string): readonly StandingResult[];
  /** `on` is the version it is made from, which has to be the newest still. */
  add(matter: string, result: Omit<StandingResult, "id">, on?: string): StandingResult;
  /** Change the newest in place: a choice, or that its chat knows of it. */
  mark(matter: string, id: string, change: (result: StandingResult) => StandingResult): StandingResult;
  drop(matter: string): void;
}

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });
/** Somebody made a newer one meanwhile. */
export const outdated = (): Error => fail("conflict", "there is a newer version");

const isResult = (value: unknown): value is StandingResult => {
  const one = value as Partial<StandingResult> | null;
  return !!one && typeof one.id === "string" && typeof one.kind === "string" && Number.isFinite(one.at)
    && !!one.value && typeof one.value === "object" && !Array.isArray(one.value) && typeof one.sentence === "string";
};

const newId = (): string => `result_${Array.from({ length: 12 }, () => randomInt(36).toString(36)).join("")}`;

export function openResults(folder: string): ResultStore {
  const fileOf = (matter: string): string => {
    // Made here (`matter_…`), and checked still: it becomes a name of a file.
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(matter)) throw fail("not-found", "there is no such matter");
    return join(folder, `${matter}.json`);
  };
  const list = (matter: string): readonly StandingResult[] => {
    const file = fileOf(matter);
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { results?: unknown };
      if (!Array.isArray(parsed.results) || !parsed.results.every(isResult)) throw new Error("unexpected shape");
      return parsed.results;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      console.error(`[polyth] a matter's results are damaged: ${file}`, error);
      throw fail("unavailable", "the results cannot be read");
    }
  };
  const write = (matter: string, results: readonly StandingResult[]): void => {
    mkdirSync(folder, { recursive: true });
    atomicWriteSync(fileOf(matter), `${JSON.stringify({ version: 1, results })}\n`, 0o600);
  };
  return {
    list,
    add(matter, result, on) {
      const known = list(matter);
      if (on !== undefined && known.at(-1)?.id !== on) throw outdated();
      const from = known.at(-1)?.id;
      const added: StandingResult = { id: newId(), ...(from ? { from } : {}), ...result };
      write(matter, [...known, added].slice(-RESULTS_MAX));
      return added;
    },
    mark(matter, id, change) {
      const known = list(matter);
      const newest = known.at(-1);
      if (newest?.id !== id) throw outdated();
      const changed = change(newest);
      write(matter, [...known.slice(0, -1), changed]);
      return changed;
    },
    drop: (matter) => { rmSync(fileOf(matter), { force: true }); },
  };
}

export const resultDto = ({ seen: _seen, ...result }: StandingResult): StandingResultDto => result;
