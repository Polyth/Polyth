// The versions of what a matter brought, for its page: read when it opens and
// when its chat has said more, corrected by hand, chosen from.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JsonObject } from "@polyth/contracts";
import type { StandingResultDto } from "@polyth/contracts/standing";
import { checkResult } from "../../src/resultKinds.ts";
import type { MatterEdit, StandingStream } from "../stream.ts";
import type { MatterItem } from "./groups.ts";

/** A chat at work is asked for a newer version at most this often. */
const READ_MS = 2_500;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export interface MatterResults {
  phase: "loading" | "ready" | "failed";
  versions: readonly StandingResultDto[];
  newest: StandingResultDto | undefined;
  /** The value under the person's pen, and whether it was made from an older version. */
  draft: MatterEdit | undefined;
  behind: boolean;
  read(): void;
  /** Change fields by hand; the first change begins the draft. */
  edit(patch: JsonObject): void;
  discard(): void;
  /** Make the draft, or an older version, the newest one. */
  keep(version?: Pick<StandingResultDto, "kind" | "value">): Promise<void>;
  choose(option: string, words?: string): Promise<{ said: boolean }>;
}

export function useMatterResults(stream: StandingStream, item: MatterItem, note: MatterEdit | undefined): MatterResults {
  const { id, line } = item.matter;
  const { session } = item;
  const [read, setRead] = useState<{ id: string; phase: MatterResults["phase"]; versions: readonly StandingResultDto[] }>({ id, phase: "loading", versions: [] });
  const made = useRef(0);
  const again = useCallback((): Promise<void> => {
    const before = made.current;
    return stream.matterPage(id).then(({ results }) => {
      // Something was made here meanwhile: that is newer.
      if (before === made.current) setRead((was) => (was.id === id && was.phase === "ready" && same(was.versions, results) ? was : { id, phase: "ready", versions: results }));
    }, () => { setRead((was) => (was.id === id && was.phase === "ready" ? was : { id, phase: "failed", versions: [] })); });
  }, [stream, id]);
  useEffect(() => { made.current += 1; setRead({ id, phase: "loading", versions: [] }); void again(); }, [id, again]);

  const hands = `${session?.status}:${session?.lastTurnAt ?? ""}:${line ?? ""}:${session?.updatedAt ?? ""}`;
  const last = useRef({ id, hands, at: 0 });
  useEffect(() => {
    if (last.current.id !== id) { last.current = { id, hands, at: Date.now() }; return; }
    if (last.current.hands === hands) return;
    const timer = setTimeout(() => {
      last.current = { id, hands, at: Date.now() };
      void again();
    }, Math.max(0, last.current.at + READ_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [id, hands, again]);

  const phase = read.id === id ? read.phase : "loading";
  const versions = useMemo(() => (read.id === id ? read.versions : []), [read, id]);
  const newest = versions.at(-1);
  // What it was before the pen touched it, for as long as this page is open.
  const latest = useRef({ note, newest, versions });
  latest.current = { note, newest, versions };

  const edit = useCallback((patch: JsonObject): void => {
    const { note: draft, newest: from } = latest.current;
    if (!draft && !from) return;
    const base: MatterEdit = draft ?? { from: from!.id, kind: from!.kind, value: from!.value };
    const next = { ...base, value: { ...base.value, ...patch } };
    latest.current = { ...latest.current, note: next };
    stream.note(id, { edit: next });
  }, [stream, id]);
  const discard = useCallback((): void => { latest.current = { ...latest.current, note: undefined }; stream.note(id, { edit: undefined }); }, [stream, id]);
  // Touched and not changed: nothing to keep.
  useEffect(() => () => {
    const { note: draft, versions: all } = latest.current;
    if (draft && same(all.find((one) => one.id === draft.from)?.value, draft.value)) stream.note(id, { edit: undefined });
  }, [stream, id]);

  const put = (result: StandingResultDto): void => {
    made.current += 1;
    setRead((was) => ({ id, phase: "ready", versions: [...was.versions.filter((one) => one.id !== result.id), result] }));
  };
  const keep = async (version?: Pick<StandingResultDto, "kind" | "value">): Promise<void> => {
    const { note: draft, newest: from, versions: all } = latest.current;
    const next = version ?? draft;
    if (!next || !from) return;
    if (!version && draft && same(all.find((one) => one.id === draft.from)?.value, draft.value)) { discard(); return; }
    try {
      put(await stream.editMatter(id, { from: from.id, kind: next.kind, value: next.value }));
    } catch (error) {
      // There is a newer one than this page knew: it is shown, and the person decides again.
      if ((error as { status?: unknown } | null)?.status === 409) await again();
      throw error;
    }
    if (!version) discard();
  };
  const choose = async (option: string, words?: string): Promise<{ said: boolean }> => {
    const from = latest.current.newest!;
    const { result, said } = await stream.chooseInMatter(id, from.id, option, words).catch(async (error: unknown) => { await again(); throw error; });
    put(result);
    return { said };
  };
  return { phase, versions, newest, draft: note, behind: !!note && !!newest && note.from !== newest.id, read: () => { void again(); }, edit, discard, keep, choose };
}

/** The kind and the value a page can draw: what no view here knows is read as a document. */
export function drawable(result: Pick<StandingResultDto, "kind" | "value">, known: (kind: string) => boolean): { kind: string; value: JsonObject } {
  if (known(result.kind)) return { kind: result.kind, value: result.value };
  try { return checkResult("", result.value); } catch { return { kind: "document", value: { text: "" } }; }
}
