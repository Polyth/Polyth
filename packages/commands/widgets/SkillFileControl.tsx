// The skill an open file belongs to, in the editor's toolbar (slot
// `files.file.actions`): which projects have it, and a click to change that.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SkillFolderDto, SkillFolderProblem, SkillFolderRef } from "@polyth/contracts/capability-installations";
import type { FileActionsContext, WebPackageHost } from "@polyth/web-sdk";
import { confirmAlert } from "../../../apps/web/src/alerts.ts";
import Picker from "../../../apps/web/src/components/Picker.tsx";
import ProjectGlyph from "../../../apps/web/src/components/ProjectGlyph.tsx";
import { Button, Icon, LayersIcon } from "../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { useStore } from "../../../apps/web/src/store.ts";
import { SkillMark } from "./SkillParts.tsx";
import {
  EVERYWHERE,
  afterChange,
  changedPlace,
  hasOlderCopy,
  hasThisVersion,
  installs,
  listedProjects,
  mayBelongToSkill,
  takenPlace,
  toggled,
  worksIn,
  type SkillPlaces,
} from "./skillFileModel.ts";
import { onSkillsChanged, skillsApi } from "./skillsApi.ts";

type Host = Pick<WebPackageHost, "errors" | "navigation">;

/** The last answer for each file, so a tab that comes back shows it at once. */
const known = new Map<string, SkillFolderDto | null>();
const KNOWN_FILES = 100;

const problemText = (problem: SkillFolderProblem): string => ({
  remote: () => tr("settings.skills.file.remote"),
  "no-description": () => tr("settings.skills.file.noDescription"),
  "no-instructions": () => tr("settings.skills.file.noInstructions"),
  name: () => tr("settings.skills.file.noName"),
  "too-large": () => tr("settings.skills.detail.tooLargeBody"),
})[problem]();

