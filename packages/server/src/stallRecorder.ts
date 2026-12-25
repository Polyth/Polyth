/**
 * Names the code that held the event loop.
 *
 * `eventLoopStall.ts` knows how long a stall lasted, never why. While this
 * recorder runs, V8 samples the main thread every 20 ms, so a stall that just
 * ended can be read back as the call path that filled it. The inspector session
 * is in-process: no debugging port is opened, and a report holds only function
 * names and source positions.
 *
 * Windows overlap on purpose. Starting the first one walks the whole heap
 * (measured: 940 ms at 850 MB), so stopping and starting once per stall would
 * cause the stalls it looks for. A window opened while another runs took 0.2 ms.
 */
import { Session } from "node:inspector";

const SAMPLE_INTERVAL_US = 20_000;
/** A call path is followed while one callee keeps at least this share. */
const PATH_SHARE = 0.5;
const FRAME_CHARS = 110;

export interface RecordedNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  children?: number[];
}

/** The part of a V8 CPU profile a report needs; times are microseconds. */
export interface RecordedProfile {
  nodes: RecordedNode[];
  startTime: number;
  endTime: number;
  samples?: number[];
  timeDeltas?: number[];
}

export interface StallRecorder {
  /** The call path of the last `ms` milliseconds. Opens a new window. */
  read(ms: number): string | undefined;
  /** Drop what was recorded so far, so a quiet server keeps little of it. */
  renew(): void;
  stop(): void;
}

const REPOSITORY = new URL("../../../", import.meta.url).href;

function frameLabel({ callFrame }: RecordedNode): string {
  const name = callFrame.functionName || "(anonymous)";
  if (!callFrame.url) return name;
  const place = callFrame.url.startsWith(REPOSITORY)
    ? callFrame.url.slice(REPOSITORY.length)
    // Outside the repository only the tail: the head can name a home directory.
    : callFrame.url.split("/").slice(-3).join("/");
  return `${name} ${place}:${callFrame.lineNumber + 1}`.slice(0, FRAME_CHARS);
}

/** Where the last `lastMs` of a profile went: the path most of the time shares,
 *  then the functions the time was spent in. */
export function describeRecording(profile: RecordedProfile, lastMs: number): string | undefined {
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const from = profile.endTime - lastMs * 1_000;
  const own = new Map<number, number>();
  let total = 0;
  let at = profile.startTime;
  for (let i = 0; i < samples.length; i += 1) {
    at += deltas[i] ?? 0;
    // A sample stands for the time until the next one, cut to the window.
    const end = i + 1 < samples.length ? at + (deltas[i + 1] ?? 0) : profile.endTime;
    const spent = end - Math.max(at, from);
    if (spent <= 0) continue;
    own.set(samples[i]!, (own.get(samples[i]!) ?? 0) + spent);
    total += spent;
  }
  if (total <= 0) return undefined;

  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const root = profile.nodes[0]!;
  const order: RecordedNode[] = [];
  for (const stack = [root]; stack.length > 0;) {
    const node = stack.pop()!;
    order.push(node);
    for (const id of node.children ?? []) stack.push(nodes.get(id)!);
  }
  // Parents precede their children in `order`, so the reverse sums bottom-up.
  const inclusive = new Map(own);
  for (const node of order.reverse()) {
    let sum = inclusive.get(node.id) ?? 0;
    for (const id of node.children ?? []) sum += inclusive.get(id) ?? 0;
    inclusive.set(node.id, sum);
  }

  const percent = (spent: number): string => `${Math.round((100 * spent) / total)}%`;
  const callees = (node: RecordedNode): RecordedNode[] => (node.children ?? [])
    .map((id) => nodes.get(id)!)
    .sort((a, b) => inclusive.get(b.id)! - inclusive.get(a.id)!);
  const path: string[] = [];
  let node = root;
  for (;;) {
    const next = callees(node)[0];
    if (!next || inclusive.get(next.id)! < total * PATH_SHARE) break;
    node = next;
    if (!node.callFrame.url.startsWith("node:")) path.push(`${percent(inclusive.get(node.id)!)} ${frameLabel(node)}`);
  }
  // Where the shared path ends, the callees it splits into.
  const split = callees(node).slice(0, 3)
    .filter((callee) => inclusive.get(callee.id)! >= total * 0.1)
    .map((callee) => `${percent(inclusive.get(callee.id)!)} ${frameLabel(callee)}`);
  const spentIn = new Map<string, number>();
  for (const [id, spent] of own) {
    const label = frameLabel(nodes.get(id)!);
    spentIn.set(label, (spentIn.get(label) ?? 0) + spent);
  }
  const top = [...spentIn].sort((a, b) => b[1] - a[1]).slice(0, 4)
    .map(([label, spent]) => `${percent(spent)} ${label}`);
  return [
    path.length > 0 ? path.join(" > ") : "no shared path",
    ...(split.length > 1 ? [`then ${split.join(", ")}`] : []),
    `time in ${top.join(", ")}`,
  ].join("; ");
}

/** Undefined where this runtime has no in-process inspector. */
export function startStallRecorder(): StallRecorder | undefined {
  const session = new Session();
  let finished: RecordedProfile | undefined;
  let window = 0;
  const title = (): string => `polyth-stall-${window}`;
  const next = (): RecordedProfile | undefined => {
    const previous = title();
    window += 1;
    console.profile(title());
    finished = undefined;
    // Delivered to the listener below before this call returns.
    console.profileEnd(previous);
    return finished;
  };
  try {
    session.connect();
    session.on("Profiler.consoleProfileFinished", ({ params }) => {
      if (params.title?.startsWith("polyth-stall-")) finished = params.profile as RecordedProfile;
    });
    session.post("Profiler.enable");
    session.post("Profiler.setSamplingInterval", { interval: SAMPLE_INTERVAL_US });
    console.profile(title());
  } catch {
    session.disconnect();
    return undefined;
  }
  return {
    read: (ms) => {
      const profile = next();
      return profile && describeRecording(profile, ms);
    },
    renew: () => { next(); },
    stop: () => {
      console.profileEnd(title());
      session.disconnect();
    },
  };
}
