# Team tasks

`@polyth/team-tasks` (package id `team-tasks`) turns messages of a conversation
between people into a task: who builds it, who reviews it and which stage it is
at (Brief, Plan, Build, Review, Release, Done). The builder starts it as their
own agent chat. In this step stages are moved by hand.

One removable folder: tasks live in `tasks.json` in the package's own directory
of each Space.

| Surface | Seam |
| --- | --- |
| **Make task** while choosing conversation messages | `host.conversation.registerSelectionAction` |
| **New task** dialog | `app.layers` |
| Task block in the conversation | `session.timeline.event` (`team-task/created`) |
| **Start** | `host.conversation.openConversationStart` |
| Task block in place of its title message and the "started a session" link | `meta.covers` on that contribution (`TimelineEventCovers`) |
| `Task · <Stage>` beside the task chat's title; under it on the phone | `session.header.status`, `meta: { form: "words" }` |
| Stage word on the navigator row | `session.list.badges` |

Server rules: [Spaces and tenancy §14.10](../../docs/architecture/spaces-and-tenancy.md).
Interface contract: [UI, Team tasks in a chat](../../docs/dev/ui.md).