function SkillOfFile({ host, projectId, sessionId, repositoryId, path, dirty, revision, save }: FileActionsContext & { host: Host }) {
  const file = useMemo<SkillFolderRef>(() => ({
    projectId,
    path,
    ...(sessionId ? { sessionId } : {}),
    ...(repositoryId ? { repositoryId } : {}),
  }), [projectId, path, sessionId, repositoryId]);
  const key = JSON.stringify(file);
  const [skill, setSkill] = useState<SkillFolderDto | null>(() => known.get(key) ?? null);
  // The order holds while the list is open: a row never moves under the pointer.
  const [order, setOrder] = useState<readonly string[]>([]);
  const projects = useStore((state) => state.projectRegistry.projects);
  const question = useRef(0);
  const changing = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const show = useCallback((next: SkillFolderDto | null) => {
    if (known.size >= KNOWN_FILES) known.clear();
    known.set(key, next);
    setSkill(next);
  }, [key]);
  const load = useCallback(async () => {
    const asked = ++question.current;
    const answer = await skillsApi.folder(file).catch(() => undefined);
    // A later question or a change still on its way knows better.
    if (answer && asked === question.current && !changing.current) show(answer.skill);
  }, [file, show]);

  useEffect(() => { void load(); }, [load, revision]);
  useEffect(() => onSkillsChanged(() => { void load(); }), [load]);
  useEffect(() => {
    const onFiles = (event: Event) => {
      const changed = (event as CustomEvent<{ projectId?: string; path?: string } | undefined>).detail;
      if (changed?.projectId && changed.projectId !== projectId) return;
      if (!changed?.path || mayBelongToSkill(changed.path)) void load();
    };
    window.addEventListener("polyth:files-changed", onFiles);
    return () => window.removeEventListener("polyth:files-changed", onFiles);
  }, [load, projectId]);

  if (!skill) return null;
  const works = worksIn(skill);
  const everywhere = works[0] === EVERYWHERE;
  const { access, problem } = skill;
  // Someone who may change nothing has nothing to read here either.
  if (!works.length && !access.project) return null;

  const change = async (from: SkillFolderDto, places: SkillPlaces) => {
    changing.current++;
    show(afterChange(from, places));
    const answer = queue.current.then(() => skillsApi.changeFolder({ ...file, ...places }));
    queue.current = answer.catch(() => undefined);
    try {
      const { skill: next } = await answer;
      if (--changing.current === 0) show(next);
    } catch (cause) {
      changing.current--;
      host.errors.show?.(cause instanceof Error ? cause.message : String(cause));
      await load();
    }
  };

  const placeOf = new Map(skill.projects.map((project) => [project.id, project]));
  // Polyth knows an installed copy by the name it was installed under.
  const installedAs = (placeOf.get(projectId)?.copy ?? skill.space)?.name ?? skill.name;
  const nameOf = (id: string): string =>
    id === EVERYWHERE ? tr("settings.skills.file.allProjects") : placeOf.get(id)?.name ?? "";
  /** Asks about everything a change would take away, then makes it. */
  const request = async (places: SkillPlaces) => {
    const installing = installs(places);
    let now = skill;
    if (installing && dirty) {
      // What gets installed is the file: edits go into it first, and the
      // questions below are about what it says then.
      if (!await save()) return;
      now = (await skillsApi.folder(file).catch(() => undefined))?.skill ?? skill;
    }
    if (installing && now.problem) {
      show(now);
      host.errors.show?.(problemText(now.problem), undefined, { kind: "info" });
      return;
    }
    const taken = takenPlace(now, places);
    if (taken && !await confirmAlert(tr("settings.skills.file.replaceConfirm", { place: nameOf(taken), name: now.name }), {
      title: tr("settings.skills.detail.replaceTitle"),
      confirmLabel: tr("settings.skills.detail.replaceAction"),
    })) return;
    const lost = changedPlace(now, places);
    if (lost && !await confirmAlert(tr("settings.skills.file.loseChanges", { place: nameOf(lost) }), places.refresh
      ? { title: tr("settings.skills.detail.updateTitle"), confirmLabel: tr("settings.skills.library.update") }
      : installing
        ? { title: tr("settings.skills.detail.replaceTitle"), confirmLabel: tr("settings.skills.detail.replaceAction") }
        : { title: tr("settings.skillspage.removeSkillTitle"), confirmLabel: tr("settings.skillspage.remove") })) return;
    if (now.hiddenText && (places.refresh || (installing && !hasThisVersion(now)))
      && !await confirmAlert(tr("settings.skills.detail.hiddenBody"), {
        title: tr("settings.skills.detail.hiddenTitle"),
        confirmLabel: tr("settings.skills.detail.install"),
      })) return;
    await change(now, { ...places, ...(taken ? { replace: true } : {}) });
  };

  // Edits not saved yet may be what the file was missing.
  const locked = problem && !works.length && (problem === "remote" || !dirty)
    ? problemText(problem)
    : !access.project || (everywhere && !access.space) ? tr("settings.skills.file.adminOnly") : undefined;
  const detailOf = (id: string): string | undefined => {
    const copy = id === EVERYWHERE ? skill.space : placeOf.get(id)?.copy;
    if (copy?.state === "other") return tr("settings.skills.file.another");
    if (copy?.state === "outdated") return tr("settings.skills.file.older");
    if (copy?.edited) return tr("settings.skills.library.customized");
    if (id === EVERYWHERE) return tr("settings.skills.file.allDetail");
    const project = projects.find((candidate) => candidate.id === id);
    // Someone's own room inside a project carries that project's name.
    if (project?.parentProjectId) return tr("privateRoom.onlyMe");
    if (id === projectId) return tr("settings.skills.library.scopeProject");
    // Two projects of one name are told apart by their folders.
    return skill.projects.some((other) => other.id !== id && other.name === nameOf(id))
      ? project?.path.split(/[\\/]/).slice(-2).join("/")
      : undefined;
  };
  const group = works.length ? tr("settings.skills.reach.label") : tr("settings.skills.detail.installFor");
  const rows = [
    ...(access.space ? [EVERYWHERE] : []),
    ...order.filter((id) => placeOf.has(id)),
    ...[...placeOf.keys()].filter((id) => !order.includes(id)),
  ].map((id) => {
    const detail = detailOf(id);
    return { id, label: nameOf(id), group, ...(detail ? { detail } : {}) };
  });
  const standing = !works.length
    ? tr("settings.skills.file.install")
    : everywhere
      ? tr("settings.skills.file.inAll")
      : works.length > 1
        ? tr("settings.skills.file.inSeveral", { count: works.length })
        : works[0] === projectId ? tr("settings.skills.file.inThis") : nameOf(works[0]!);
  const short = Boolean(locked) || rows.length <= 8;

  return (
    <>
      {hasOlderCopy(skill) && (
        <Button size="sm" title={tr("settings.skills.file.updateHint")} onClick={() => void request({ refresh: true })}>
          {tr("settings.skills.library.update")}
        </Button>
      )}
      <Picker
        className="context-selector skill-file"
        popoverClassName={`context-picker-pop${short ? " context-picker-note" : ""}`}
        label={skill.title}
        ariaLabel={`${skill.title}: ${standing}`}
        triggerIcon={<SkillMark />}
        displayValue={standing}
        align="end"
        items={locked ? [] : rows}
        values={works}
        searchable={!short}
        searchPlaceholder={tr("settings.skills.file.search")}
        itemIcon={(item) => item.id === EVERYWHERE
          ? <span className="project-glyph"><Icon icon={LayersIcon} size="sm" /></span>
          : <ProjectGlyph project={projects.find((project) => project.id === item.id) ?? {}} />}
        onOpen={() => { setOrder(listedProjects(skill, projectId)); void load(); }}
        onPick={(id) => void request(toggled(skill, id))}
        {...(locked ? { emptyMessage: locked } : {})}
        {...(everywhere || works.includes(projectId) ? {
          footerAction: {
            label: tr("settings.skills.file.settings"),
            run: () => host.navigation.openSettingsPage("skills", { itemId: "skills.catalog", input: installedAs }),
          },
        } : {})}
      />
    </>
  );
}

export function renderSkillOfFile(host: Host, context: FileActionsContext) {
  if (!mayBelongToSkill(context.path)) return null;
  const { projectId, sessionId, repositoryId, path } = context;
  return <SkillOfFile key={JSON.stringify([projectId, sessionId, repositoryId, path])} host={host} {...context} />;
}
