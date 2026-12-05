// Start an agent session from selected person messages. The participant list
// is a one-time copy of the conversation's current grants: remove people or
// change their access here without changing the conversation itself.
import { useEffect, useMemo, useState } from "react";
import { rootProjects, SESSION_ACCESS_LEVELS, type HarnessSelection, type ModelRef, type SessionAccessLevel } from "@polyth/contracts";
import ModelPicker from "@polyth/models/model-picker";
import { useHarnessColors, useHarnessName, useOtherHarnessModels, useRuntimeCatalog } from "@polyth/models/runtime-catalog";
import { useStore } from "../store.ts";
import { useSpaces } from "../spaces.ts";
import { loadSessionSharing, accessLabel } from "../sessionSharing.ts";
import {
  conversationOperationId,
  forgetConversationOperation,
  startSessionFromConversation,
} from "../conversations.ts";
import {
  conversationOperationKey,
  participantsFromGrants,
  startRoutePayload,
  startSessionPayload,
  type ConversationParticipantDraft,
} from "../conversationModel.ts";
import { activeBrowserAccountId } from "../accountStorage.ts";
import { openSession } from "../init.ts";
import { friendlyError } from "../settings.ts";
import { tr } from "../i18n/index.ts";
import { Button, IconButton, Notice, ResponsiveOverlay, Select, TextInput, Textarea } from "./ui/index.ts";
import { CloseIcon } from "./ui/icons.ts";
import { personInitials } from "../sessionPeople.ts";
import { homeProjectFor } from "../team.ts";
import SlotHost from "./slots/SlotHost.ts";
import "./ConversationPeople.css";

