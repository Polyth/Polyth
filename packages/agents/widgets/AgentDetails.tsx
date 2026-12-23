// Everything about one run, on the surface a long press opens: one pale line of
// facts, what went wrong word for word, its files, and how the work went.
import { useState, type ReactNode } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { ScheduleRunDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  CheckIcon, ChevronDownIcon, ChevronRightIcon, ClockIcon, Icon, ListViewIcon, NotebookIcon, RedoIcon, type LucideIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import { AgentFileRow, runFiles } from "./AgentFiles.tsx";
import { shortDuration } from "./agentLive.ts";
import { failureTitle } from "./agentFailure.ts";

const UNITS = () => ({ s: tr("agents.unitSeconds"), min: tr("agents.unitMinutes"), h: tr("agents.unitHours") });

const isRun = (data: unknown): data is ScheduleRunDto => !!data && typeof (data as ScheduleRunDto).startedAt === "number" && typeof (data as ScheduleRunDto).status === "string";

function factsOf(run: ScheduleRunDto): string {
  const began = run.trigger === "heartbeat" ? tr("agents.triggerHeartbeat")
    : run.trigger === "event" ? tr("agents.eventRun")
      : run.trigger === "manual" ? (run.input || run.attachments?.length ? tr("agents.chat.byMessage") : tr("agents.manualRun"))
        : tr("agents.chat.bySchedule");
  return [
    began,
    run.finishedAt ? tr("agents.tookValue", { duration: shortDuration(run.finishedAt - run.startedAt, UNITS()) }) : "",
    run.late ? tr("agents.lateRun") : "",
    run.backup ? tr("agents.ranOnBackupValue", { count: run.backup }) : "",
    run.resumed && run.status === "ok" ? tr("agents.run.resumedValue", { count: run.resumed }) : "",
    run.steered ? tr("agents.run.steered") : "",
  ].filter(Boolean).map((part, index) => (index ? part.charAt(0).toLocaleLowerCase() + part.slice(1) : part)).join(", ");
}

/** A row that opens in place. */
function Fold({ icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <button type="button" className="standing-sheet-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon icon={icon} size="lg" /><span>{label}</span><Icon icon={open ? ChevronDownIcon : ChevronRightIcon} size="sm" />
      </button>
      {open && children}
    </li>
  );
}

export function AgentDetails({ entry }: { entry: StandingEntryDto }) {
  const run = isRun(entry.data) ? entry.data : null;
  if (!run) return null;
  const files = runFiles(run, true);
  const steps = run.timeline ?? [];
  const notes = run.remembered ?? [];
  const error = run.status !== "ok" ? run.error?.trim() : "";
  return (
    <>
      <p className="standing-facts">{factsOf(run)}</p>
      {error && <section aria-label={tr("agents.chat.rawError")}><p>{failureTitle(run)}</p><pre className="standing-raw">{error}</pre></section>}
      {run.note && <p className="standing-facts">{tr("agents.wakeNoteValue", { note: run.note })}</p>}
      {(files.length > 0 || steps.length > 0 || notes.length > 0) && (
        <ul className="standing-sheet-rows">
          {files.map((artifact) => <li key={`${artifact.kind}:${artifact.ref}`}><AgentFileRow artifact={artifact} run={run} className="standing-sheet-row" /></li>)}
          {steps.length > 0 && (
            <Fold icon={ListViewIcon} label={tr("agents.stepsValue", { count: steps.length })}>
              <ol>
                {steps.map((step, index) => (
                  <li key={index}>
                    <Icon icon={step.kind === "wait" ? ClockIcon : step.kind === "resume" ? RedoIcon : CheckIcon} size="sm" />
                    <span>
                      {step.kind === "resume" ? tr("agents.steps.resumed")
                        : step.kind !== "wait" ? step.text
                          : [step.until ? tr("agents.waitedValue", { duration: shortDuration(step.until - step.at, UNITS()) }) : tr("agents.waitedOpen"), step.text].filter(Boolean).join(": ")}
                    </span>
                  </li>
                ))}
              </ol>
            </Fold>
          )}
          {notes.length > 0 && (
            <Fold icon={NotebookIcon} label={tr("agents.rememberedValue", { count: notes.length })}>
              <ol>{notes.map((note) => <li key={note}><Icon icon={CheckIcon} size="sm" /><span>{note}</span></li>)}</ol>
            </Fold>
          )}
        </ul>
      )}
    </>
  );
}
