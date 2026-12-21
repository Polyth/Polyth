// People separation (Spaces §14.7): the instance owner may keep a person apart
// (`AccountLimits.separated`, set when the account is created or later on the
// person's page). A process Polyth starts for such a person (a harness, a
// terminal, a bounded shell run) takes its Git, GitHub, GnuPG and SSH identity
// from that person's private home instead of the host account the server runs
// under.
//
//   <dataDir>/people/<userId>/home/          the person's private home (0700)
//
// One person is separated and another is not on the same server; nobody is by
// default.
//
// Where the host can enforce it (bubblewrap on Linux, proven by a self-test
// before the first use), the same decision also contains the person's files:
// `sandboxFor` returns the allowlist their processes start in. Elsewhere the
// identity move is all there is, and `containment` says so.
import { accessSync, constants, existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { PersonSandboxPolicy } from "@polyth/contracts";
import { gitDirectoriesFor, ownGitDirectory, probePersonSandbox, type PersonSandboxProbe } from "@polyth/kernel/person-sandbox";
import { ensurePersonHome, peopleRootDir } from "./people.ts";

/** What separating a person means on this host. */
export type PeopleContainment =
  /** Their processes run in a file sandbox: host files outside it do not exist for them. */
  | { level: "files"; enforcer: "bwrap" }
  /** Only Git/GitHub/SSH identity moves; `reason` says why no sandbox. */
  | { level: "identity"; reason: string };

export interface PeopleSeparation {
  /**
   * The private home a process started for this person takes its identity
   * from. Undefined for a person the owner does not keep apart, for the
   * instance owner, and for anything that is not a person (system work, an
   * unknown or missing id): those keep the host environment.
   */
  homeFor(userId: string | undefined, spaceId: string | undefined): string | undefined;
  /**
   * The file sandbox for a home `homeFor` returned. Undefined when this host
   * cannot enforce one, and for any other path: a launcher then has only the
   * identity move. A launcher that gets a policy starts the process inside it
   * or fails the launch.
   */
  sandboxFor(personHome: string): PersonSandboxPolicy | undefined;
  /**
   * The one folder this person's new projects go in: `<home>/Polyth`, where
   * the host sandboxes them. A folder they named anywhere else on the host
   * would be opened to their processes (`~/.ssh` as a "project"), so the
   * project service refuses it. Undefined for anyone `homeFor` does not
   * answer, and while separation is the identity move only: without a sandbox
   * the limit would protect nothing.
   */
  projectRootFor(userId: string | undefined, spaceId: string | undefined): string | undefined;
  /** What separation means on this host; runs the self-test on first use. */
  containment(): PeopleContainment;
  /** The owner requires the sandbox (`POLYTH_PEOPLE_SANDBOX=required`): on a
   *  host that cannot enforce one, `sandboxFor` throws instead of returning
   *  undefined, so a separated person's process is refused rather than started
   *  with the identity move only. */
  readonly required: boolean;
}

interface PeopleSeparationOptions {
  dataDir: string;
  /** Canonical instance ownership; true on a pre-canonical single-person installation. */
  isInstanceOwner(userId: string, spaceId: string | undefined): boolean;
  /** The owner's choice for this account. A corrupt stored row reads as
   *  separated (the limits store fails closed), never as open. */
  separated(userId: string): boolean;
  /** Host facts; replaced in tests. */
  sandbox?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    hostHome?: string;
    /** Where bubblewrap is, or `null` for a host without it. */
    executable?: string | null;
    probe?: (executable: string, scratch: string, hostHome: string) => PersonSandboxProbe;
  };
}

/** Where a sandboxed person's projects live, under their home. The name the
 *  Polyth folder has on Desktop, so `~/Polyth` reads the same inside. */
export const PERSON_PROJECTS_FOLDER = "Polyth";

/** `off` keeps separation to identity only on a host that could sandbox;
 *  `required` refuses a separated person's launch that cannot be sandboxed. */
export const PEOPLE_SANDBOX_ENV = "POLYTH_PEOPLE_SANDBOX";
/** Extra host paths (`:`-separated, absolute) every separated person may read:
 *  toolchains installed outside the system directories. */
export const PEOPLE_SANDBOX_READ_ENV = "POLYTH_PEOPLE_SANDBOX_READ";

const findBubblewrap = (env: NodeJS.ProcessEnv): string | undefined => {
  const dirs = ["/usr/bin", "/bin", "/usr/local/bin", ...(env.PATH ?? "").split(":").filter((dir) => isAbsolute(dir))];
  for (const dir of dirs) {
    const candidate = join(dir, "bwrap");
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* next */ }
  }
  return undefined;
};

