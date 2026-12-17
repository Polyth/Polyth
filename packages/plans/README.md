# Plans

Checklists and working plans a person keeps beside their chats. The person and
the agents in that project check them off together. This package is removable
and ships as a beta, off by default (Settings → Packages).

This is separate from `packages/todos`. Todos is the agent's own task list for one
turn: the agent rewrites it whole (`task/snapshot`). A plan belongs to the person.
Agents may change it only through the rules below, and only a person closes or
deletes one.

## Model (`src/model.ts`, browser-safe)

- **Plan.** A plan has these properties:
  - `projectId`.
  - `sessionId`: `null` for a project plan, otherwise one chat's plan. A chat
    plan can later be moved into the project.
  - `title`.
  - `status`: `open` or `closed`. Closed plans are the History. They can be
    reopened or copied as a fresh open plan.
  - `items`: the plan's steps.
- **Item (step).** An item has text and a `done` flag, plus optional parts:
  - `note`.
  - `fields`: name → value pairs.
  - `files`: paths.
  - `children`: steps of its own.
  - `chats`: chats started from it.
  - `doneBy`: `user` or `agent`. The UI draws an agent's check as an outline.
  - `removed`: an agent's soft removal.
- **Nesting.** Nesting goes up to `PLAN_DEPTH_MAX` levels. Two levels (stages →
  steps) are the common case. The List view drills into deeper levels with a
  breadcrumb.
- **Changes.** Every change is a `PlanOp`, applied all-or-nothing by
  `applyOps`.
- **Agent limits.** Agents cannot `restore`, `purge` or `link`. An agent's
  `remove` only marks the item, until a person restores it or confirms the
  removal.
- **Progress.** Progress counts leaf steps. `nextStep` is the Focus view's
  current step.

## Server (`src/serverEntry.ts`)

- **Storage.** One JSON file per project:
  `spaceStorage(space).packageDir("plans")/projects/<projectId>.json`. Writes
  are atomic and serialized per project in-process. At most `PLAN_HISTORY_MAX`
  closed plans are kept.
- **Routes** (`src/routes.ts`, under `/api/plans`). Endpoints:
  - `GET ?projectId&sessionId[&since]`.
  - `POST /api/plans` creates a plan.
  - `POST /:planId/{ops,close,reopen,to-project,duplicate}`.
  - `DELETE /:planId`.
  - `POST /link` is the fallback for the chat-start step.
- **Route access.** Space and person come only from `rc.space`:
  - `projects.get` validates the project.
  - A chat plan is visible only when `sessions.snapshot` grants the caller view
    of that chat, so another person's private chat answers not-found.
  - Paired devices reach the routes with `coreSessionsRead` for reads and
    `coreSessionsControl` for changes.
- **Agent tool `polyth_plans`** (`src/agentTool.ts`, auto-approved). Its actions
  are `list`, `read`, `create` and `update`. It sees the calling chat's
  project plans and that chat's own plan, never another chat's plan. It has no
  close or delete.
- **Turn context** (`src/turnContext.ts`, `TURN_CONTEXT`). It adds at most one
  `<polyth-plans>` block of up to 600 characters per turn:
  - A chat started from a step is told that step and its stage.
  - Any other chat gets up to three open plans, one line each.
  - Plan text is escaped.
- **Start step** `plans.item-link` (`SESSION_START_STEPS`). "Start chat" on a step
  opens a new chat with an unsent draft. When it is sent, the server links the
  chat to the step. A missing plan or step never fails the start.

## Web (`widgets/`)

- **Floating card** (`PlansLayer.tsx`, slot `app.layers`):
  - Drag it by the header.
  - Resize it from the corner, or with the keyboard on the corner handle.
  - Dropped near an edge, it pins to the nearest corner and keeps that distance
    when the window resizes.
  - Double-clicking the header restores the default place.
- **Rail launcher.** The `plans` command launcher shows and hides the card. On a
  phone it opens and closes the sheet instead.
- **Views** (`PlansPanel.tsx`):
  - Focus (default) shows the current step large, with Done (and Undo), Start
    chat and the next steps.
  - List (`ListView.tsx`) shows the whole plan: stages, steps that open in place,
    a drill-in breadcrumb, and a review of steps agents removed.
  - The plan title opens the switcher (`Switcher.tsx`): open plans, History and
    New plan.
- **Phone.** A thin pill above the composer (`session.composer.before`) opens a
  bottom sheet: Focus at half height, List at full height.
- **UI state.** Shown, geometry, view, chosen plan per chat and collapsed stages
  are presentation preferences kept in `localStorage` (`polyth.plans.ui.v1`).
  They are never stored in session history.
- **Freshness.** Data refreshes on a 5 s timer while a view is mounted, when the
  window regains focus, and at once when a `polyth_plans` tool result lands.

## Tests

`node scripts/run-tests.mjs packages/plans/test/*.test.ts`
