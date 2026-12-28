// A skill among a project's own files. The editor asks which skill an open file
// belongs to and where Polyth has a copy of it; installing takes a copy and leaves
// the folder alone, so the project stays the skill's source.
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { Project, ProjectService, SessionService, SpaceContext } from "@polyth/contracts";
import type {
  SkillFolderChangeInput,
  SkillFolderCopyDto,
  SkillFolderDto,
  SkillFolderProblem,
  SkillFolderRef,
  SkillInstallationDto,
} from "@polyth/contracts/capability-installations";
import {
  PROJECT_ROOT_FOLDER_ID,
  resolveWorkspaceContext,
  workspaceExecutionPath,
  workspaceRepository,
} from "@polyth/contracts/workspace";
import { parseSkillFile, skillListField, skillTextField } from "@polyth/harness-runtime/native-skills";
import { BUNDLE_LIMITS, bundleContentHash, hasHiddenText, readFolderBundle, type SkillBundleFile } from "./skillBundles.ts";
import { clampDescription, humanizeSkillName, skillNameOf } from "./skillCatalog.ts";
import { sameReach, skillReach } from "./skillReach.ts";
import { sameOrigin, type SkillCopyInput, type SkillPlace, type SkillService, type StoredSkill } from "./skills.ts";

const MAIN = "SKILL.md";
const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

interface SkillFoldersDeps {
  skills: SkillService;
  workspace(space: SpaceContext): { projects: ProjectService; sessions: SessionService };
  /** Folders of the server's own, which a project may contain but never shows. */
  sealed?(): readonly string[];
  now?(): number;
}

export interface SkillFolders {
  /** The skill this file belongs to, or null for a file of no skill. */
  read(space: SpaceContext, ref: SkillFolderRef): Promise<SkillFolderDto | null>;
  /** Changes where that skill works. */
  change(space: SpaceContext, input: SkillFolderChangeInput): Promise<SkillFolderDto>;
  /** Whether the folder a copy was taken from has changed since. */
  changed(space: SpaceContext, copy: StoredSkill): Promise<boolean>;
  /** Takes the folder's current files into one copy, which keeps its name. */
  update(space: SpaceContext, copy: StoredSkill): Promise<SkillInstallationDto>;
}

interface FolderSkill {
  project: Project;
  folder: string;
  title: string;
  /** What a copy of it is made of. The name is empty when it has none to go by. */
  copy: SkillCopyInput;
  problem?: SkillFolderProblem;
  hiddenText?: true;
}

const within = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};
const isRegularFile = async (path: string): Promise<boolean> =>
  (await lstat(path).catch(() => undefined))?.isFile() === true;

/** A stored copy stands for this folder when it was taken from it, or holds
 * exactly its files whatever source they came from. */
const standsFor = ({ copy }: FolderSkill, stored: StoredSkill): boolean =>
  sameOrigin(stored.origin, copy.origin)
  || (!stored.modified && copy.origin.contentHash !== "" && stored.origin?.contentHash === copy.origin.contentHash);
const isCurrent = ({ copy }: FolderSkill, stored: StoredSkill): boolean =>
  stored.name === copy.name && stored.origin?.contentHash === copy.origin.contentHash;

