// Everything about one run, under what can be done with its message: what went
// wrong word for word, then in pale lines how long it took and how the work
// went. What the message itself shows is not repeated here.
import { useState, type ReactNode } from "react";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { TextWithChats } from "../../../apps/web/src/markdown.tsx";
import { CheckIcon, ChevronRightIcon, ClockIcon, Icon, RedoIcon } from "../../../apps/web/src/components/ui/index.ts";
import { AgentFileRow, runFiles } from "./AgentFiles.tsx";
import { shortDuration } from "./agentLive.ts";
import { backupOf } from "./agentModel.ts";
import { useAgentPage } from "./agentPage.tsx";
import { endedBadly, failureTitle } from "./agentFailure.ts";

const UNITS = () => ({ s: tr("agents.unitSeconds"), min: tr("agents.unitMinutes"), h: tr("agents.unitHours") });

const isRun = (data: unknown): data is ScheduleRunDto => !!data && typeof (data as ScheduleRunDto).startedAt === "number" && typeof (data as ScheduleRunDto).status === "string";

function factsOf(run: ScheduleRunDto, agent: ScheduleTaskDto): string {
  const backup = backupOf(run, agent);
  const began = run.trigger === "heartbeat" ? tr("agents.triggerHeartbeat")
    : run.trigger === "event" ? tr("agents.eventRun")
      // The words it answers stand right above it.
      : run.trigger === "manual" ? (run.input || run.attachments?.length ? "" : tr("agents.manualRun"))
        : tr("agents.chat.bySchedule");
  return [
    began,
    run.finishedAt ? tr("agents.tookValue", { duration: shortDuration(run.finishedAt - run.startedAt, UNITS()) }) : "",
    run.late ? tr("agents.lateRun") : "",
    backup ? tr("agents.ranOnBackupValue", { count: backup }) : "",
    run.resumed && run.status === "ok" ? tr("agents.run.resumedValue", { count: run.resumed }) : "",
    run.steered ? tr("agents.run.steered") : "",
  ].filter(Boolean).map((part, index) => (index ? part.charAt(0).toLocaleLowerCase() : part.charAt(0).toLocaleUpperCase()) + part.slice(1)).join(" · ");
}

/** A pale line that opens in place. */
function Fold({ label, count, children }: { label: string; count?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="standing-about-line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{label}</span>{count && <span>{count}</span>}<Icon icon={ChevronRightIcon} size="sm" />
      </button>
      {open && <ol>{children}</ol>}
    </>
  );
}

export function AgentDetails({ entry }: { entry: StandingEntryDto }) {
  const { agent } = useAgentPage();
  const run = isRun(entry.data) ? entry.data : null;
  if (!run) return null;
  // Its message shows what it gave itself; only a report has them.
  const given = entry.kind === "report" && !endedBadly(run);
  const files = runFiles(run, true).filter(({ source }) => !given || source !== "agent");
  const steps = run.timeline ?? [];
  const notes = run.remembered ?? [];
  const error = run.status !== "ok" ? run.error?.trim() : "";
  const facts = factsOf(run, agent);
  if (!error && !run.note && !facts && !files.length && !steps.length && !notes.length) return null;
  return (
    <div className="standing-about-rest">
      {error && <section aria-label={tr("agents.chat.rawError")}><p>{failureTitle(run)}</p><pre className="standing-raw">{error}</pre></section>}
      {run.note && <p>{tr("agents.wakeNoteValue", { note: run.note })}</p>}
      {steps.length > 0 ? (
        <Fold label={facts || tr("agents.stepsValue", { count: steps.length })} {...(facts ? { count: tr("agents.stepsValue", { count: steps.length }) } : {})}>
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
        </Fold>
      ) : facts && <p className="standing-about-line"><span>{facts}</span></p>}
      {files.length > 0 && (
        <Fold label={tr("agents.artifactsValue", { count: files.length })}>
          {files.map((artifact) => <li key={`${artifact.kind}:${artifact.ref}`}><AgentFileRow artifact={artifact} run={run} className="standing-sheet-row" /></li>)}
        </Fold>
      )}
      {notes.length > 0 && (
        <Fold label={tr("agents.rememberedValue", { count: notes.length })}>
          {notes.map((note) => <li key={note}><Icon icon={CheckIcon} size="sm" /><span><TextWithChats text={note} /></span></li>)}
        </Fold>
      )}
    </div>
  );
}
