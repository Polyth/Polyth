import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Project, ProjectService, SpaceContext } from "@polyth/contracts";
import type { PeopleHost } from "@polyth/plugins";
import { openMatters, type MatterStore } from "@polyth/standing-chat/server";
import type { CoachProfile, CoachStore } from "./index.ts";
import { createCoachStore } from "./index.ts";
import { resetCoachData } from "./maintenance.ts";
import {
  createCoachProposalReviewStore,
  type CoachProposalReviewStore,
} from "./proposals.ts";
import { openRematch, type RematchStore } from "./rematch.ts";
import { COACH_TEMPLATE_ID, isCoachProjectIdShape } from "./template.ts";

/**
 * Coach data (health notes, check-ins, diary) belongs to ONE person, in ONE
 * Space, in ONE Coach project (Spaces §14.6):
 * `people/<userId>/packages/personal-coach/spaces/<spaceId>/projects/<projectId>/coach.db`.
 * A project is a Coach project when the caller can read it and its composition
 * names {@link COACH_TEMPLATE_ID}; every entry point answers the same
 * `not-found` otherwise, so a foreign or ordinary project id reveals nothing.
 *
 * Legacy adoption: before projects, a person had ONE store per Space at
 * `spaces/<spaceId>/coach.db`. The first Coach project of that person whose
 * store is opened without one adopts it (see {@link adoptLegacy}).
 */
export interface PersonalCoachService {
  /** The caller's Coach project, or the one identical `not-found`. */
  coachProject(person: SpaceContext, projectId: unknown): Promise<Project>;
  forProject(person: SpaceContext, projectId: unknown): Promise<CoachStore>;
  reviewForProject(person: SpaceContext, projectId: unknown): Promise<CoachProposalReviewStore>;
  /** What branched off this conversation: `matters.json` beside the store, the person's own like it. */
  mattersForProject(person: SpaceContext, projectId: unknown): Promise<MatterStore>;
  /** What the REMATCH app shares and what was published to it: `rematch.json` beside the store. */
  rematchForProject(person: SpaceContext, projectId: unknown): Promise<RematchStore>;
  resetForProject(
    person: SpaceContext,
    projectId: unknown,
  ): Promise<{ revision: number; resetAt: number; profile: CoachProfile }>;
  close(): void;
}

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** The one answer for a missing, unknown, foreign or non-Coach project. */
export const coachProjectNotFound = (): Error => fail("not-found", "Coach project not found");

const SPACE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$/;

/** True for a signed-in person; false for `system:*` principals and system authority. */
const isCoachPerson = (space: Pick<SpaceContext, "userId">): boolean =>
  typeof space.userId === "string"
  && space.userId.length > 0
  && !space.userId.startsWith("system:")
  && (space as { authority?: { kind?: unknown } }).authority?.kind !== "system";

const SIDECARS = ["-wal", "-shm"] as const;
/** Open stores kept per process; the oldest is closed beyond this. */
const MAX_OPEN_STORES = 32;

function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function fsyncDir(path: string): void {
  try { fsyncPath(path); } catch { /* directories cannot be synced everywhere */ }
}

/** Write a small JSON file so it appears complete or not at all. */
function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  fsyncPath(tmp);
  renameSync(tmp, file);
  fsyncDir(dirname(file));
}

const mattersFile = (file: string): string => join(dirname(file), "matters.json");
const rematchFile = (file: string): string => join(dirname(file), "rematch.json");

const readJson = (file: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
};

export interface PersonalCoachServiceInput {
  /** The caller-scoped project service (`host.forSpace(space).projects`). */
  projectsFor(space: SpaceContext): ProjectService;
  /** Read lazily: the host may provide person storage only after registration. */
  people(): PeopleHost | undefined;
  /** Called with the adopting project BEFORE the legacy files are removed, and
   * again on every re-run until they are, so it must be idempotent. A failure
   * is logged and retried on a later open; it never fails the request. */
  /** `file` is the adopting project's store file. */
  onLegacyAdopted?(person: SpaceContext, projectId: string, file: string): void | Promise<void>;
  /** Where a non-fatal adoption problem is reported; never receives a path. */
  log?(message: string): void;
  /** Clock seam (default Date.now). */
  now?: () => number;
  /** Test seam: replaces `linkSync` (hard links are unsupported on some filesystems). */
  linkFile?(from: string, to: string): void;
}

/** The one retryable answer while the legacy store is busy: no path, nothing created. */
const adoptionBusy = (): Error =>
  fail("unavailable", "Coach is getting your earlier data ready. Try again in a moment.");

/** A handle whose every method resolves the live store at call time, so a
 * caller that holds it across an `await` never meets a store the cache closed. */
function liveHandle<T extends object>(resolveLive: () => T, shape: T, noop: readonly string[] = ["close"]): T {
  const handle: Record<string, unknown> = {};
  for (const key of Object.keys(shape)) {
    handle[key] = noop.includes(key)
      ? () => undefined
      : (...args: unknown[]) => (resolveLive() as Record<string, (...rest: unknown[]) => unknown>)[key]!(...args);
  }
  return handle as T;
}

