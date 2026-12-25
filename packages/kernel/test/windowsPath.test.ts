import assert from "node:assert/strict";
import test from "node:test";
import { createWindowsPath, parseRegistryPath, registryQuery, type WindowsPathOptions } from "../src/windowsPath.ts";

const SERVER = { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\me", Path: "C:\\Windows\\system32;C:\\Old" };
const answer = (key: string, type: string, data: string): string => `\r\n${key}\r\n    Path    ${type}    ${data}\r\n\r\n`;
const registry = (machine: string, user: string) => async (key: string): Promise<string> =>
  key.startsWith("HKLM") ? answer("HKEY_LOCAL_MACHINE\\X", "REG_EXPAND_SZ", machine) : answer("HKEY_CURRENT_USER\\Environment", "REG_SZ", user);
const make = (options: WindowsPathOptions) => createWindowsPath({ platform: "win32", env: SERVER, ...options });

test("new registry entries are appended after the server's own PATH, machine first, then user", async () => {
  const path = make({ read: registry("%SystemRoot%\\System32;C:\\Tools", "%userprofile%\\bin;C:\\Mine") });
  await path.refresh();
  const env = { Path: "C:\\First;C:\\Windows\\system32;C:\\Old", HOME: "x" };
  assert.deepEqual(path.apply(env), { Path: "C:\\First;C:\\Windows\\system32;C:\\Old;C:\\Tools;C:\\Users\\me\\bin;C:\\Mine", HOME: "x" });
  assert.equal(env.Path, "C:\\First;C:\\Windows\\system32;C:\\Old", "the input is not changed");
});

test("duplicates are found without case, quotes, slashes or trailing separators; other entries must be absolute", async () => {
  const path = make({ read: registry('C:\\OLD\\;"C:\\New Dir\\";c:/new dir;\\\\nas\\tools;C:\\', "bin;.;%NOPE%\\x;\\rooted;C:relative;;C:\\\u0418\ufffd;\"C:\\a;b\"") });
  await path.refresh();
  assert.equal(path.apply({ PATH: "C:\\Old;rel" }).PATH, 'C:\\Old;rel;"C:\\New Dir\\";\\\\nas\\tools;C:\\;"C:\\a;b"');
});

test("one PATH key leaves, under the spelling that was in force", async () => {
  const path = make({ read: registry("C:\\Tools", "") });
  await path.refresh();
  assert.deepEqual(path.apply({ Path: "C:\\inherited", PATH: "C:\\widened" }), { PATH: "C:\\widened;C:\\Tools" });
  assert.deepEqual(path.apply({ path: "C:\\a" }), { path: "C:\\a;C:\\Tools" });
  const bare = { HOME: "x" };
  assert.equal(path.apply(bare), bare, "an environment without PATH is left alone");
});

test("reg.exe output: both string types, an empty value, a localized header and broken output", () => {
  assert.equal(parseRegistryPath(answer("HKEY", "REG_SZ", "C:\\a;C:\\b c")), "C:\\a;C:\\b c");
  assert.equal(parseRegistryPath(answer("HKEY", "REG_EXPAND_SZ", "%A%\\x")), "%A%\\x");
  assert.equal(parseRegistryPath("\r\nHKEY\r\n    PATH    REG_SZ    \r\n"), "");
  assert.equal(parseRegistryPath("\r\nHKEY\r\n    Path    REG_SZ\r\n\r\nC:\\not-the-value"), "");
  assert.equal(parseRegistryPath("\ufffd\ufffd\ufffd\r\n    Path    REG_SZ    C:\\a\r\n\ufffd: 1"), "C:\\a");
  for (const broken of ["", "ERROR: denied", "    PathExt    REG_SZ    .EXE", "    Path    REG_DWORD    0x1"]) {
    assert.equal(parseRegistryPath(broken), undefined);
  }
});

test("reg.exe is named by its absolute path under SystemRoot", () => {
  assert.deepEqual(registryQuery("HKCU\\Environment", { SYSTEMROOT: "C:\\Windows\\" }), {
    file: "C:\\Windows\\System32\\reg.exe", args: ["query", "HKCU\\Environment", "/v", "Path"],
  });
  const started = performance.now();
  assert.equal(registryQuery("HKCU\\Environment", { SystemRoot: `${"/".repeat(100_000)}x` }), undefined);
  assert.equal(parseRegistryPath(`\tPath\tREG_SZ${"\t".repeat(100_000)}C:\\a\r\n`), "C:\\a");
  assert.ok(performance.now() - started < 1_000);
  assert.equal(registryQuery("HKCU\\Environment", {}), undefined);
  assert.equal(registryQuery("HKCU\\Environment", { SystemRoot: "Windows" }), undefined);
});

test("a launch never waits: it uses the last answer and asks for a new one when that is old", async () => {
  let clock = 0;
  let machine = "C:\\One";
  let reads = 0;
  const path = make({ now: () => clock, read: (key) => { reads += 1; return registry(machine, "")(key); } });
  const env = { Path: "C:\\a" };
  assert.equal(path.apply(env), env, "nothing is known yet: today's environment");
  await path.refresh();
  assert.equal(reads, 2);
  machine = "C:\\Two";
  clock = 14_000;
  assert.equal(path.apply(env).Path, "C:\\a;C:\\One");
  assert.equal(reads, 2, "cached");
  clock = 16_000;
  assert.equal(path.apply(env).Path, "C:\\a;C:\\One");
  assert.equal(reads, 4);
  await path.refresh();
  assert.equal(path.apply(env).Path, "C:\\a;C:\\Two");
});

test("a failed, broken or hung read keeps the last good answer, per key", async () => {
  let clock = 0;
  let mode: "ok" | "fail" | "broken" | "hang" = "fail";
  const good = registry("C:\\Machine", "C:\\User");
  const path = make({
    now: () => clock, timeoutMs: 10,
    read: (key) => mode === "ok" || (mode !== "fail" && key.startsWith("HKCU")) ? good(key)
      : mode === "fail" ? Promise.reject(new Error("no reg.exe"))
        : mode === "broken" ? Promise.resolve("garbage") : new Promise<string>(() => {}),
  });
  const env = { Path: "C:\\a" };
  const next = async (value: typeof mode) => { mode = value; clock += 20_000; await path.refresh(); return path.apply(env).Path; };
  assert.equal(await next("fail"), "C:\\a");
  assert.equal(await next("hang"), "C:\\a;C:\\User", "one key can answer while the other hangs");
  assert.equal(await next("ok"), "C:\\a;C:\\Machine;C:\\User");
  assert.equal(await next("broken"), "C:\\a;C:\\Machine;C:\\User");
  assert.equal(await next("fail"), "C:\\a;C:\\Machine;C:\\User");
});

test("an oversized registry value never makes the variable too long to start a process with", async () => {
  const long = Array.from({ length: 2_000 }, (_, index) => `C:\\folder-${index}-${"x".repeat(20)}`).join(";");
  const path = make({ read: registry(long, "") });
  await path.refresh();
  assert.ok(path.apply({ Path: "C:\\a" }).Path!.length <= 32_000);
});

test("other platforms keep their environment and never read a registry", async () => {
  for (const platform of ["linux", "darwin"] as const) {
    const path = createWindowsPath({ platform, env: SERVER, read: () => assert.fail("no registry here") });
    const env = { PATH: "/usr/bin", Path: "x" };
    path.watch()();
    await path.refresh();
    assert.equal(path.apply(env), env);
  }
});
