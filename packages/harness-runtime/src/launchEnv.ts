// The environment a local harness process gets for one chat (see
// HarnessContext.launchEnv): Polyth's shell tools on PATH and the file that
// names their grant, and, for a person who does not own the installation, their
// own Git/GitHub/SSH identity in place of the host's. A remote launch never
// gets it: the loopback endpoint the grant points at does not exist on another
// host, and neither does the person's home.
import { delimiter as hostDelimiter } from "node:path";
import { personCredentialEnv } from "@polyth/kernel/person-env";
import type { HarnessContext, PersonLaunchSandbox } from "@polyth/contracts";

/** Carries the person's sandbox from `withLaunchEnv` to the process authority
 *  that starts the process (`takeLaunchSandbox`). It rides in the environment
 *  because that is what every backend and SDK spawn hook already hands on; the
 *  authority removes it, so the launched process never sees it. */
export const LAUNCH_SANDBOX_ENV = "POLYTH_LAUNCH_SANDBOX";

/** `env` with the chat's launch additions, or `env` itself when there are none. */
export function withLaunchEnv(
  env: NodeJS.ProcessEnv,
  context: Pick<HarnessContext, "launchEnv" | "remote"> | undefined,
  delimiter: string = hostDelimiter,
): NodeJS.ProcessEnv {
  const launch = context?.launchEnv;
  if (!launch || context?.remote) return env;
  // The person's identity first, so what the launch adds on purpose survives.
  const base = launch.personHome ? personCredentialEnv(env, launch.personHome) : env;
  const next: NodeJS.ProcessEnv = { ...base, ...launch.env };
  if (launch.pathPrepend.length) {
    // Windows keeps the variable as `Path`; keep whichever spelling is there.
    const key = Object.keys(next).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
    const current = (next[key] ?? "").split(delimiter).filter(Boolean);
    const added = launch.pathPrepend.filter((dir) => !current.includes(dir));
    next[key] = [...added, ...current].join(delimiter);
  }
  if (launch.sandbox) next[LAUNCH_SANDBOX_ENV] = JSON.stringify(launch.sandbox);
  return next;
}

/**
 * Names folders the harness itself needs inside a person's sandbox: its login
 * and state folders, which lie outside the chat's project. A backend calls it
 * on the environment `withLaunchEnv` returned; without a sandbox it returns
 * `env` unchanged. These are paths the backend's own code chose, never ones
 * taken from a request.
 */
export function withLaunchSandboxPaths(
  env: NodeJS.ProcessEnv,
  paths: { readOnly?: readonly (string | undefined)[]; readWrite?: readonly (string | undefined)[] },
): NodeJS.ProcessEnv {
  const carried = env[LAUNCH_SANDBOX_ENV];
  if (!carried) return env;
  const sandbox = JSON.parse(carried) as PersonLaunchSandbox;
  const named = (list: readonly (string | undefined)[] | undefined): string[] => (list ?? []).filter((path): path is string => Boolean(path));
  return {
    ...env,
    [LAUNCH_SANDBOX_ENV]: JSON.stringify({
      ...sandbox,
      readOnly: [...sandbox.readOnly, ...named(paths.readOnly)],
      readWrite: [...sandbox.readWrite, ...named(paths.readWrite)],
    } satisfies PersonLaunchSandbox),
  };
}

/** Splits a launch environment into what the process gets and the sandbox it
 *  must start in. A value that does not parse fails the launch: it was put
 *  there for a separated person, so running without it is never the answer. */
export function takeLaunchSandbox(
  env: NodeJS.ProcessEnv | undefined,
): { env: NodeJS.ProcessEnv | undefined; sandbox?: PersonLaunchSandbox } {
  const carried = env?.[LAUNCH_SANDBOX_ENV];
  if (!env || carried === undefined) return { env };
  const { [LAUNCH_SANDBOX_ENV]: _carried, ...rest } = env;
  let sandbox: PersonLaunchSandbox | undefined;
  try {
    const parsed = JSON.parse(carried) as PersonLaunchSandbox;
    if (parsed?.policy?.enforcer === "bwrap" && typeof parsed.policy.executable === "string"
      && Array.isArray(parsed.projectRoots) && parsed.projectRoots.every((root) => typeof root === "string")) sandbox = parsed;
  } catch { /* refused below */ }
  if (!sandbox) throw Object.assign(new Error("The person's sandbox could not be read; the process was not started"), { code: "unavailable" });
  return { env: rest, sandbox };
}