export function createSkillFolders(deps: SkillFoldersDeps): SkillFolders {
  const now = deps.now ?? Date.now;

  /** The checkout the editor shows, by the rule the file routes follow. A chat is
   * named only when the checkout is its own rather than the project's. */
  const checkoutOf = async (space: SpaceContext, ref: Omit<SkillFolderRef, "path">) => {
    const { projects, sessions } = deps.workspace(space);
    const project = await projects.get(ref.projectId);
    // Foreign and unknown IDs are intentionally indistinguishable.
    if (!project) throw fail("not-found", "project not found");
    const session = ref.sessionId ? await sessions.snapshot(ref.sessionId) : null;
    const shown = resolveWorkspaceContext(project, session);
    const chosen = ref.repositoryId === undefined || ref.repositoryId === PROJECT_ROOT_FOLDER_ID
      ? undefined
      : workspaceRepository(shown, ref.repositoryId);
    if (chosen?.state === "missing") throw fail("not-found", "repository checkout is missing");
    const root = chosen?.path
      ?? (session && ref.repositoryId === undefined ? workspaceExecutionPath(project, session) : project.path);
    const own = resolveWorkspaceContext(project).repositories;
    const repository = [...shown.repositories, ...own].find((row) => row.path === root);
    const isOwn = root === project.path || own.some((row) => row.path === root);
    return {
      project,
      root,
      repositoryId: repository?.repositoryId ?? PROJECT_ROOT_FOLDER_ID,
      ...(session && !isOwn ? { sessionId: session.id } : {}),
    };
  };

  /** The nearest folder above a file that is a skill, inside the checkout and
   * outside the server's own folders. Links count as where they lead. */
  const locate = async (checkout: string, path: string): Promise<{ dir: string; folder: string; leaveOut: string[] } | undefined> => {
    if (!path || isAbsolute(path) || path.includes("\0")) return undefined;
    const root = await realpath(checkout).catch(() => undefined);
    const file = root && await realpath(resolve(root, path)).catch(() => undefined);
    if (!file || !within(root, file)) return undefined;
    const sealed = await Promise.all((deps.sealed?.() ?? []).map((folder) => realpath(folder).catch(() => resolve(folder))));
    const leaveOut = sealed.filter((folder) => folder === root || !within(folder, root));
    if (leaveOut.some((folder) => within(folder, file))) return undefined;
    for (let dir = dirname(file); within(root, dir); dir = dirname(dir)) {
      if (await isRegularFile(join(dir, MAIN))) return { dir, folder: relative(root, dir).split(sep).join("/"), leaveOut };
      if (dir === root) break;
    }
    return undefined;
  };

  const open = async (space: SpaceContext, ref: SkillFolderRef): Promise<FolderSkill | undefined> => {
    const { project, root, repositoryId, sessionId } = await checkoutOf(space, ref);
    const skillAt = (folder: string, files: readonly SkillBundleFile[], problem?: SkillFolderProblem): FolderSkill => {
      const text = files.find((file) => file.path === MAIN)?.bytes.toString("utf8") ?? "";
      const parsed = parseSkillFile(text);
      const folderName = folder ? posix.basename(folder) : project.name;
      const name = skillNameOf(skillTextField(parsed, "name"), folderName);
      const description = skillTextField(parsed, "description");
      const found = problem
        ?? (!name ? "name" as const
          : !description ? "no-description" as const
          : !parsed.body ? "no-instructions" as const
          : Buffer.byteLength(parsed.body) > BUNDLE_LIMITS.instructionBytes ? "too-large" as const
          : undefined);
      return {
        project,
        folder,
        title: humanizeSkillName(name ?? folderName),
        copy: {
          name: name ?? "",
          description: clampDescription(description ?? ""),
          instructions: parsed.body,
          disallowedTools: skillListField(parsed, "disallowed-tools"),
          origin: {
            kind: "project",
            projectId: project.id,
            projectName: project.name,
            repositoryId,
            path: folder,
            contentHash: files.length ? bundleContentHash(files) : "",
            installedAt: now(),
          },
          ...(sessionId ? { sourceSessionId: sessionId } : {}),
          files,
        },
        ...(found ? { problem: found } : {}),
        ...(hasHiddenText(text) ? { hiddenText: true as const } : {}),
      };
    };

    // Those files are on another computer. The page says so for the skill's main
    // file; which skill any other file belongs to cannot be told from here.
    if (project.remote) {
      const folder = posix.dirname(ref.path);
      return posix.basename(ref.path) === MAIN && !isAbsolute(ref.path)
        ? skillAt(folder === "." ? "" : folder, [], "remote")
        : undefined;
    }
    const place = await locate(root, ref.path);
    if (!place) return undefined;
    try {
      return skillAt(place.folder, await readFolderBundle(place.dir, { leaveOut: place.leaveOut }));
    } catch (cause) {
      if ((cause as { reason?: string }).reason === "too-large") return skillAt(place.folder, [], "too-large");
      throw cause;
    }
  };

  /** The places a skill can be put, the file's own project first. */
  const projectsFor = async (space: SpaceContext, skill: FolderSkill): Promise<Project[]> => {
    const others = (await deps.workspace(space).projects.list()).filter((project) => project.id !== skill.project.id);
    return [skill.project, ...others].filter((project) => !project.people);
  };

  const describe = async (space: SpaceContext, skill: FolderSkill): Promise<SkillFolderDto> => {
    const stored = deps.skills.listCopies(space);
    const copyIn = (projectId?: string): SkillFolderCopyDto | undefined => {
      const here = stored.filter((copy) => copy.projectId === projectId);
      const own = here.find((copy) => standsFor(skill, copy));
      const copy = own ?? here.find((item) => item.name === skill.copy.name);
      return copy && {
        state: !own ? "other" : isCurrent(skill, own) ? "current" : "outdated",
        ...(copy.name !== skill.copy.name ? { name: copy.name } : {}),
        ...(copy.modified ? { edited: true } : {}),
        ...(sameReach(skillReach(copy), { default: "all" }) ? {} : { tuned: true }),
      };
    };
    const everywhere = copyIn();
    return {
      folder: skill.folder,
      name: skill.copy.name,
      title: skill.title,
      ...(skill.problem ? { problem: skill.problem } : {}),
      ...(skill.hiddenText ? { hiddenText: true } : {}),
      ...(everywhere ? { space: everywhere } : {}),
      projects: (await projectsFor(space, skill)).map(({ id, name }) => {
        const copy = copyIn(id);
        return { id, name, ...(copy ? { copy } : {}) };
      }),
      access: deps.skills.access(space),
    };
  };

  const installable = (skill: FolderSkill): SkillCopyInput => {
    if (skill.problem) {
      throw Object.assign(fail("invalid-input", `this skill cannot be installed: ${skill.problem}`), { reason: skill.problem });
    }
    return skill.copy;
  };

  /** The folder a copy came from: in its chat's own checkout while that is there,
   * then in the project's. */
  const sourceOf = async (space: SpaceContext, { origin, sourceSessionId }: StoredSkill): Promise<FolderSkill | undefined> => {
    if (origin?.kind !== "project") return undefined;
    const { projectId, repositoryId, path } = origin;
    const ref = { projectId, repositoryId, path: posix.join(path, MAIN) };
    const inChat = sourceSessionId ? await open(space, { ...ref, sessionId: sourceSessionId }).catch(() => undefined) : undefined;
    return inChat ?? await open(space, ref).catch(() => undefined);
  };

  return {
    async read(space, ref) {
      const skill = await open(space, ref);
      return skill ? describe(space, skill) : null;
    },

    async change(space, input) {
      const skill = await open(space, input);
      if (!skill) throw fail("not-found", "this file does not belong to a skill");
      const projects = await projectsFor(space, skill);
      for (const id of [...input.add ?? [], ...input.remove ?? []]) {
        if (!projects.some((project) => project.id === id)) throw fail("not-found", "project not found");
      }
      const stored = deps.skills.listCopies(space);
      const access = deps.skills.access(space);
      const put: SkillPlace[] = [];
      const drop: Array<SkillPlace & { name: string }> = [];
      const settle = (place: SkillPlace, wanted: boolean | undefined): void => {
        const projectId = place.scope === "project" ? place.projectId : undefined;
        const own = stored.filter((copy) => copy.projectId === projectId && standsFor(skill, copy));
        const current = own.some((copy) => isCurrent(skill, copy));
        const refreshed = wanted === undefined && input.refresh === true && own.length > 0 && access[place.scope];
        const takes = !current && (wanted === true || refreshed);
        if (takes) put.push(place);
        for (const copy of own) {
          // The skill was renamed: the new copy takes the old one's place.
          if (wanted === false || (takes && copy.name !== skill.copy.name)) drop.push({ ...place, name: copy.name });
        }
      };
      settle({ scope: "space" }, input.space);
      for (const { id } of projects) {
        const wanted = input.add?.includes(id) ? true : input.remove?.includes(id) || input.space ? false : undefined;
        settle({ scope: "project", projectId: id }, wanted);
      }
      await deps.skills.place(space, {
        ...(put.length ? { copy: { ...installable(skill), ...(input.replace ? { replace: true } : {}) } } : {}),
        put,
        drop,
      });
      return describe(space, skill);
    },

    async changed(space, copy) {
      const skill = await sourceOf(space, copy);
      return skill !== undefined && !skill.problem && skill.copy.origin.contentHash !== copy.origin!.contentHash;
    },

    async update(space, copy) {
      const skill = await sourceOf(space, copy);
      if (!skill) throw fail("not-found", "this skill's folder is no longer there");
      return deps.skills.installCopy(space, copy.scope, { ...installable(skill), name: copy.name }, copy.projectId);
    },
  };
}