export function createPersonalCoachService(input: PersonalCoachServiceInput): PersonalCoachService {
  // Keyed by the resolved file, which already names person, Space and project.
  const stores = new Map<string, { store: CoachStore; review?: CoachProposalReviewStore }>();
  const adopting = new Map<string, Promise<void>>();

  const entryOf = (file: string): { store: CoachStore; review?: CoachProposalReviewStore } => {
    let entry = stores.get(file);
    if (entry) {
      stores.delete(file); // refresh recency
      stores.set(file, entry);
      return entry;
    }
    entry = { store: createCoachStore(file) };
    stores.set(file, entry);
    while (stores.size > MAX_OPEN_STORES) {
      const [oldest, old] = stores.entries().next().value!;
      stores.delete(oldest);
      old.review?.close();
      old.store.close();
    }
    return entry;
  };

  const reviewOf = (file: string): CoachProposalReviewStore => {
    const entry = entryOf(file); // base Coach schema must exist before the additive review tables.
    entry.review ??= createCoachProposalReviewStore(file);
    return entry.review;
  };

  const storeHandle = (file: string): CoachStore => {
    reviewOf(file); // The proposal tables must exist before the first proposal card renders.
    return liveHandle(() => { const entry = entryOf(file); reviewOf(file); return entry.store; }, entryOf(file).store);
  };
  const reviewHandle = (file: string): CoachProposalReviewStore =>
    liveHandle(() => reviewOf(file), reviewOf(file));

  /** Close what a reset or an adoption is about to replace under a file. */
  const dropCached = (file: string): void => {
    const entry = stores.get(file);
    if (!entry) return;
    stores.delete(file);
    entry.review?.close();
    entry.store.close();
  };

  /**
   * Adopt the person's legacy per-Space store into `projectId`.
   *
   * Guarantees: the legacy store is deleted only after a complete copy of it is
   * in place AND a marker names the adopting project; the project store is never
   * overwritten; a crash leaves the legacy store intact with no marker, or the
   * adopted store complete (the next open finishes the rest). When the legacy
   * store cannot be read consistently (another process holds it) nothing is
   * created and the request fails with a retryable error: the project never
   * opens an empty store that would strand the legacy data.
   *
   * Order: checkpoint the legacy WAL (and require a clean, empty log) → intent
   * file → copy to `coach.db.adopting` + fsync → link into place (rename where
   * links are unsupported; both refuse to overwrite) → marker → `onLegacyAdopted`
   * → remove the legacy files and the intent.
   */
  const adoptLegacy = async (person: SpaceContext, spaceDir: string, projectId: string, file: string): Promise<void> => {
    const legacy = join(spaceDir, "coach.db");
    const marker = join(spaceDir, "legacy-adopted.json");
    const intentFile = join(spaceDir, "legacy-adopting.json");
    const tmpOf = (id: string): string => join(spaceDir, "projects", id, "coach.db.adopting");
    const removeLegacy = (): void => {
      for (const suffix of ["", ...SIDECARS]) rmSync(legacy + suffix, { force: true });
      rmSync(intentFile, { force: true });
    };
    // After the marker nothing may brick Coach: problems are reported and the
    // remaining steps are retried on a later open.
    const finish = async (adopter: string): Promise<void> => {
      if (!existsSync(marker)) writeJsonAtomic(marker, { projectId: adopter, adoptedAt: Date.now() });
      rmSync(tmpOf(adopter), { force: true });
      try {
        await input.onLegacyAdopted?.(person, adopter, join(spaceDir, "projects", adopter, "coach.db"));
        removeLegacy();
      } catch {
        input.log?.("Coach could not finish moving earlier data yet; it will retry");
      }
    };

    // Crash after the marker: the adopted store is complete; finish the rest.
    const marked = readJson(marker);
    if (marked) {
      if (typeof marked.projectId === "string" && existsSync(legacy)) await finish(marked.projectId);
      else rmSync(intentFile, { force: true });
      return;
    }
    if (!existsSync(legacy)) { rmSync(intentFile, { force: true }); return; }

    // Crash between the link and the marker: the intent names a project whose
    // store is already complete. Finish it for THAT project if it is still this
    // person's Coach project; otherwise the intent is stale and is discarded.
    const intent = readJson(intentFile);
    const intended = typeof intent?.projectId === "string" && isCoachProjectIdShape(intent.projectId)
      ? intent.projectId
      : undefined;
    if (intended) {
      const intendedFile = join(spaceDir, "projects", intended, "coach.db");
      let stillCoach = false;
      if (existsSync(intendedFile)) {
        try { await coachProject(person, intended); stillCoach = true; } catch { /* gone or refused */ }
      }
      if (stillCoach) { await finish(intended); return; }
      rmSync(tmpOf(intended), { force: true });
      rmSync(intentFile, { force: true });
    }

    if (existsSync(file)) return; // never overwrite a project store

    // The legacy WAL must be fully merged before only the main file is copied.
    try {
      const db = new DatabaseSync(legacy);
      try {
        const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
        if (!row || Number(row.busy) !== 0 || Number(row.log) !== Number(row.checkpointed)) throw adoptionBusy();
      } finally { db.close(); }
    } catch (cause) {
      if ((cause as { code?: string }).code === "unavailable") throw cause;
      if (/locked|busy/i.test(String((cause as Error).message))) throw adoptionBusy();
      // Not a readable database: it cannot be adopted. Leave it untouched and
      // let the project start empty rather than fail every request.
      input.log?.("Coach found earlier data it cannot read; it was left untouched");
      return;
    }
    if (existsSync(legacy + "-wal") && statSync(legacy + "-wal").size > 0) throw adoptionBusy();

    mkdirSync(dirname(file), { recursive: true });
    writeJsonAtomic(intentFile, { projectId, startedAt: Date.now() });
    const tmp = tmpOf(projectId);
    rmSync(tmp, { force: true });
    copyFileSync(legacy, tmp);
    fsyncPath(tmp);
    // A writer that slipped in during the copy leaves frames the copy lacks.
    if (existsSync(legacy + "-wal") && statSync(legacy + "-wal").size > 0) {
      rmSync(tmp, { force: true });
      throw adoptionBusy();
    }
    try {
      (input.linkFile ?? linkSync)(tmp, file); // EEXIST rather than an overwrite
    } catch (cause) {
      const code = (cause as { code?: string }).code;
      if (code === "EEXIST") { rmSync(tmp, { force: true }); return; }
      // Hard links unsupported here: rename still cannot lose the legacy copy,
      // and the existence check keeps it from replacing a store.
      if (existsSync(file)) { rmSync(tmp, { force: true }); return; }
      renameSync(tmp, file);
    }
    rmSync(tmp, { force: true });
    fsyncDir(dirname(file));
    await finish(projectId);
  };

  const coachProject = async (person: SpaceContext, projectId: unknown): Promise<Project> => {
    if (!isCoachPerson(person)) {
      throw fail("forbidden", "Personal Coach data belongs to a signed-in person; system work cannot use it");
    }
    if (!isCoachProjectIdShape(projectId)) throw coachProjectNotFound();
    let project: Project | undefined;
    try {
      project = await input.projectsFor(person).get(projectId);
    } catch {
      throw coachProjectNotFound();
    }
    if (
      !project
      || project.id !== projectId
      || (project.spaceId !== undefined && project.spaceId !== person.spaceId)
      || project.composition?.template !== COACH_TEMPLATE_ID
    ) throw coachProjectNotFound();
    return project;
  };

  const fileOf = async (person: SpaceContext, projectId: string): Promise<string> => {
    if (!SPACE_SEGMENT.test(person.spaceId)) throw fail("invalid-input", "invalid Space id");
    const people = input.people();
    if (!people) throw fail("unavailable", "Personal Coach needs person-owned storage, which this host does not provide");
    const storage = people.storage(person.userId, "personal-coach");
    const file = resolve(storage.path(join("spaces", person.spaceId, "projects", projectId, "coach.db")));
    const spaceDir = storage.path(join("spaces", person.spaceId));
    // One adoption at a time per person and Space: two first requests must not race.
    const previous = adopting.get(spaceDir) ?? Promise.resolve();
    const turn = previous.catch(() => undefined).then(() => adoptLegacy(person, spaceDir, projectId, file));
    adopting.set(spaceDir, turn);
    try { await turn; } finally { if (adopting.get(spaceDir) === turn) adopting.delete(spaceDir); }
    return file;
  };

  const open = async (person: SpaceContext, projectId: unknown): Promise<string> => {
    await coachProject(person, projectId);
    return await fileOf(person, projectId as string);
  };

  return {
    coachProject,
    async forProject(person, projectId) {
      return storeHandle(await open(person, projectId));
    },
    async reviewForProject(person, projectId) {
      return reviewHandle(await open(person, projectId));
    },
    async mattersForProject(person, projectId) {
      return openMatters(mattersFile(await open(person, projectId)));
    },
    async rematchForProject(person, projectId) {
      return openRematch(rematchFile(await open(person, projectId)), input.now);
    },
    async resetForProject(person, projectId) {
      const file = await open(person, projectId);
      const store = storeHandle(file);
      reviewOf(file); // ensure optional plan tables exist before the reset walk.
      const result = resetCoachData(file);
      rmSync(file + ".adopting", { force: true });
      const matters = mattersFile(file);
      rmSync(matters, { force: true });
      rmSync(matters.replace(/\.json$/, ".results"), { recursive: true, force: true });
      // The phones too: a reset ends their tokens with the data.
      for (const suffix of ["", ".tmp"]) rmSync(rematchFile(file) + suffix, { force: true });
      return { ...result, profile: store.profile() };
    },
    close() {
      for (const file of [...stores.keys()]) dropCached(file);
    },
  };
}
