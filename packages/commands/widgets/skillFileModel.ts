// Where the skill of an open file works, and what one click on a place changes.
import type {
  SkillFolderChangeInput,
  SkillFolderCopyDto,
  SkillFolderDto,
  SkillFolderProjectDto,
  SkillFolderRef,
} from "@polyth/contracts/capability-installations";

/** The row for every project at once. No project id looks like it. */
export const EVERYWHERE = "*";

export type SkillPlaces = Omit<SkillFolderChangeInput, keyof SkillFolderRef>;

/** Whether a path is worth asking the server about: a skill's main file, or any
 * file under a folder of skills. */
export const mayBelongToSkill = (path: string): boolean => /(?:^|\/)(?:SKILL\.md$|skills\/.)/.test(path);

const has = (copy: SkillFolderCopyDto | undefined): boolean => copy !== undefined && copy.state !== "other";
const projectOf = (skill: SkillFolderDto, id: string): SkillFolderProjectDto | undefined =>
  skill.projects.find((project) => project.id === id);
const copyIn = (skill: SkillFolderDto, id: string): SkillFolderCopyDto | undefined =>
  id === EVERYWHERE ? skill.space : projectOf(skill, id)?.copy;

/** The places that have the skill. A copy for every project stands for them all. */
export function worksIn(skill: SkillFolderDto): string[] {
  if (has(skill.space)) return [EVERYWHERE];
  return skill.projects.filter((project) => has(project.copy)).map((project) => project.id);
}

/** What a click on a place's row asks for. Naming one project while the skill is
 * in all of them keeps it in that one. */
export function toggled(skill: SkillFolderDto, id: string): SkillPlaces {
  const everywhere = has(skill.space);
  if (id === EVERYWHERE) return { space: !everywhere };
  if (everywhere) return { space: false, add: [id] };
  return has(copyIn(skill, id)) ? { remove: [id] } : { add: [id] };
}

export const installs = (places: SkillPlaces): boolean =>
  places.space === true || places.refresh === true || Boolean(places.add?.length);

/** A chosen place where a different skill holds the name and would be replaced. */
export function takenPlace(skill: SkillFolderDto, places: SkillPlaces): string | undefined {
  const chosen = [...(places.space === true ? [EVERYWHERE] : []), ...places.add ?? []];
  return chosen.find((id) => copyIn(skill, id)?.state === "other");
}

/** A place whose copy goes with changes someone made to it in Polyth. Harness
 * choices move along when another copy takes over; edited text never does. */
export function changedPlace(skill: SkillFolderDto, places: SkillPlaces): string | undefined {
  const moves = installs(places);
  const lost = (copy: SkillFolderCopyDto | undefined): boolean =>
    copy !== undefined && copy.state !== "other" && Boolean(copy.edited || (copy.tuned && !moves));
  if (places.space === false && lost(skill.space)) return EVERYWHERE;
  if (places.refresh && skill.space?.state === "outdated" && lost(skill.space)) return EVERYWHERE;
  return skill.projects.find(({ id, copy }) =>
    (places.space === true || places.remove?.includes(id) || (places.refresh && copy?.state === "outdated")) && lost(copy))?.id;
}

/** Whether some place already holds exactly what the folder says now. */
export const hasThisVersion = (skill: SkillFolderDto): boolean =>
  skill.space?.state === "current" || skill.projects.some((project) => project.copy?.state === "current");

/** Whether some copy this person may write is behind the folder. */
export const hasOlderCopy = (skill: SkillFolderDto): boolean =>
  (skill.access.space && skill.space?.state === "outdated")
  || (skill.access.project && skill.projects.some((project) => project.copy?.state === "outdated"));

/** The skill as the server will answer once a change is made, to show at once. */
export function afterChange(skill: SkillFolderDto, places: SkillPlaces): SkillFolderDto {
  const { space, projects, ...rest } = skill;
  const settle = (copy: SkillFolderCopyDto | undefined, wanted: boolean | undefined, mayWrite: boolean): { copy?: SkillFolderCopyDto } => {
    if (wanted === true) return { copy: { state: "current" } };
    if (wanted === false && has(copy)) return {};
    if (places.refresh && mayWrite && copy?.state === "outdated") {
      return { copy: { state: "current", ...(copy.tuned ? { tuned: true } : {}) } };
    }
    return copy ? { copy } : {};
  };
  const everywhere = settle(space, places.space, skill.access.space).copy;
  return {
    ...rest,
    ...(everywhere ? { space: everywhere } : {}),
    projects: projects.map(({ id, name, copy }) => {
      const wanted = places.add?.includes(id) ? true : places.remove?.includes(id) || places.space ? false : undefined;
      return { id, name, ...settle(copy, wanted, skill.access.project) };
    }),
  };
}

/** The projects as the list shows them: the file's own, then those that have the
 * skill, then the rest as the server orders them. */
export function listedProjects(skill: SkillFolderDto, projectId: string): string[] {
  const rank = ({ id, copy }: SkillFolderProjectDto): number => id === projectId ? 0 : has(copy) ? 1 : 2;
  return [...skill.projects].sort((a, b) => rank(a) - rank(b)).map((project) => project.id);
}
