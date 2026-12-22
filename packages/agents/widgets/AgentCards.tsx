// The cards above the composer: a repository version waiting for review,
// questions the run asks and the product's own permission cards. They stay
// the same cards the page had; only the stream below them is new.
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import ChatActionButton from "../../../apps/web/src/components/ChatActionButton.tsx";
import {
  Button, ExternalLinkIcon, GlassDock, Icon, ShieldAlertIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import { useSessionModel } from "../../../apps/web/src/store.ts";
import { shortDuration, type AgentLive } from "./agentLive.ts";
import { useNow } from "./agentClock.ts";
import { timeOf } from "./agentDates.ts";

const UNITS = () => ({ s: tr("agents.unitSeconds"), min: tr("agents.unitMinutes"), h: tr("agents.unitHours") });

type WaitingRequest = NonNullable<ScheduleRunDto["waiting"]>[number];

/** The permission requests of each run; a run's session shows them on one card. */
function permissionRuns(waiting: AgentLive["waiting"]): Array<{ run: ScheduleRunDto; requests: WaitingRequest[] }> {
  const runs = new Map<string, { run: ScheduleRunDto; requests: WaitingRequest[] }>();
  for (const { run, request } of waiting) {
    if (request.kind !== "permission") continue;
    const entry = runs.get(run.runId) ?? { run, requests: [] };
    entry.requests.push(request);
    runs.set(run.runId, entry);
  }
  return [...runs.values()];
}

/** How long a request has waited, and what the agent's policy does about it. */
function waitLine(task: ScheduleTaskDto, request: WaitingRequest, now: number): string {
  const policy = task.approvals && task.approvals.onTimeout !== "wait"
    ? tr(task.approvals.onTimeout === "reject" ? "agents.deniesAtValue" : "agents.stopsAtValue", {
      time: timeOf(request.since + task.approvals.timeoutMinutes * 60_000),
    })
    : "";
  return `${tr("agents.waitingForValue", { duration: shortDuration(now - request.since, UNITS()) })}${policy ? ` · ${policy}` : ""}`;
}

function QuestionCard({ task, run, request, onOpenSession }: {
  task: ScheduleTaskDto;
  run: ScheduleRunDto;
  request: WaitingRequest;
  onOpenSession?: (sessionId: string) => void;
}) {
  const now = useNow(true);
  return (
    <GlassDock className="agent-request" role="group" aria-label={tr("agents.requestQuestion")}>
      <div className="agent-request-head">
        <span className="agent-request-icon" aria-hidden="true"><Icon icon={ShieldAlertIcon} size="sm" /></span>
        <span className="agent-request-heading">
          <span className="agent-request-title">{tr("agents.asksYou")}</span>
          <span className="agent-request-when">{waitLine(task, request, now || Date.now())}</span>
        </span>
        {run.sessionId && onOpenSession && (
          <ChatActionButton
            icon={ExternalLinkIcon}
            className="agent-request-open"
            label={tr("agents.answerInSession")}
            onClick={() => onOpenSession(run.sessionId!)}
          />
        )}
      </div>
      <p className="agent-request-question">{request.title}</p>
      {run.sessionId && onOpenSession && (
        <div className="agent-request-actions">
          <Button size="sm" variant="primary" onClick={() => onOpenSession(run.sessionId!)}>{tr("agents.answerInSession")}</Button>
        </div>
      )}
    </GlassDock>
  );
}

/** The run's permission requests: the card every chat shows, under a line with
 *  what only the agent's page knows. That line and its way into the session stay
 *  when the session's events cannot be read here. */
function PermissionRequests({ host, task, run, requests, onOpenSession }: {
  host?: WebPackageHost;
  task: ScheduleTaskDto;
  run: ScheduleRunDto;
  requests: readonly WaitingRequest[];
  onOpenSession?: (sessionId: string) => void;
}) {
  const now = useNow(true);
  const requestIds = requests.map((request) => request.requestId);
  const model = useSessionModel(run.sessionId!);
  const open = requests.find((request) => model.permissions.find((known) => known.requestId === request.requestId)?.status !== "resolved");
  return (
    <div className="agent-permission" role="group" aria-label={tr("agents.requestPermission")}>
      {open && (
        <div className="agent-permission-wait">
          <span className="agent-request-when">{waitLine(task, open, now || Date.now())}</span>
          {onOpenSession && (
            <ChatActionButton
              icon={ExternalLinkIcon}
              className="agent-request-open"
              label={tr("agents.openSession")}
              onClick={() => onOpenSession(run.sessionId!)}
            />
          )}
        </div>
      )}
      {host && <host.ui.Slot slot="session.permission.requests" context={{ sessionId: run.sessionId, requestIds }} />}
    </div>
  );
}

export default function AgentCards({ host, agent, live, onReview, onOpenSession }: {
  host?: WebPackageHost;
  agent: ScheduleTaskDto;
  live: AgentLive;
  onReview: (action: "trust-current" | "run-once" | "reject") => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const blocked = live.phase === "review";
  const waiting = live.waiting;
  if (!blocked && waiting.length === 0) return null;
  return (
    <>
      {blocked && (
        <GlassDock className="agent-request" role="group" aria-label={tr("agents.reviewNeeded")}>
          <div className="agent-request-head">
            <span className="agent-request-icon" aria-hidden="true"><Icon icon={ShieldAlertIcon} size="sm" /></span>
            <span className="agent-request-title">{tr("agents.reviewNeeded")}</span>
          </div>
          <p className="agent-request-question">{tr("agents.reviewNote")}</p>
          <div className="agent-request-actions">
            <Button size="sm" variant="ghost" onClick={() => onReview("reject")}>{tr("agents.keepBlocked")}</Button>
            <Button size="sm" onClick={() => onReview("run-once")}>{tr("agents.runVersionOnce")}</Button>
            <Button size="sm" variant="primary" onClick={() => onReview("trust-current")}>{tr("agents.trustVersion")}</Button>
          </div>
        </GlassDock>
      )}
      {waiting.filter(({ request }) => request.kind === "question").map(({ run, request }) => (
        <QuestionCard
          key={request.requestId}
          task={agent}
          run={run}
          request={request}
          {...(onOpenSession ? { onOpenSession } : {})}
        />
      ))}
      {permissionRuns(waiting).map(({ run, requests }) => (
        <PermissionRequests
          key={run.runId}
          {...(host ? { host } : {})}
          task={agent}
          run={run}
          requests={requests}
          {...(onOpenSession ? { onOpenSession } : {})}
        />
      ))}
    </>
  );
}
