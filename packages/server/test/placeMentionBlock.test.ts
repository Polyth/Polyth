// A project or a chat folder a message names, with `[@Name](polyth://project/<id>)`,
// `[@Name](polyth://folder/<projectId>/<folderId>)` or the bare link (a folder's
// copied link): the server records one `<polyth-mentioned-projects>` block with
// the live names and the chats every reader may open, and drops anything the
// author or a reader cannot open without saying so.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  folderMentionLink, folderMentionToken, placeReferences, projectMentionToken,
  type SessionFolderDto, type SessionProjection,
} from "@polyth/contracts";
import { createCanonicalSecurity } from "../src/canonicalSecurity.ts";
import { bindCanonicalSecurity } from "../src/runtimeSecurity.ts";
import { mentionedPlacesBlock } from "../src/sessionSharing.ts";

const P = "4e5ec855-28a1-4e3f-b3a3-28b86aa486e8";
const Q = "9b2f6c1e-7d34-4c58-a1e9-3f0b5d7c2a46";
const MINE = "0c1d2e3f-4a5b-4c6d-8e7f-8091a2b3c4d5";
const FOLDER = "11111111-2222-4333-8444-555555555555";
const SUB = "22222222-3333-4444-8555-666666666666";

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "polyth-place-mention-"));
  const security = createCanonicalSecurity({ dataDir: root, origin: "http://127.0.0.1:4400", localOnly: true });
  const chats: SessionProjection[] = [];
  security.control.transaction(() => {
    security.control.run("INSERT INTO organizations(id,name,slug) VALUES('org_home','Home','home')");
    security.control.run("INSERT INTO spaces(id,org_id,name,storage_identity,kind,created_at_ms,updated_at_ms) VALUES('spc_home','org_home','spc_home','spc_home','shared',1,1)");
    for (const [id, name, role] of [["usr_olia", "Olia", "owner"], ["usr_taras", "Taras", "member"]] as const) {
      security.control.run("INSERT INTO principals(id,kind,status) VALUES(?,'user','active')", id);
      security.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES(?,?,1,1)", id, name);
      security.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES('spc_home',?,?,1)", id, role);
    }
    // `P` and `Q` are open to the Space; `MINE` is Olia's alone.
    for (const [id, visibility] of [[P, "space"], [Q, "space"], [MINE, "private"]] as const) {
      security.control.run(`INSERT INTO resources(id,kind,org_id,space_id,owner_principal_id,created_by,visibility,lifecycle,created_at_ms,updated_at_ms)
        VALUES(?,'project','org_home','spc_home','usr_olia','usr_olia',?,'active',1,1)`, id, visibility);
    }
  });
  const binding = bindCanonicalSecurity(security);
  t.after(() => { binding.dispose(); security.close(); rmSync(root, { recursive: true, force: true }); });
  const chat = (id: string, title: string, projectId: string, extra: Partial<SessionProjection> = {}, visibility: "inherit" | "private" = "inherit") => {
    security.control.transaction(() => security.control.run(`INSERT INTO resources(id,kind,org_id,space_id,parent_id,owner_principal_id,created_by,visibility,lifecycle,created_at_ms,updated_at_ms)
      VALUES(?,'session','org_home','spc_home',?,'usr_olia','usr_olia',?,'active',1,1)`, id, projectId, visibility));
    const row = { id, title, projectId, spaceId: "spc_home", status: "idle", updatedAt: chats.length + 1, ...extra } as SessionProjection;
    chats.push(row);
    return row;
  };
  const names: Record<string, string> = { [P]: "Polyth", [Q]: "Shop <b>", [MINE]: "Olia only" };
  const folders: SessionFolderDto[] = [
    { id: FOLDER, projectId: Q, name: "Billing", note: "Token \"refresh\" work", position: 0, revision: 1 },
    { id: SUB, projectId: Q, parentId: FOLDER, name: "Export", position: 0, revision: 1 },
  ];
  const block = (text: string, current: SessionProjection, authorId = "usr_olia") => mentionedPlacesBlock({
    spaceId: "spc_home", current, authorId, refs: placeReferences(text),
    project: async (id) => names[id] ? { name: names[id]!, spaceId: "spc_home" } : undefined,
    folders: async (id) => folders.filter((row) => row.projectId === id),
    chats: async (id) => chats.filter((row) => row.projectId === id),
  });
  return { chat, block };
}