export default function ConversationStartDialog({
  open,
  sessionId,
  sourceSeqs,
  defaultTitle,
  defaultPrompt = "",
  defaultProjectId,
  startingParticipants = "conversation",
  clientOperationId,
  sources = [],
  onClose,
  onStarted,
}: {
  open: boolean;
  sessionId: string;
  sourceSeqs: readonly number[];
  defaultTitle: string;
  defaultPrompt?: string;
  /** Preselected where the conversation belongs to no project. */
  defaultProjectId?: string;
  /** "none" starts with an empty people list: a private chat. */
  startingParticipants?: "conversation" | "none";
  /** A caller's own idempotency key for this start. */
  clientOperationId?: string;
  /** The chosen messages, in order, so the person sees what the agent gets. */
  sources?: ReadonlyArray<{ seq: number; author: string; text: string }>;
  onClose: () => void;
  /** The session exists; the caller leaves its selection mode. */
  onStarted?: (sessionId: string) => void;
}) {
  const ownProjectId = useStore((state) => state.sessions.find((row) => row.id === sessionId)?.projectId ?? undefined);
  // A conversation that belongs to no project lives in the people room, where
  // an agent has nothing to work on: the person says which project it is for.
  const registryProjects = useStore((state) => state.projectRegistry.projects);
  const projectless = registryProjects.find((project) => project.id === ownProjectId)?.people === true;
  const targets = useMemo(() => rootProjects(registryProjects), [registryProjects]);
  const [chosenProjectId, setChosenProjectId] = useState<string | undefined>(undefined);
  const targetProjectId = projectless
    ? chosenProjectId
      ?? targets.find((project) => project.id === defaultProjectId)?.id
      ?? homeProjectFor(registryProjects, ownProjectId ?? null) ?? targets[0]?.id
    : undefined;
  const projectId = projectless ? targetProjectId : ownProjectId;
  const storeModels = useStore((state) => state.models);
  const storeAgents = useStore((state) => state.agents);
  const spaceId = useSpaces().activeSpaceId ?? undefined;
  // The new chat runs on the project's route unless the person picks a model
  // or another agent. The picker offers what the composer's does: the routed
  // agent's models, the agent tabs in its header and, while searching, the
  // models of every other agent that can run here.
  const [harness, setHarness] = useState<HarnessSelection>({ mode: "auto" });
  const [model, setModel] = useState<(ModelRef & { harnessId?: string }) | undefined>(undefined);
  const pinnedHarnessId = harness.mode === "pinned" ? harness.harnessId : undefined;
  const cwd = registryProjects.find((project) => project.id === projectId)?.path;
  const catalog = useRuntimeCatalog(null, storeModels, storeAgents, {
    ...(projectId ? { projectId } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(pinnedHarnessId ? { harnessId: pinnedHarnessId } : {}),
  });
  const catalogHarnessId = pinnedHarnessId ?? catalog.harnessId;
  const models = useMemo(
    () => catalogHarnessId
      ? catalog.models.filter((candidate) => !candidate.harnessId || candidate.harnessId === catalogHarnessId)
      : catalog.models,
    [catalog.models, catalogHarnessId],
  );
  const otherHarnesses = useOtherHarnessModels({
    ...(projectId ? { projectId } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(catalogHarnessId ? { excludeHarnessId: catalogHarnessId } : {}),
    enabled: open,
  });
  // The field says where the chat will run when no model is picked: the
  // project's route, or the default of the agent the person switched to,
  // under the name its tab shows.
  const rosterName = useHarnessName(projectId, spaceId, pinnedHarnessId);
  const pinnedAgentName = pinnedHarnessId ? rosterName ?? pinnedHarnessId : undefined;
  const defaultLabel = pinnedAgentName
    ? tr("conversation.startModelAgentDefault", { agent: pinnedAgentName })
    : tr("conversation.startModelDefault");
  const harnessColors = useHarnessColors(projectId, spaceId);
  const [participants, setParticipants] = useState<ConversationParticipantDraft[]>([]);
  const [title, setTitle] = useState(defaultTitle);
  const [prompt, setPrompt] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(defaultTitle);
    setPrompt(defaultPrompt);
    setModel(undefined);
    setHarness({ mode: "auto" });
    setChosenProjectId(undefined);
    setError(null);
    setLoadError(null);
    setParticipants([]);
    const copy = startingParticipants === "conversation";
    setLoading(copy);
    if (!copy) return;
    let live = true;
    const selfId = activeBrowserAccountId() ?? "";
    void loadSessionSharing(sessionId).then((sharing) => {
      if (live) setParticipants(participantsFromGrants(sharing.grants, selfId));
    }).catch((cause) => {
      if (live) setLoadError(cause);
    }).finally(() => {
      if (live) setLoading(false);
    });
    return () => { live = false; };
  }, [open, sessionId, defaultTitle, defaultPrompt, startingParticipants]);

  const accessOptions = useMemo(
    () => SESSION_ACCESS_LEVELS.map((level) => ({ value: level, label: accessLabel(level) })),
    [],
  );
  // Nobody left to share with simply keeps the new chat private.
  const canSubmit = !busy && !loading && (!projectless || targetProjectId !== undefined);

  if (!open) return null;

  const submit = () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const operationKey = conversationOperationKey({
      kind: "start",
      sessionId,
      participants,
      title,
      text: prompt,
      sourceSeqs,
    });
    const operationId = clientOperationId ?? conversationOperationId(operationKey);
    void startSessionFromConversation(sessionId, {
      ...startSessionPayload({ sourceSeqs, title, prompt, participants, operationId }),
      ...(projectless && targetProjectId ? { projectId: targetProjectId } : {}),
      ...startRoutePayload({
        ...(model ? { model } : {}),
        ...(pinnedHarnessId ? { pinnedHarnessId } : {}),
        ...(catalogHarnessId ? { shownHarnessId: catalogHarnessId } : {}),
      }),
    }).then((result) => {
      forgetConversationOperation(operationKey);
      onStarted?.(result.sessionId);
      onClose();
      void openSession(result.sessionId);
    }).catch((cause) => {
      setError(cause);
      setBusy(false);
    });
  };

  const body = (
    <div className="conversation-create">
      {loading && <p className="conversation-create-status ui-meta">{tr("common.loading")}</p>}
      {!loading && loadError !== null && (
        <Notice tone="error" role="alert">{friendlyError(tr("conversation.peopleFailed"), loadError)}</Notice>
      )}
      {sources.length > 0 && (
        <section className="conversation-start-sources" aria-label={tr("conversation.startSources")}>
          {sources.map((source) => (
            <blockquote className="conversation-start-source" key={source.seq}>
              <span className="conversation-start-source-author" dir="auto">{source.author}</span>
              <span className="conversation-start-source-text" dir="auto">{source.text}</span>
            </blockquote>
          ))}
        </section>
      )}
      <label className="conversation-field">
        <span className="conversation-field-label ui-meta">{tr("conversation.startInstruction")}</span>
        <Textarea
          value={prompt}
          rows={3}
          placeholder={tr("conversation.startInstructionPlaceholder")}
          onChange={(event) => setPrompt(event.target.value)}
        />
      </label>
      <label className="conversation-field">
        <span className="conversation-field-label ui-meta">{tr("conversation.titleLabel")}</span>
        <TextInput value={title} onChange={(event) => setTitle(event.target.value)} />
      </label>
      {projectless && (
        <div className="conversation-field">
          <span className="conversation-field-label ui-meta">{tr("conversation.startProject")}</span>
          <Select
            label={tr("conversation.startProject")}
            value={targetProjectId ?? ""}
            options={targets.map((project) => ({ value: project.id, label: project.name || project.path }))}
            onChange={(value) => { setChosenProjectId(value); setModel(undefined); setHarness({ mode: "auto" }); }}
          />
        </div>
      )}
      <div className="conversation-field">
        <span className="conversation-field-label ui-meta">{tr("conversation.startModel")}</span>
        <ModelPicker
          className="conversation-start-model"
          models={models}
          {...(catalogHarnessId ? { harnessId: catalogHarnessId } : {})}
          {...(model ? { value: model } : {})}
          catalogLoading={!catalog.ready}
          emptyLabel={defaultLabel}
          otherHarnesses={otherHarnesses}
          harnessColors={harnessColors}
          header={<SlotHost
            slot="modelPicker.header"
            context={{
              ...(spaceId ? { spaceId } : {}),
              ...(projectId ? { projectId } : {}),
              harnessSelection: harness,
              ...(catalogHarnessId ? { resolvedHarnessId: catalogHarnessId } : {}),
              pendingHarnessSelection: harness,
              onSelectHarness: (next: HarnessSelection) => {
                // A model belongs to its agent; a different agent starts on its default.
                if (!(next.mode === "pinned" && next.harnessId === pinnedHarnessId)) setModel(undefined);
                setHarness(next);
              },
            }}
          />}
          onPick={(picked) => {
            setModel(picked);
            // A model found under another agent brings that agent with it.
            if (picked?.harnessId && picked.harnessId !== catalogHarnessId) {
              setHarness({ mode: "pinned", harnessId: picked.harnessId });
            }
          }}
        />
      </div>
      <div className="conversation-field">
        <span className="conversation-field-label ui-meta">{tr("conversation.startPeople")}</span>
        {!loading && participants.length === 0 && (
          <p className="conversation-start-empty ui-meta">{tr("conversation.noParticipants")}</p>
        )}
        <ul className="conversation-start-people">
          {participants.map((participant) => (
            <li className="conversation-start-person" key={participant.userId}>
              <span className="person-mark" aria-hidden="true">{personInitials(participant.name || participant.userId)}</span>
              <span className="conversation-start-person-name ui-ellipsis" dir="auto">
                {participant.name || participant.userId}
              </span>
              <Select
                className="conversation-start-person-access"
                label={tr("conversation.accessFor", { name: participant.name || participant.userId })}
                value={participant.access}
                options={accessOptions}
                searchable={false}
                onChange={(access) => {
                  setParticipants((current) => current.map((row) =>
                    row.userId === participant.userId ? { ...row, access: access as SessionAccessLevel } : row));
                }}
              />
              <IconButton
                className="conversation-start-remove"
                size="sm"
                variant="quiet"
                icon={CloseIcon}
                label={tr("conversation.removePerson", { name: participant.name || participant.userId })}
                onClick={() => setParticipants((current) =>
                  current.filter((row) => row.userId !== participant.userId))}
              />
            </li>
          ))}
        </ul>
      </div>
      {error !== null && <Notice tone="error" role="alert">{friendlyError(tr("conversation.startFailed"), error)}</Notice>}
    </div>
  );

  const footer = (
    <>
      <Button onClick={onClose} disabled={busy}>{tr("common.cancel")}</Button>
      <Button variant="primary" onClick={submit} disabled={!canSubmit} busy={busy}>
        {busy ? tr("conversation.starting") : tr("conversation.start")}
      </Button>
    </>
  );

  return (
    <ResponsiveOverlay
      open
      title={tr("conversation.startTitle")}
      onClose={onClose}
      desktop="dialog"
      phone="sheet"
      dialogSize="md"
      dialogFooter={<div className="conversation-start-dialog-foot">{footer}</div>}
      sheetFooter={<div className="conversation-start-dialog-foot">{footer}</div>}
      className="conversation-start-dialog"
    >
      {body}
    </ResponsiveOverlay>
  );
}
