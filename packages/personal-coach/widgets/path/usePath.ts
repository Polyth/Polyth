// Everything the way is drawn from, read together and read again after a change.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CoachAboutDto } from "../aboutApi.ts";
import type { CoachCommitmentDto, CoachGoalDto, CoachPathDto, CoachProposalDto, CoachRoutineDto } from "../api.ts";
import type { CoachPageProps } from "../pages.ts";
import { mainGoal } from "../pathModel.ts";
import { useCoach } from "../store.ts";

export interface PathData {
  goals: CoachGoalDto[];
  tasks: CoachCommitmentDto[];
  routines: CoachRoutineDto[];
  proposals: CoachProposalDto[];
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
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const goal = data?.goals.find(({ id }) => id === picked) ?? mainGoal(data?.goals ?? []);
  const shown = useRef(goal?.id);
  shown.current = goal?.id;

  const readWay = useCallback(async (id: string): Promise<void> => {
    try {
      if (!api.path) throw new Error("this server has no path");
      const next = await api.path(id);
      if (live.current && shown.current === id) setWay({ id, goal: next.goal, failed: false });
    } catch { if (live.current && shown.current === id) setWay((now) => (now?.id === id && now.goal ? now : { id, goal: null, failed: true })); }
  }, [api]);
  const reload = useCallback(async (): Promise<void> => {
    const mine = turn.current += 1;
    try {
      const [goals, tasks, routines, proposals, about] = await Promise.all([
        api.goals(), api.commitments(), api.routines(), api.proposals(), api.about.read().catch(() => null), client.ensureLoaded(),
      ]);
      if (!live.current || mine !== turn.current) return;
      setFailed(false);
      setData({ goals, tasks, routines, proposals, about });
      if (shown.current && goals.some(({ id }) => id === shown.current)) void readWay(shown.current);
    } catch { if (live.current && mine === turn.current) setFailed(true); }
  }, [api, client, readWay]);
  useEffect(() => { void reload(); }, [reload, revision]);

  const goalId = goal?.id;
  const measured = !!goal?.measure;
  useEffect(() => { if (goalId && measured) void readWay(goalId); }, [goalId, measured, readWay]);

  return {
    data, failed, goal, pick, reload,
    way: way?.id === goalId ? way?.goal ?? null : null,
    wayFailed: way?.id === goalId && !!way?.failed,
    revise: (change) => setData((now) => now && { ...now, goals: now.goals.map(change) }),
    async run(work) {
      await work();
      changed();
      await client.refresh().catch(() => undefined);
      await reload();
    },
  };
}
