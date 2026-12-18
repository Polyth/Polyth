// The environment of a process Polyth starts for a person who does not own
// the installation (people separation, Spaces §14.7). Such a process must not
// act with the host owner's Git identity, GitHub login, signing keys or SSH
// keys just because the server was started from that owner's account: the
// variables naming them are dropped, and the tools are pointed at the person's
// own home directory instead.
//
// This is a default, not a boundary: without a kernel sandbox the process can
// still read the host files by path. It keeps HOME, PATH and the user bus
// (XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: the launcher itself needs them to
// reach `systemd-run --user`), so a harness's own login and the host's
// toolchains keep working. Model-provider logins are not touched here; who may
// use which harness account is the account allowlist's decision.
//
// Dependency-free (Node built-ins only), so every launcher can share it.
import { posix, win32 } from "node:path";

/** Variables that hand a process someone's Git, GitHub, GnuPG or SSH identity. */
const DROPPED = new Set([
  "SSH_AUTH_SOCK", "SSH_AGENT_PID", "SSH_ASKPASS",
  "GIT_ASKPASS", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_CONFIG_GLOBAL",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
  "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN",
  "GNUPGHOME", "GPG_AGENT_INFO",
]);

const paths = (platform: NodeJS.Platform) => (platform === "win32" ? win32 : posix);

/** Git runs `GIT_SSH_COMMAND` through a POSIX shell on every platform (its own
 *  `sh` on Windows), so one quoting rule holds. */
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** Directories under `home` the environment points into. The caller creates
 *  them private (0700) before the first launch: `ssh` and `gpg` create only
 *  their default directories, not a relocated one. */
export function personCredentialDirs(home: string, platform: NodeJS.Platform = process.platform): string[] {
  const { join } = paths(platform);
  return [join(home, ".ssh"), join(home, ".gnupg"), join(home, ".config")];
}

/** Returns a copy of `env` in which Git, GitHub, GnuPG and SSH identity come
 *  from `home` (the person's private home) instead of the host. Names match
 *  case-insensitively, as they do on Windows. Never mutates its input. */
export function personCredentialEnv(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const { join } = paths(platform);
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!DROPPED.has(name.toUpperCase())) out[name] = value;
  out.GIT_CONFIG_GLOBAL = join(home, ".gitconfig");
  out.GH_CONFIG_DIR = join(home, ".config", "gh");
  out.GNUPGHOME = join(home, ".gnupg");
  // No host config, no agent and no default `~/.ssh/id_*`: `ssh` takes those
  // from the account's passwd entry, not from HOME, so they are switched off
  // by name. The person's own key and known hosts live under their home.
  out.GIT_SSH_COMMAND = [
    "ssh -F none -o IdentityAgent=none -o IdentitiesOnly=yes",
    `-o IdentityFile=${shellQuote(join(home, ".ssh", "id_ed25519"))}`,
    `-o UserKnownHostsFile=${shellQuote(join(home, ".ssh", "known_hosts"))}`,
  ].join(" ");
  return out;
}
