import { useEffect, useState, type CSSProperties } from "react";
import type { Project, ProjectPatch } from "@polyth/contracts";
import { saveProjectAppearanceOptimistic } from "../init.ts";
import { tr } from "../i18n/index.ts";
import { friendlyError } from "../settings.ts";
import { getState, setUiError } from "../store.ts";
import type { SettingsDocumentSpec, SettingsRevision } from "../settings/autosave.ts";
import { persistProjectIcon, storedProjectIconSelection } from "../projectIconPicker.ts";
import { loadProjectIconSvg } from "../projectIconLoader.ts";
import { DEFAULT_PROJECT_COLOR } from "../projectIdentity.ts";
import ProjectColorPresets from "./ProjectColorPresets.tsx";
import ProjectIconPickerField, { IconArt } from "./ProjectIconPickerField.tsx";
import { SettingsConflictNote, useSettingsDocument } from "./settings/autosaveUi.tsx";
import {
  BackIcon,
  Button,
  CloseIcon,
  Dialog,
  Switch,
  IconButton,
  TextInput,
} from "./ui/index.ts";
import "./ProjectAppearanceDialog.css";

// "" hides the hero greeting, null restores the built-in line.
const greetingPatch = (shown: boolean, text: string): string | null => shown ? (text.trim() || null) : "";

interface Appearance {
  name: string;
  icon: string;
  color: string;
  greetingShown: boolean;
  greeting: string;
}

type AppearanceText = "name" | "greeting";

const appearanceOf = (project: Project): Appearance => ({
  name: project.name,
  icon: storedProjectIconSelection(project.icon),
  color: project.color ?? DEFAULT_PROJECT_COLOR,
  greetingShown: project.greeting !== "",
  greeting: project.greeting ?? "",
});

const findProject = (id: string) => getState().projectRegistry.projects.find((project) => project.id === id);

/** Send the fields of `next` that differ from `before`, so a field changed on
 *  another device is never overwritten by this one. The colour is baked into
 *  an inlined icon, so the icon is prepared again whenever either moves. */
function sendAppearance(id: string, before: Appearance | undefined, next: Appearance): Promise<void> {
  const name = next.name.trim();
  const greeting = greetingPatch(next.greetingShown, next.greeting);
  const nameMoved = !before || name !== before.name.trim();
  const greetingMoved = !before || greeting !== greetingPatch(before.greetingShown, before.greeting);
  const artMoved = !before || next.icon !== before.icon || next.color !== before.color;
  if (!nameMoved && !greetingMoved && !artMoved) return Promise.resolve();
  return saveProjectAppearanceOptimistic(
    id,
    {
      ...(nameMoved ? { name } : {}),
      ...(artMoved ? { color: next.color } : {}),
      ...(greetingMoved ? { greeting: greeting ?? undefined } : {}),
    },
    async (): Promise<ProjectPatch> => ({
      ...(nameMoved ? { name } : {}),
      ...(artMoved ? { icon: await persistProjectIcon(next.icon.trim(), next.color, loadProjectIconSvg), color: next.color } : {}),
      ...(greetingMoved ? { greeting } : {}),
    }),
  );
}

// A project has no stored revision, so the revision is the confirmed
// appearance itself: any change reads as newer, and a save (even one replayed
// from the outbox after a reload) knows exactly which fields it changes.
const revisionOf = (value: Appearance): string => JSON.stringify(value);
function appearanceFromRevision(revision: SettingsRevision): Appearance | undefined {
  if (typeof revision !== "string") return undefined;
  try { return JSON.parse(revision) as Appearance; } catch { return undefined; }
}
const snapshotOf = (value: Appearance) => ({ value, revision: revisionOf(value) });

function appearanceSpec(project: Project): SettingsDocumentSpec<Appearance> {
  const id = project.id;
  return {
    id: `projects.appearance.${id}`,
    load: async () => snapshotOf(appearanceOf(findProject(id) ?? project)),
    save: async (next, expectedRevision) => {
      await sendAppearance(id, appearanceFromRevision(expectedRevision), next);
      const stored = appearanceOf(findProject(id) ?? project);
      // A hidden greeting keeps its text on this device, so turning it back
      // on brings the line back.
      if (!stored.greetingShown && !next.greetingShown) stored.greeting = next.greeting;
      return snapshotOf(stored);
    },
    validate: (value) => value.name.trim() ? null : tr("projectappearancedialog.titleRequired"),
    // The name and greeting show across the shell: sent when the field is left.
    textCommit: "blur",
    labels: () => ({
      name: tr("projectappearancedialog.projectTitle"),
      icon: tr("projectappearancedialog.projectAppearance"),
      color: tr("projectappearancedialog.color"),
      greetingShown: tr("projectappearancedialog.showGreeting"),
      greeting: tr("projectappearancedialog.greeting"),
    }),
  };
}