// Same shape as the people store's ids: `system:*` principals are not people.
const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function createPeopleSeparation(opts: PeopleSeparationOptions): PeopleSeparation {
  const platform = opts.sandbox?.platform ?? process.platform;
  const env = opts.sandbox?.env ?? process.env;
  const hostHome = opts.sandbox?.hostHome ?? homedir();
  const dataDir = resolve(opts.dataDir);
  const peopleRoot = peopleRootDir(dataDir);
  let detected: { containment: PeopleContainment; executable?: string } | undefined;
  const detect = (): NonNullable<typeof detected> => {
    if (detected) return detected;
    const identity = (reason: string) => ({ containment: { level: "identity" as const, reason } });
    if (env[PEOPLE_SANDBOX_ENV]?.trim().toLowerCase() === "off") return detected = identity(`switched off (${PEOPLE_SANDBOX_ENV}=off)`);
    if (platform !== "linux") return detected = identity("no file sandbox on this platform yet");
    const executable = opts.sandbox?.executable === undefined ? findBubblewrap(env) : opts.sandbox.executable ?? undefined;
    if (!executable) return detected = identity("bubblewrap (bwrap) is not installed");
    const probe = (opts.sandbox?.probe ?? probePersonSandbox)(executable, join(dataDir, "runtime", "people-sandbox"), hostHome);
    if (!probe.ok) {
      // Said once: separated people keep working with the identity move only.
      console.warn(`[polyth] people.sandbox.unavailable: ${probe.reason}. Separated people get their own Git/GitHub/SSH `
        + "identity, but their agents and terminals can still read host files.");
      return detected = identity(probe.reason);
    }
    return detected = { containment: { level: "files", enforcer: "bwrap" }, executable };
  };
  // The managed worktrees folder may lie inside the data directory; a chat
  // working there is still a launch in a project, not in Polyth's stores.
  const managedWorktrees = env.POLYTH_MANAGED_WORKTREES_DIR?.trim()
    ? resolve(env.POLYTH_MANAGED_WORKTREES_DIR.trim())
    : resolve(env.XDG_DATA_HOME?.trim() || join(hostHome, ".local", "share"), "polyth", "worktrees");
  const extraRead = (env[PEOPLE_SANDBOX_READ_ENV] ?? "").split(":").map((path) => path.trim()).filter((path) => isAbsolute(path));
  const required = env[PEOPLE_SANDBOX_ENV]?.trim().toLowerCase() === "required";
  const homeFor: PeopleSeparation["homeFor"] = (userId, spaceId) => {
    if (typeof userId !== "string" || !PERSON_ID.test(userId)) return undefined;
    // An owner has no limits; asked first so a stale row can never bind them.
    if (opts.isInstanceOwner(userId, spaceId)) return undefined;
    if (!opts.separated(userId)) return undefined;
    return ensurePersonHome(opts.dataDir, userId);
  };
  return {
    required,
    containment: () => detect().containment,
    sandboxFor(personHome) {
      // Only a home this module hands out: `<dataDir>/people/<id>/home`.
      if (typeof personHome !== "string" || !personHome.startsWith(peopleRoot + sep)) return undefined;
      const [userId, leaf, ...rest] = personHome.slice(peopleRoot.length + 1).split(sep);
      if (!userId || !PERSON_ID.test(userId) || leaf !== "home" || rest.length) return undefined;
      const { containment, executable } = detect();
      if (containment.level !== "files" || !executable) {
        if (required) throw Object.assign(new Error(`This server requires a file sandbox for separated people, and it is unavailable: ${containment.level === "identity" ? containment.reason : "no enforcer"}`), { code: "unavailable" });
        return undefined;
      }
      return {
        enforcer: "bwrap", executable, home: personHome, hostHome,
        protected: [dataDir], launchRoots: [managedWorktrees], readOnly: extraRead, readWrite: [],
      };
    },
    homeFor,
    projectRootFor(userId, spaceId) {
      const home = homeFor(userId, spaceId);
      if (!home || detect().containment.level !== "files") return undefined;
      const root = join(home, PERSON_PROJECTS_FOLDER);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      return root;
    },
  };
}

/**
 * Worktrees of `root` whose folder agrees that it is one. `git worktree list`
 * reads the repository's own `worktrees/<id>/gitdir` files, and whoever can
 * write the Git directory (every process working in the project) can make one
 * name any folder on the host; a chat accepted there would start in it. A
 * listed folder counts only when its own `.git` leads back to this
 * repository. One that is gone stays listed: nothing is there to open.
 */
export function confirmedWorktrees<Row extends { path: string }>(
  lister: { list(root: string): Promise<Row[]> },
): { list(root: string): Promise<Row[]> } {
  const canonical = (path: string | undefined): string | undefined => {
    if (!path) return undefined;
    try { return realpathSync(path); } catch { return undefined; }
  };
  return {
    async list(root) {
      const rows = await lister.list(root);
      const repository = canonical(ownGitDirectory(root) ?? gitDirectoriesFor(root)[0]);
      return rows.filter((row) => !existsSync(row.path)
        || (repository !== undefined && canonical(ownGitDirectory(row.path)) === repository));
    },
  };
}
