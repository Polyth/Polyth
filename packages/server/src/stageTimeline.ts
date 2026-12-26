// Where a start or a stop of the server spends its time, in one line of the
// log: a slow one is otherwise a gap between two unrelated lines. The processor
// time says whether it worked or waited for the disk and for other programs.

export interface StageTimeline {
  /** A stage ended now; the next one begins. */
  mark(stage: string): void;
  /** One package's own share of the stage that goes through them. */
  packageDone(id: string, ms: number): void;
  summary(): string;
}

interface Clock {
  /** Milliseconds since any fixed moment. */
  now(): number;
  /** Processor time this process has used, in milliseconds. */
  worked(): number;
}

const processClock: Clock = {
  now: () => performance.now(),
  worked: () => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1_000;
  },
};

const SLOWEST = 5;
const seconds = (ms: number): string => (ms / 1_000).toFixed(1);
const list = (rows: ReadonlyArray<{ name: string; ms: number }>): string =>
  rows.map(({ name, ms }) => `${name} ${seconds(ms)}`).join(", ");

const createTimeline = (did: string, clock: Clock, from: { at: number; worked: number }): StageTimeline => {
  const stages: Array<{ name: string; ms: number }> = [];
  const packages: Array<{ name: string; ms: number }> = [];
  let last = from.at;
  return {
    mark(name) {
      const at = clock.now();
      stages.push({ name, ms: at - last });
      last = at;
    },
    packageDone(name, ms) { packages.push({ name, ms }); },
    summary() {
      const slowest = packages.filter(({ ms }) => ms >= 100).sort((a, b) => b.ms - a.ms).slice(0, SLOWEST);
      return `${did} in ${seconds(last - from.at)} s (${seconds(clock.worked() - from.worked)} s of processor time): ${list(stages)}${slowest.length ? `; slowest packages: ${list(slowest)}` : ""}`;
    },
  };
};

/** Counts from the start of the process, so loading the code is a stage too. */
export const createStartTimeline = (clock: Clock = processClock): StageTimeline =>
  createTimeline("started", clock, { at: 0, worked: 0 });

/** Counts from now. */
export const createStopTimeline = (clock: Clock = processClock): StageTimeline =>
  createTimeline("stopped", clock, { at: clock.now(), worked: clock.worked() });
