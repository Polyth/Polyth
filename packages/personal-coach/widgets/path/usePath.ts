// Everything the way is drawn from, read together and read again after a change.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CoachAboutDto } from "../aboutApi.ts";
import type { CoachCommitmentDto, CoachGoalDto, CoachPathDto, CoachProposalDto, CoachRoutineDto } from "../api.ts";
import type { CoachPageProps } from "../pages.ts";
import { mainGoal } from "../pathModel.ts";
import { useCoach } from "../store.ts";
import type { WeekSource } from "../weekModel.ts";

export interface PathData {
  goals: CoachGoalDto[];
  tasks: CoachCommitmentDto[];
  routines: CoachRoutineDto[];
  proposals: CoachProposalDto[];
  /** What each day of this week holds, for every goal. */
  week: WeekSource["week"];
  /** Null when it could not be read: then no date is promised either. */
  about: CoachAboutDto | null;
}

export interface PathState {
  data: PathData | null;
  failed: boolean;
  goal: CoachGoalDto | undefined;
  /** The chosen goal's results; null until they are there. */
  way: CoachPathDto["goal"];
  wayFailed: boolean;
  pick(id: string): void;
  reload(): Promise<void>;
  /** Here at once, ahead of the server. */
  revise(change: (goal: CoachGoalDto) => CoachGoalDto): void;
  /** Does it, then reads everything again, here and in the conversation. */
  run(work: () => Promise<unknown>): Promise<void>;
}

export function usePath({ api, client, changed }: CoachPageProps): PathState {
  const revision = useCoach(client).home?.revision;
  const [data, setData] = useState<PathData | null>(null);
  const [failed, setFailed] = useState(false);
  const [picked, pick] = useState<string | null>(null);
  const [way, setWay] = useState<{ id: string; goal: CoachPathDto["goal"]; failed: boolean } | null>(null);
  const live = useRef(true);
  const turn = useRef(0);
  const latest = useRef<Promise<void>>(undefined);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const goal = data?.goals.find(({ id }) => id === picked) ?? mainGoal(data?.goals ?? []);
  const shown = useRef(goal?.id);
  shown.current = goal?.id;

  const readPath = useCallback(async (id?: string): Promise<CoachPathDto> => {
    if (!api.path) throw new Error("this server has no path");
    return api.path(id);
  }, [api]);
  const readWay = useCallback(async (id: string): Promise<void> => {
    const next = await readPath(id).then((path) => ({ id, goal: path.goal, failed: false }), () => ({ id, goal: null, failed: true }));
    if (live.current && shown.current === id) setWay(next);
  }, [readPath]);
  const reload = useCallback((): Promise<void> => {
    const mine = turn.current += 1;
    const id = shown.current;
    const read = async (): Promise<void> => {
      try {
        const [goals, tasks, routines, proposals, about, path] = await Promise.all([
          api.goals(), api.commitments(), api.routines(), api.proposals(), api.about.read().catch(() => null),
          // After a fresh start the goal it showed is no longer there: the week is read without it.
          id ? readPath(id).catch(() => readPath()) : readPath(), client.ensureLoaded(),
        ]);
        // Read once more meanwhile: that answer is the newer one, and worth the wait.
        if (mine !== turn.current) return latest.current;
        if (!live.current) return;
        setFailed(false);
        setData({ goals, tasks, routines, proposals, about, week: path });
        const of = path.goal?.id ?? id;
        if (of && shown.current === id) setWay({ id: of, goal: path.goal, failed: false });
      } catch { if (live.current && mine === turn.current) setFailed(true); }
    };
    latest.current = read();
    return latest.current;
  }, [api, client, readPath]);
  useEffect(() => { void reload(); }, [reload, revision]);

  // Another goal than the one that was read with the rest.
  const other = goal?.measure && way?.id !== goal.id ? goal.id : null;
  useEffect(() => { if (other) void readWay(other); }, [other, readWay]);

  const known = way?.id === goal?.id ? way : null;
  return {
    data, failed, goal, pick, reload,
    way: known?.goal ?? null,
    wayFailed: !!known?.failed,
    revise: (change) => setData((now) => now && { ...now, goals: now.goals.map(change) }),
    async run(work) {
      await work();
      changed();
      await client.refresh().catch(() => undefined);
      await reload();
    },
  };
}