function AppearanceEditor({ value, savedName, change, textEvents, nameError, onBack }: {
  value: Appearance;
  /** Shown in the preview while the title field is empty. */
  savedName: string;
  /** `typing`: free text, which Settings sends when the field is left. */
  change: (patch: Partial<Appearance>, typing?: boolean) => void;
  textEvents?: (key: AppearanceText) => { onFocus(): void; onBlur(): void };
  nameError?: string | undefined;
  onBack?: (() => void) | undefined;
}) {
  const previewName = value.name.trim() || savedName;
  const initial = Array.from(previewName)[0]?.toLocaleUpperCase() ?? "P";
  const style = { "--project-color": value.color } as CSSProperties;
  return (
    <div className="project-appearance-body" style={style}>
      {onBack && (
        <div className="project-appearance-navigation">
          <Button size="sm" variant="ghost" iconStart={BackIcon} onClick={onBack}>
            {tr("common.back")}
          </Button>
        </div>
      )}
      <div className="project-appearance-preview" aria-label={tr("projectappearancedialog.livePreview")}>
        <span className="project-glyph">
          <IconArt value={value.icon} initial={initial} variant="glyph" />
        </span>
        <span className="project-name">{previewName}</span>
      </div>

      <label className="project-appearance-field">
        <span>{tr("projectappearancedialog.projectTitle")}</span>
        <span className="project-title-input-wrap">
          <TextInput
            value={value.name}
            maxLength={120}
            invalid={!!nameError}
            aria-label={tr("projectappearancedialog.projectTitle")}
            {...textEvents?.("name")}
            onChange={(event) => change({ name: event.target.value }, true)}
          />
          {value.name && <IconButton icon={CloseIcon} label={tr("projectappearancedialog.clear")} size="sm" onClick={() => change({ name: "" }, true)} />}
        </span>
        {nameError && <small className="project-appearance-error" role="alert">{nameError}</small>}
      </label>

      <section className="project-appearance-field" aria-labelledby="project-greeting-label">
        <span className="project-greeting-heading">
          <span id="project-greeting-label">{tr("projectappearancedialog.greeting")}</span>
          <Switch checked={value.greetingShown} label={tr("projectappearancedialog.showGreeting")} onChange={(greetingShown) => change({ greetingShown })} />
        </span>
        {value.greetingShown && (
          <>
            <span className="project-title-input-wrap">
              <TextInput
                value={value.greeting}
                maxLength={160}
                placeholder={`${tr("workspace.builtinsurfaces.whatAreWeWorkingOnIn")} {project}.`}
                aria-labelledby="project-greeting-label"
                {...textEvents?.("greeting")}
                onChange={(event) => change({ greeting: event.target.value }, true)}
              />
              {value.greeting && <IconButton icon={CloseIcon} label={tr("projectappearancedialog.clear")} size="sm" onClick={() => change({ greeting: "" })} />}
            </span>
            <small className="project-greeting-hint">{tr("projectappearancedialog.greetingHint")}</small>
          </>
        )}
      </section>

      <section className="project-appearance-field" aria-labelledby="project-color-label">
        <span id="project-color-label">{tr("projectappearancedialog.color")}</span>
        <ProjectColorPresets value={value.color} onChange={(color) => change({ color })} />
      </section>

      <ProjectIconPickerField icon={value.icon} onChange={(icon) => change({ icon })} title={value.name} initial={initial} />
    </div>
  );
}

/** Settings → Projects: every change saves itself and the Settings window
 *  confirms it; there is no Save button. */
function InlineProjectAppearance({ project, onBack }: { project: Project; onBack?: (() => void) | undefined }) {
  const doc = useSettingsDocument(appearanceSpec(project));
  // A change made elsewhere (another device, the project menu) arrives through
  // the project registry. It is adopted once nothing here is unconfirmed: our
  // own optimistic preview passes through the registry too, and must not read
  // as somebody else's edit.
  const remote = appearanceOf(project);
  const remoteRevision = revisionOf(remote);
  useEffect(() => {
    if (doc.phase === "ready" && !doc.unsaved) doc.applyRemote({ value: remote, revision: remoteRevision });
  }, [remoteRevision, doc.phase, doc.unsaved]);
  const value = doc.value ?? remote;
  return (
    <div className="project-appearance-inline">
      <AppearanceEditor
        value={value}
        savedName={doc.saved?.name ?? project.name}
        change={(patch, typing) => doc.set(patch, typing ? { typing: true } : undefined)}
        textEvents={(key) => ({ onFocus: () => doc.hold(key), onBlur: () => doc.release(key) })}
        nameError={doc.invalid}
        onBack={onBack}
      />
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
    </div>
  );
}

/** The project menu's dialog: an explicit Save, which closes it at once while
 *  the change is sent in the background. */
function ProjectAppearanceDialogForm({ project, onBack, onClose }: {
  project: Project;
  onBack?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
}) {
  const [value, setValue] = useState(() => appearanceOf(project));
  const save = () => {
    if (!value.name.trim()) { setUiError(tr("projectappearancedialog.titleRequired")); return; }
    onClose?.();
    void sendAppearance(project.id, undefined, value)
      .catch((error: unknown) => setUiError(friendlyError(tr("common.error"), error)));
  };
  return (
    <Dialog
      title={tr("projectappearancedialog.projectAppearance")}
      onClose={() => onClose?.()}
      size="sm"
      className="project-appearance-dialog"
      initialFocus="input"
      footer={(
        <>
          <Button size="sm" onClick={() => onClose?.()}>{tr("common.cancel")}</Button>
          <Button size="sm" variant="primary" disabled={!value.name.trim()} onClick={save}>
            {tr("common.save")}
          </Button>
        </>
      )}
    >
      <AppearanceEditor value={value} savedName={project.name} change={(patch) => setValue((current) => ({ ...current, ...patch }))} onBack={onBack} />
    </Dialog>
  );
}

export default function ProjectAppearanceDialog({
  project,
  onBack,
  onClose,
  inline = false,
}: {
  project: Project;
  onBack?: () => void;
  onClose?: () => void;
  inline?: boolean;
}) {
  return inline
    ? <InlineProjectAppearance project={project} onBack={onBack} />
    : <ProjectAppearanceDialogForm project={project} onBack={onBack} onClose={onClose} />;
}
