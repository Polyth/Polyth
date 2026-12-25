// Moving lines of a long notebook into what the agent knows. Nothing is chosen
// at first; a line leaves the notebook only once it has become a fact.
import { useRef, useState } from "react";
import { api, type ScheduleTaskDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, Checkbox, Dialog, Notice } from "../../../apps/web/src/components/ui/index.ts";
import { putAgent } from "./agentsStore.ts";
import { normalizeScheduleList } from "./scheduleData.ts";
import { FACT_LIMIT, refusalText, useAlive } from "./agentMemoryData.ts";

export const notebookLines = (text: string): string[] => text.split("\n").filter((line) => line.trim());
/** A line's words without its list mark. */
const factOf = (line: string): string => line.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, "");

/** The notebook as it is now, without one copy of each of these lines. */
function without(text: string, moved: readonly string[]): string {
  const left = [...moved];
  return text.split("\n").filter((line) => {
    const at = left.indexOf(line);
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  }).join("\n");
}

export default function AgentNotebookSort({ task, close, moved }: { task: ScheduleTaskDto; close: () => void; moved: () => void }) {
  const alive = useAlive();
  const [lines, setLines] = useState(() => notebookLines(task.notebook ?? "").map((line, key) => ({ key, line, problem: "" })));
  const [chosen, setChosen] = useState<ReadonlySet<number>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [problem, setProblem] = useState("");
  const move = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setProblem("");
    const done: typeof lines = [];
    const refused = new Map<number, string>();
    for (const entry of lines.filter(({ key }) => chosen.has(key))) {
      try {
        await api.agentMemoryAdd(task.id, { body: factOf(entry.line) });
        done.push(entry);
      } catch (cause) {
        refused.set(entry.key, refusalText(cause));
      }
    }
    let saved = true;
    if (done.length) {
      try {
        // Read again first: a line written meanwhile elsewhere stays.
        const { tasks } = normalizeScheduleList(await api.scheduleList(task.projectId));
        const current = tasks.find((item) => item.id === task.id);
        if (!current) throw new Error("gone");
        putAgent(await api.scheduleUpdate(task.id, { notebook: without(current.notebook ?? "", done.map(({ line }) => line)) }));
      } catch {
        saved = false;
      }
    }
    if (!alive.current) return;
    // However it ended, the lists and counts are read again.
    moved();
    if (saved && !refused.size) { close(); return; }
    const gone = new Set(saved ? done.map(({ key }) => key) : []);
    setLines((now) => now.filter(({ key }) => !gone.has(key)).map((entry) => ({ ...entry, problem: refused.get(entry.key) ?? "" })));
    setChosen(new Set());
    if (!saved) setProblem(tr("agents.mem.notSaved"));
    sending.current = false;
    setBusy(false);
  };
  return (
    <Dialog
      title={tr("agents.mem.sort")} onClose={() => { if (!sending.current) close(); }}
      footer={<>
        <Button size="sm" disabled={busy} onClick={close}>{tr("common.cancel")}</Button>
        <Button size="sm" variant="primary" busy={busy} disabled={busy || chosen.size === 0} onClick={() => void move()}>{tr("agents.mem.move")}</Button>
      </>}
    >
      <div className="agent-mem-sort">
        <p className="agent-memory-hint">{tr("agents.mem.sortHint")}</p>
        {problem && <Notice tone="error" role="alert">{problem}</Notice>}
        <ul className="agent-mem-list">
          {lines.map(({ key, line, problem: said }) => {
            const long = factOf(line).length > FACT_LIMIT;
            const note = long ? tr("agents.mem.tooLong") : said;
            return (
              <li key={key} className="agent-mem-row">
                <Checkbox
                  checked={chosen.has(key)} disabled={busy || long || !factOf(line)}
                  label={<span dir="auto">{factOf(line)}</span>}
                  {...(note ? { description: note } : {})}
                  onChange={(checked) => setChosen((now) => {
                    const next = new Set(now);
                    if (checked) next.add(key); else next.delete(key);
                    return next;
                  })}
                />
              </li>
            );
          })}
        </ul>
      </div>
    </Dialog>
  );
}
