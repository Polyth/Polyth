import { useCallback, useEffect, useRef, useState } from "react";
import type { CoachAboutDto } from "../aboutApi.ts";
import type { CoachPageProps } from "../pages.ts";
import { useCoach } from "../store.ts";

export interface AboutState {
  about: CoachAboutDto | null;
  failed: boolean;
  reload(): Promise<void>;
  /** Does it, then reads everything again, here and in the conversation. */
  run(work: () => Promise<unknown>): Promise<void>;
}

export function useAbout({ api, client, changed }: CoachPageProps): AboutState {
  const revision = useCoach(client).home?.revision;
  const [read, setRead] = useState<CoachAboutDto | null>(null);
  const [failed, setFailed] = useState(false);
  const live = useRef(true);
  const turn = useRef(0);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const reload = useCallback(async (): Promise<void> => {
    const mine = turn.current += 1;
    try {
      // What is held is told apart: without it the facts can still be read.
      const [about] = await Promise.all([api.about.read(), client.ensureLoaded().catch(() => undefined)]);
      if (!live.current || mine !== turn.current) return;
      setFailed(false);
      setRead(about);
    } catch { if (live.current && mine === turn.current) setFailed(true); }
  }, [api, client]);
  useEffect(() => { void reload(); }, [reload, revision]);
  return {
    about: read, failed, reload,
    async run(work) {
      await work();
      changed();
      await reload();
    },
  };
}
