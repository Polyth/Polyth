# Session folders

Session folders (`@polyth/session-folders`, package id `session-folders`) file a
project's chats into named, nested folders drawn as collapsible containers at
the top of that project's session list. A folder can hold a short description
("Token refresh work") that agents read beside its name.

The package is one removable folder. The host never names it; it reaches the UI
only through generic seams and its data lives under its own id. Folder data
itself is owned by the canonical session store (`SessionFolderDto`), so folders
survive the package being disabled and are readable from every harness.

## Where folders show

| Surface | Seam | What it does |
| --- | --- | --- |
| Session lists | `host.sessions.registerContainers` | One container per folder in tree order (parents before children, siblings by position); the host draws the headings, rows, counts, collapse state and drag targets (a row dropped on a folder's heading or its rows) and files a dropped chat through `drop`. `folderIdOf` tells the host a container is the folder of the same id, so its heading drags onto the composer as a mention of the folder. A pinned chat filed in a folder is listed in it, on top. |
| Project row | `sidebar.project.create` | A compact **New folder** button on the desktop row; on the phone a **New folder** entry at the top of the project's ⋯ menu. Either starts naming a folder and opens the project's list so the row is in view. |
| Project list | `sidebar.project.leading` | While a folder is being named, one inline row: folder glyph, name field, Enter to create, Escape or an empty blur to cancel, a server error (a duplicate name) underneath, and “in «Parent»” for a subfolder. Nothing otherwise. |
| Folder heading | `sidebar.container.actions` | **New chat in «Name»** (starts a chat filed in the folder, with `ConversationSeed.folderId`) and a ⋯ menu: Rename, New subfolder, Description…, Copy link (`polyth://folder/<projectId>/<folderId>`), Delete. A right-click or the context-menu key on the heading opens the same menu (`menuRequest`). |
| Chat row menu | `sidebar.session.move` | **Folder…** in the menu's **Move to** list opens the picker with the chat's current folder marked; after a move the folder opens (`host.sessions.revealContainer`). |
| Selection bar menu | `sidebar.sessions.bulk.actions` | **Move to folder…** for every selected chat; the result is announced through the slot's `report` and ends the selection with `done`. |
| Folder picker | `app.layers` | The indented folder tree, **No folder**, and **New folder…** inline at the bottom without leaving the dialog. |
| Rename / description / delete dialogs | `app.layers` | Small dialogs over the shell; Delete says where the chats go: “Chats in it move to «Parent»” or “Chats in it stay in the project without a folder”. |

Every string is translated in `src/i18n` for all 12 catalogue locales
(`uk, en, de, fr, pl, pt-BR, it, es, zh-CN, bg, ar, pt`), merged by
`npm run i18n:generate`.

## Data

`widgets/client.ts` keeps the browser's copy of the folders: read once per
project when a list first asks, deduplicated while in flight, re-read after this
package's own writes, when the window comes back and every 60 s for the loaded
projects. A refused write (a duplicate name is a `conflict`) or a failed load is
kept per project, and the dialog or inline row that caused it shows the
person the message.

Core routes only, through the shared transport:

- `GET /api/folders?projectId=` — a project's folders.
- `POST /api/folders` `{projectId, name, parentId?}`.
- `PATCH /api/folders/:id` `{name?, parentId?, position?, note?, revision}`.
- `DELETE /api/folders/:id` — the server first moves the folder's chats to its
  parent, so no chat keeps a dangling folder id.
- `PATCH /api/sessions/:id/organize` `{folderId: string | null}` — one call per
  moved chat; a partial failure is reported per session id and code. Each chat
  whose write succeeds is filed in the host's rows (`host.sessions.upsert`) at
  once, as the host's own pin/rename/archive do, so the lists never wait on the
  server's echo over the socket (a phone's socket can sit silent after the app
  was in the background, which left a moved chat where it was).

## Tests

`node scripts/run-tests.mjs packages/session-folders/test/containers.test.ts` —
tree order, unknown parents at the top, `containerOf`, drop filing chats (route
and host rows), and a project with no folders drawing nothing.
`packages/session-folders/test/client.test.ts` covers the cache and a move
filing the host's rows without the socket's echo.
