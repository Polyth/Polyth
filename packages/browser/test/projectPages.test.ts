import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectPages, type ProjectPages } from "../src/projectPages.ts";

interface Answer { status: number; headers: Record<string, string | string[] | undefined>; body: string }

/** Asks the listener as Chromium does: the page's host name, on loopback. */
const ask = (url: string, options: { host?: string; method?: string; headers?: Record<string, string>; rawPath?: string } = {}): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request({
      host: "127.0.0.1", port: Number(target.port), method: options.method ?? "GET",
      path: options.rawPath ?? target.pathname + target.search,
      headers: { ...options.headers, host: options.host ?? target.host }, agent: false,
    }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (part: Buffer) => parts.push(part));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });

const withProject = async (run: (project: string, pages: ProjectPages) => Promise<void>): Promise<void> => {
  const project = await realpath(await mkdtemp(join(tmpdir(), "polyth-project-pages-")));
  const pages = createProjectPages();
  try { await run(project, pages); } finally {
    await pages.close();
    await rm(project, { recursive: true, force: true });
  }
};

test("a page of the project opens with the files beside it, from a hidden work folder too", () => withProject(async (project, pages) => {
  const folder = join(project, ".scratch", "app");
  await mkdir(join(folder, "assets"), { recursive: true });
  await writeFile(join(folder, "Довідник.html"), "<!doctype html><title>Page</title><script src=\"/assets/app.js\"></script>");
  await writeFile(join(folder, "assets", "app.js"), "0123456789");
  const page = await pages.resolve(project, ".scratch/app/Довідник.html");
  assert.deepEqual(page, { root: folder, path: "Довідник.html" });
  assert.deepEqual(await pages.resolve(project, join(folder, "Довідник.html")), page, "an absolute path inside the project is the same page");

  const url = await pages.publish("chat", page);
  assert.match(url, /^http:\/\/project-[0-9a-f]{32}\.localhost:\d+\//);
  assert.deepEqual(pages.origins(), [new URL(url).origin]);
  const html = await ask(url);
  assert.equal(html.status, 200);
  assert.equal(html.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(html.headers["cross-origin-resource-policy"], "same-origin");
  const script = await ask(new URL("/assets/app.js", url).href);
  assert.equal(script.headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal(script.body, "0123456789");
  const part = await ask(new URL("/assets/app.js", url).href, { headers: { range: "bytes=2-4" } });
  assert.deepEqual([part.status, part.body, part.headers["content-range"]], [206, "234", "bytes 2-4/10"]);
  assert.equal((await ask(new URL("/assets/app.js", url).href, { headers: { range: "bytes=40-" } })).status, 416);
  assert.equal(await pages.publish("chat", page), url, "the same folder keeps its address, so page storage survives a reopen");
  assert.notEqual(new URL(await pages.publish("other chat", page)).host, new URL(url).host);
}));

test("nothing outside the page's folder, hidden below it or reached through a link is served", () => withProject(async (project, pages) => {
  await mkdir(join(project, "site", ".git"), { recursive: true });
  await writeFile(join(project, "secret.txt"), "outside");
  await writeFile(join(project, "site", "index.html"), "<p>ok</p>");
  await writeFile(join(project, "site", ".env"), "KEY=1");
  await writeFile(join(project, "site", ".git", "config"), "hidden");
  await symlink(join(project, "secret.txt"), join(project, "site", "link.txt"));
  await symlink(join(project, "site", ".env"), join(project, "site", "env.txt"));
  await symlink(project, join(project, "site", "up"));
  const url = await pages.publish("chat", await pages.resolve(project, "site/index.html"));
  assert.equal((await ask(url, { rawPath: "/" })).body, "<p>ok</p>");
  const refused = ["/../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/..%5csecret.txt", "/.env", "/%2eenv", "/.git/config",
    "/link.txt", "/env.txt", "/up/secret.txt", "/%00", "/%zz"];
  for (const rawPath of refused) {
    const answer = await ask(url, { rawPath });
    assert.equal(answer.status, 404, rawPath);
    assert.equal(answer.body, "Not found", rawPath);
  }
  assert.deepEqual(pages.missing(url, 0), refused, "the agent is told what the page did not get");
  assert.equal((await ask(url, { method: "POST" })).status, 405);
}));

test("only the exact host name is answered, and only while the chat keeps the page", () => withProject(async (project, pages) => {
  await writeFile(join(project, "index.html"), "<p>ok</p>");
  const page = await pages.resolve(project, "index.html");
  const url = await pages.publish("chat", page);
  const port = new URL(url).port;
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `project-${"0".repeat(32)}.localhost:${port}`, `evil.example:${port}`, new URL(url).hostname]) {
    await assert.rejects(ask(url, { host }), /socket hang up|ECONNRESET/, host);
  }
  const other = await pages.publish("other chat", page);
  pages.retain((owner) => owner !== "chat");
  await assert.rejects(ask(url));
  assert.equal((await ask(other)).status, 200, "another chat's page stays");
  pages.retain(() => false);
  assert.deepEqual(pages.origins(), []);
  await assert.rejects(ask(other), /ECONNREFUSED/, "no port stays open without a page");
  assert.equal((await ask(await pages.publish("chat", page))).status, 200, "and the next page opens again");
}));

test("a listener stopped while it was starting does not stay open beside the next one", (t) => withProject(async (project, pages) => {
  const started: Server[] = [];
  const listen = Server.prototype.listen;
  t.mock.method(Server.prototype, "listen", function (this: Server, ...args: unknown[]) {
    started.push(this);
    return (listen as (...all: unknown[]) => Server).apply(this, args);
  });
  await writeFile(join(project, "page.html"), "<title>Page</title>");
  const page = await pages.resolve(project, "page.html");
  const early = assert.rejects(pages.publish("closed at once", page), { code: "aborted" });
  pages.retain(() => false);
  const url = await pages.publish("chat", page);
  await early;
  assert.equal((await ask(url)).status, 200);
  assert.deepEqual(started.map((server) => server.listening), [false, true]);
}));

test("a page is taken only from the project, and a wider folder only when named", () => withProject(async (project, pages) => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), "polyth-outside-")));
  try {
    await mkdir(join(project, "app", "pages"), { recursive: true });
    await mkdir(join(project, "app", ".private"));
    await writeFile(join(outside, "page.html"), "outside");
    await writeFile(join(project, "app", "pages", "index.html"), "<img src=\"../logo.svg\">");
    await writeFile(join(project, "app", ".private", "page.html"), "private");
    await writeFile(join(project, "app", "logo.svg"), "<svg/>");
    await writeFile(join(project, "notes.json"), "{}");
    await symlink(join(outside, "page.html"), join(project, "linked.html"));
    await assert.rejects(pages.resolve(project, join(outside, "page.html")), /outside this project/);
    await assert.rejects(pages.resolve(project, "../x.html"), /No file/);
    await assert.rejects(pages.resolve(project, "linked.html"), /outside this project/);
    await assert.rejects(pages.resolve(project, "missing.html"), /No file missing\.html/);
    await assert.rejects(pages.resolve(project, "notes.json"), /must be a page/);
    await assert.rejects(pages.resolve(project, "app/pages/index.html", outside), /outside this project/);
    await assert.rejects(pages.resolve(project, "app/pages/index.html", "app/.private"), /does not contain/);
    await assert.rejects(pages.resolve(project, "app/.private/page.html", "app"), /hidden folder/);
    await assert.rejects(pages.resolve(join(project, "gone"), "index.html"), /not on the Polyth host/);

    const narrow = await pages.publish("chat", await pages.resolve(project, "app/pages/index.html"));
    assert.equal((await ask(new URL("../logo.svg", narrow).href)).status, 404);
    const wide = await pages.publish("chat", await pages.resolve(project, "app/pages/index.html", "app"));
    assert.equal(new URL(wide).pathname, "/pages/index.html");
    assert.equal((await ask(new URL("../logo.svg", wide).href)).status, 200);
    assert.notEqual(new URL(wide).host, new URL(narrow).host);
  } finally { await rm(outside, { recursive: true, force: true }); }
}));

test("a page written for Apps finds window.polyth, and any other page is served as written", () => withProject(async (project, pages) => {
  const app = "<!doctype html><html lang=\"uk\"><head><meta charset=\"utf-8\"></head><body><script>polyth.storage.getItem('a')</script></body></html>";
  await writeFile(join(project, "app.html"), app);
  await writeFile(join(project, "plain.html"), "<!doctype html><header>Polyth storage</header>");
  const served = (await ask(await pages.publish("chat", await pages.resolve(project, "app.html")))).body;
  assert.match(served, /^<!doctype html><html lang="uk"><head><script>.*window\.polyth=.*<\/script><meta charset="utf-8">/s);
  assert.equal(served.replace(/<head><script>.*?<\/script>/s, "<head>"), app);
  assert.equal((await ask(await pages.publish("chat", await pages.resolve(project, "plain.html")))).body, "<!doctype html><header>Polyth storage</header>");
}));