test("tokens and bare links are found once each, in reading order, with their whole range", () => {
  const text = `a ${projectMentionToken(P, "Old [name]")} b ${folderMentionLink(Q, FOLDER)}) c ${folderMentionToken(Q, SUB, "Sub")}`;
  const refs = placeReferences(text);
  assert.deepEqual(refs.map((ref) => ref.kind), ["project", "folder", "folder"]);
  assert.equal(text.slice(refs[0]!.from, refs[0]!.to), `[@Old name](polyth://project/${P})`, "the label cannot close the link");
  assert.equal(text.slice(refs[1]!.from, refs[1]!.to), `polyth://folder/${Q}/${FOLDER}`, "a closing bracket of prose is not the link's");
  assert.equal(refs[1]!.token, false);
  assert.deepEqual(refs[2], { kind: "folder", projectId: Q, folderId: SUB, from: refs[2]!.from, to: text.length, token: true });
  assert.deepEqual(placeReferences("polyth://session/x polyth://folder/only-one polyth://project/"), []);
  assert.equal(placeReferences(`polyth://project/${"a".repeat(5000)}`).length, 0, "an id past 80 characters is none of ours");
});

test("a project and a folder are told by live name, id, relation, note and their chats", async (t) => {
  const f = fixture(t);
  const here = f.chat("aaaaaaaa-0000-4000-8000-000000000001", "Here", P);
  f.chat("aaaaaaaa-0000-4000-8000-000000000002", "Invoice bug", Q, { folderId: FOLDER, updatedAt: 50 });
  f.chat("aaaaaaaa-0000-4000-8000-000000000003", "Loose", Q);
  f.chat("aaaaaaaa-0000-4000-8000-000000000004", "Archived", Q, { folderId: FOLDER, status: "archived" });
  const block = await f.block(`see ${projectMentionToken(P, "x")} and ${folderMentionToken(Q, SUB, "x")} and ${folderMentionLink(Q, FOLDER)}`, here);
  assert.ok(block);
  const lines = block.split("\n");
  assert.equal(lines[0], "<polyth-mentioned-projects>");
  assert.equal(lines.at(-1), "</polyth-mentioned-projects>");
  assert.match(block, new RegExp(`- project "Polyth" \\u2014 projectId ${P} \\u2014 this chat's own project \\u2014 no chats`), "the chat itself is not listed");
  assert.match(block, new RegExp(`- folder "Billing / Export" \\u2014 folderId ${SUB} \\u2014 in project "Shop b", another project \\(projectId ${Q}\\) \\u2014 no chats`));
  assert.match(block, new RegExp(`- folder "Billing" \\u2014 folderId ${FOLDER} \\u2014 .* \\u2014 note "Token refresh work" \\u2014 1 chat: "Invoice bug" \\(session aaaaaaaa-0000-4000-8000-000000000002\\)`));
  assert.doesNotMatch(block, /Archived|Loose|polyth_folders/, "archived and unfiled chats stay out; the folder tool reaches this project only");
  assert.match(block, /add its "projectId" to parameters/);
});

test("what a reader cannot open, a forged folder and an unknown project leave no trace", async (t) => {
  const f = fixture(t);
  const here = f.chat("aaaaaaaa-0000-4000-8000-000000000001", "Here", P);
  const forged = `${folderMentionLink(P, FOLDER)} ${projectMentionToken("nope", "Ghost")} ${folderMentionLink(Q, "33333333-3333-4333-8333-333333333333")}`;
  assert.equal(await f.block(forged, here), undefined, "a folder of another project under this one, no such project, no such folder");
  // Olia's private project is hers alone: in a chat Taras reads it is never named.
  assert.equal(await f.block(projectMentionToken(MINE, "x"), here), undefined);
  // A private chat in a folder is not listed in a chat others read.
  f.chat("aaaaaaaa-0000-4000-8000-000000000005", "Secret", Q, { folderId: FOLDER }, "private");
  const block = await f.block(folderMentionToken(Q, FOLDER, "x"), here);
  assert.ok(block && !block.includes("Secret"));
});

test("in a folder of this chat's project the block says how to search it", async (t) => {
  const f = fixture(t);
  const here = f.chat("aaaaaaaa-0000-4000-8000-000000000001", "Here", Q);
  const block = await f.block(folderMentionToken(Q, FOLDER, "x"), here);
  assert.match(block ?? "", /in this chat's project/);
  assert.match(block ?? "", /polyth_folders \{"action":"search","folderId":"<id>","query":"<words>"\}/);
  assert.doesNotMatch(block ?? "", /another project/);
});
