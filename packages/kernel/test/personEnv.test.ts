import test from "node:test";
import assert from "node:assert/strict";
import { personCredentialDirs, personCredentialEnv } from "../src/personEnv.ts";

const HOST: NodeJS.ProcessEnv = {
  PATH: "/home/host/.cargo/bin:/usr/bin", HOME: "/home/host", LANG: "C.UTF-8",
  XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
  SSH_AUTH_SOCK: "/run/user/1000/ssh-agent", SSH_AGENT_PID: "42", SSH_ASKPASS: "/a", GIT_ASKPASS: "/a",
  GIT_SSH: "/usr/bin/ssh", GIT_SSH_COMMAND: "ssh -i /home/host/.ssh/id", GIT_CONFIG_GLOBAL: "/home/host/.gitconfig",
  GH_CONFIG_DIR: "/home/host/.config/gh", GH_TOKEN: "t", GITHUB_TOKEN: "t", GH_ENTERPRISE_TOKEN: "t",
  GITHUB_ENTERPRISE_TOKEN: "t", GNUPGHOME: "/home/host/.gnupg", GPG_AGENT_INFO: "x",
  GIT_AUTHOR_NAME: "Host", GIT_AUTHOR_EMAIL: "h@example.test", GIT_COMMITTER_NAME: "Host", GIT_COMMITTER_EMAIL: "h@example.test",
  CLAUDE_CONFIG_DIR: "/data/accounts/claude-a", ANTHROPIC_API_KEY: "kept",
};

test("personCredentialEnv moves Git, GitHub, GnuPG and SSH identity into the person's home", () => {
  const env = personCredentialEnv(HOST, "/data/people/u1/home", "linux");
  assert.equal(env.GIT_CONFIG_GLOBAL, "/data/people/u1/home/.gitconfig");
  assert.equal(env.GH_CONFIG_DIR, "/data/people/u1/home/.config/gh");
  assert.equal(env.GNUPGHOME, "/data/people/u1/home/.gnupg");
  assert.equal(
    env.GIT_SSH_COMMAND,
    "ssh -F none -o IdentityAgent=none -o IdentitiesOnly=yes"
      + " -o IdentityFile='/data/people/u1/home/.ssh/id_ed25519'"
      + " -o UserKnownHostsFile='/data/people/u1/home/.ssh/known_hosts'",
  );
  for (const gone of [
    "SSH_AUTH_SOCK", "SSH_AGENT_PID", "SSH_ASKPASS", "GIT_ASKPASS", "GIT_SSH", "GH_TOKEN", "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GPG_AGENT_INFO",
    "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
  ]) assert.equal(gone in env, false, gone);
});

test("personCredentialEnv keeps the home, the toolchain path, the user bus and the harness's own login", () => {
  const env = personCredentialEnv(HOST, "/data/people/u1/home", "linux");
  for (const kept of [
    "PATH", "HOME", "LANG", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY",
  ]) assert.equal(env[kept], HOST[kept], kept);
});

test("personCredentialEnv never mutates its input and never leaks a host value under another spelling", () => {
  const input: NodeJS.ProcessEnv = { Path: "C:\\bin", gh_token: "t", Ssh_Auth_Sock: "pipe", GitHub_Token: "t" };
  const snapshot = { ...input };
  const env = personCredentialEnv(input, "C:\\data\\people\\u1\\home", "win32");
  assert.deepEqual(input, snapshot);
  assert.equal(env.Path, "C:\\bin");
  assert.deepEqual(
    Object.keys(env).filter((name) => /TOKEN|SOCK/i.test(name)),
    [],
  );
  assert.equal(env.GIT_CONFIG_GLOBAL, "C:\\data\\people\\u1\\home\\.gitconfig");
  assert.equal(env.GH_CONFIG_DIR, "C:\\data\\people\\u1\\home\\.config\\gh");
  assert.match(env.GIT_SSH_COMMAND ?? "", /IdentityFile='C:\\data\\people\\u1\\home\\\.ssh\\id_ed25519'/);
});

test("personCredentialEnv quotes a home path for the shell git runs the ssh command through", () => {
  const env = personCredentialEnv({}, "/data/o'brien people/u1/home", "linux");
  assert.match(
    env.GIT_SSH_COMMAND ?? "",
    /IdentityFile='\/data\/o'\\''brien people\/u1\/home\/\.ssh\/id_ed25519'/,
  );
});

test("personCredentialDirs names the private directories the environment points into", () => {
  assert.deepEqual(personCredentialDirs("/data/people/u1/home", "linux"), [
    "/data/people/u1/home/.ssh",
    "/data/people/u1/home/.gnupg",
    "/data/people/u1/home/.config",
  ]);
});
