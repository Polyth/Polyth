// "New task": what to build, who builds it and who reviews it, prefilled from
// the chosen messages.
import "./styles.css";
import { useEffect, useRef, useState } from "react";
import { rootProjects } from "@polyth/contracts";
import type { WebPackageHost } from "@polyth/web-sdk";
import { Button, Notice, ResponsiveOverlay, Select, TextInput, Textarea } from "../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { getState, useStore, workspaceProjectId } from "../../../apps/web/src/store.ts";
import { TEAM_TASK_BRIEF_MAX, TEAM_TASK_TITLE_MAX } from "../src/model.ts";
import { createTask, loadPeople, refreshConversationTasks, teamTasksState } from "./client.ts";
import { closeNewTask, useNewTaskRequest, type NewTaskRequest } from "./dialogStore.ts";
import { personLabel } from "./labels.ts";
import {
  defaultProjectId,
  draftDefaults,
  sourceMessages,
  withBuilder,
  type TaskDraft,
  type TaskPersonChoice,
} from "./logic.ts";

const NOBODY = "";

function NewTaskForm({ host, request }: { host: WebPackageHost; request: NewTaskRequest }) {
  const { conversationId, seqs } = request;
  const projects = useStore((state) => state.projectRegistry.projects);
  const ownProjectId = useStore((state) => state.sessions.find((row) => row.id === conversationId)?.projectId);
  // A conversation of no project lives in the people room: the task says where
  // it is built.
  const projectless = projects.find((project) => project.id === ownProjectId)?.people === true;
  const targets = rootProjects(projects);
  const [chosenProject, setChosenProject] = useState<string | undefined>(undefined);
  const projectId = projectless
    ? chosenProject ?? defaultProjectId(targets, workspaceProjectId(getState()))
    : undefined;
  const [me, setMe] = useState<string | undefined>(undefined);
  const [people, setPeople] = useState<TaskPersonChoice[]>([]);
  const [draft, setDraft] = useState<TaskDraft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One id for this form: a retry after a lost answer makes no second task.
  const operationId = useRef(globalThis.crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);

  useEffect(() => {
    let live = true;
    void Promise.all([loadPeople(conversationId), refreshConversationTasks(conversationId)]).then(([items]) => {
      const self = teamTasksState().me;
      if (!live) return;
      if (!self) {
        setLoadError(tr("teamtasks.peopleFailed"));
        return;
      }
      setMe(self);
      setPeople(items);
      setDraft(draftDefaults(sourceMessages(host.sessions.events(conversationId), seqs), self, items));
    }).catch((cause: unknown) => {
      if (live) setLoadError(host.errors.friendly(tr("teamtasks.peopleFailed"), cause));
    });
    return () => { live = false; };
  }, [host, conversationId, seqs]);

  const choices = me ? [{ userId: me }, ...people.filter((person) => person.userId !== me)] : [];
  const options = choices.map((person) => ({ value: person.userId, label: personLabel(person.userId, me, people) }));
  const title = draft?.title.trim() ?? "";
  const canSubmit = Boolean(draft && title && !busy);

  const submit = () => {
    if (!draft || !canSubmit) return;
    setBusy(true);
    setError(null);
    void createTask({
      conversationId,
      sourceSeqs: [...seqs],
      title,
      brief: draft.brief,
      builder: draft.builder,
      ...(draft.reviewer ? { reviewer: draft.reviewer } : {}),
      ...(projectId ? { projectId } : {}),
      clientOperationId: operationId.current,
    }).then(() => {
      request.done?.();
      closeNewTask();
    }).catch((cause: unknown) => {
      setError(host.errors.friendly(tr("teamtasks.createFailed"), cause));
      setBusy(false);
    });
  };

  const footer = (
    <div className="team-task-form__foot">
      <Button onClick={closeNewTask} disabled={busy}>{tr("common.cancel")}</Button>
      <Button variant="primary" onClick={submit} disabled={!canSubmit} busy={busy}>
        {busy ? tr("teamtasks.creating") : tr("teamtasks.create")}
      </Button>
    </div>
  );

  return (
    <ResponsiveOverlay
      open
      title={tr("teamtasks.new.title")}
      onClose={closeNewTask}
      desktop="dialog"
      phone="sheet"
      dialogSize="md"
      dialogFooter={footer}
      sheetFooter={footer}
      className="team-task-dialog"
    >
      <div className="team-task-form">
        {loadError && <Notice tone="error" role="alert">{loadError}</Notice>}
        {!draft && !loadError && <p className="team-task-form__status ui-meta" role="status">{tr("common.loading")}</p>}
        {draft && (
          <>
            <label className="team-task-form__field">
              <span className="team-task-form__label ui-meta">{tr("teamtasks.field.title")}</span>
              <TextInput
                value={draft.title}
                maxLength={TEAM_TASK_TITLE_MAX}
                dir="auto"
                onChange={(event) => setDraft({ ...draft, title: event.target.value })}
              />
            </label>
            <label className="team-task-form__field">
              <span className="team-task-form__label ui-meta">{tr("teamtasks.field.brief")}</span>
              <Textarea
                value={draft.brief}
                rows={5}
                maxLength={TEAM_TASK_BRIEF_MAX}
                dir="auto"
                onChange={(event) => setDraft({ ...draft, brief: event.target.value })}
              />
            </label>
            <div className="team-task-form__field">
              <span className="team-task-form__label ui-meta">{tr("teamtasks.field.builder")}</span>
              <Select
                label={tr("teamtasks.field.builder")}
                value={draft.builder}
                options={options}
                searchable={false}
                onChange={(builder) => setDraft(withBuilder(draft, builder))}
              />
            </div>
            <div className="team-task-form__field">
              <span className="team-task-form__label ui-meta">{tr("teamtasks.field.reviewer")}</span>
              <Select
                label={tr("teamtasks.field.reviewer")}
                value={draft.reviewer}
                options={[
                  { value: NOBODY, label: tr("teamtasks.nobody") },
                  ...options.filter((option) => option.value !== draft.builder),
                ]}
                searchable={false}
                onChange={(reviewer) => setDraft({ ...draft, reviewer })}
              />
            </div>
            {projectless && (
              <div className="team-task-form__field">
                <span className="team-task-form__label ui-meta">{tr("teamtasks.field.project")}</span>
                <Select
                  label={tr("teamtasks.field.project")}
                  value={projectId ?? ""}
                  options={targets.map((project) => ({ value: project.id, label: project.name || project.path }))}
                  onChange={setChosenProject}
                />
              </div>
            )}
          </>
        )}
        {error && <Notice tone="error" role="alert">{error}</Notice>}
      </div>
    </ResponsiveOverlay>
  );
}

export default function NewTaskLayer({ host }: { host: WebPackageHost }) {
  const request = useNewTaskRequest();
  return request
    ? <NewTaskForm key={`${request.conversationId}:${request.seqs.join(",")}`} host={host} request={request} />
    : null;
}
