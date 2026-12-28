# ADR: host-rendered conversation for packages (`conversation.View`)

Status: accepted. Date: 2026-12-18.

Sources: `packages/web-sdk/src/index.ts` (`conversation.View`,
`ConversationViewProps`), `apps/web/src/components/ConversationView.tsx`,
`apps/web/src/backgroundSessionFeed.ts`, `apps/web/src/timelineSession.ts`.

## Problem

A package surface (a coach tab, a task panel) sometimes needs a real Polyth
conversation inline, not a jump to the chat. Letting each package render its own
transcript would create parallel chat implementations that drift from tool
cards, approvals, markdown, motion and density settings.

## Decision

The host exposes an optional `host.conversation.View` component. It renders the
host's own `Timeline` for one session and a lean composer, filling its container;
the package owns height and any sheet. Nothing in it is package-specific.

- **Same transcript, no fork.** It is the split view's companion path: a
  `TimelineSessionProvider` scope plus `useBackgroundSessionFeed` (extracted from
  `SessionSplitView`, which now uses it too). It never makes its session active,
  so it can be mounted while the chat shows the same session; the socket still
  follows only the active chat and the view polls the suffix like the companion.
  The scope is `companion`: rows that would act on the active chat stay inert.
- **Access rule = `openSession`.** Reads go through the same session endpoints.
  A session that does not exist and one the reader may not read both fail the read
  and render one neutral empty state, indistinguishable from each other, without a
  composer. A reader below `collaborate` access, or an archived session, gets the
  transcript without a composer.
- **`send` override.** Without `send`, submit goes through the host's
  `sendToConversation` (canonical send path, queue and delivery rules). With
  `send({ text, clientId })`, the package owns delivery: it may add hidden context
  and call its own server route. Either way the message leaves the field and
  stands in the transcript at once, moving as it does in the chat, until its
  recorded turn takes the place; the package must therefore record the user's
  turn canonically. A rejected send takes the message back into the field and
  shows the host error toast. A message to a working agent goes to that chat's
  queue, which this view does not show: it appears once it is admitted.
- **Selection.** Words selected in it have Quote and Copy, and Quote goes into the
  view's own field; a reader who cannot write there has no Quote. New chat and the
  package actions are not offered: they are about the active chat.
- **`moment` is the host's own.** The component can open at one message with words
  in it lit (`conversationMoment.ts`); it reads older pages until that message is
  there. Only `packages/standing-chat` uses it, so it is not in
  `ConversationViewProps` until a package outside this repository needs it.
- **Teardown.** Unmounting stops the feed timer and the session-cache pin and
  ignores late replies.

## Limit and why

The chat `Composer` is a singleton bound to the active session (draft, attachment
and insert/focus/dictation buses). Scoping it to a second session would be a
rewrite of the central chat component, so the view's composer is deliberately
lean: text and send only, no model picker, slash commands or attachments. It is
the chat composer's card all the same (`LeanComposer.tsx`, also handed to
packages as `ui.components.Composer`), so it looks like the chat's in every theme. Moving
those into a session-scoped composer is a separate change; this seam's contract
does not need to change for it.

A thread of this repository that keeps its own words can have the look and the
hand of the chat's composer without being the active chat: `ThreadComposer.tsx`
is built from the chat's own parts under its own class names (the card, the line
of the model, the growing field, the Add menu, the phone's resting row, Send and
Stop), so what shapes one shapes both. An agent's conversation has it. It leaves
out what is about the active chat: its queue, modes, shell, `/`, `@` and `#`,
prompt history, context gauge and the package buttons on its rail. `LeanComposer`
and `ThreadComposer` share one set of rules for the words (`threadWords.ts`).

## Standing conversations

A standing conversation is one counterpart that does not end: a coach, an agent,
a diary. The person comes back to what was said for months. An ordinary chat
begins with a task and holds one session; many sit side by side. A standing
conversation is read along time (days, weeks, months, years), across any number
of chats and the owner's own records, and found by day, words or kind of entry.

`@polyth/standing-chat` is the shared base. It owns:

- the stream over days and the folded past, today and the reader's place;
- reading and searching words, records and matters together;
- `StandingBook` reads, `standingRoutes` owner routes, and the `Standing` canvas
  with its pieces and kinds;
- the record, search and result wire shapes (`@polyth/contracts/standing`).

The owner owns the counterpart: who it is, its mark and words, and its kinds of
entries and results; where its chats, records, matter records and seen mark
live (the base stores nothing); sending words, creating a matter's chat, its
tools and its rights. A variant chooses kinds and views, not margins or a second
transcript.

Three ways to a counterpart of one's own:

1. Without code: an agent in the package Agents. Each has its own standing
   conversation, matters, results, reminders and search.
2. In this repository: a package on `@polyth/standing-chat` (server
   `standingRoutes` with a `StandingBook`; browser `createStandingStream` +
   `Standing`), with its own entries, pieces and kinds of results.
   `personal-coach` and `agents` do this.
3. A package that a person installs themselves cannot use the base. Its
   interface is kept apart from the app on purpose: no `@polyth/*` at run time
   and server entries imported as they are
   (`.agents/skills/polyth-packages/package-structure.md`). Its browser half is
   RemoteUI or modules confined to its install directory. We do not weaken
   that boundary.

What was refused: letting installed packages import `@polyth/standing-chat` or
any workspace package, or bundling the base into them. That would widen the
package boundary and its build and resolver rules for one feature. If an
installed package ever needs a standing conversation, the way is a host part
`host.conversation.Standing`, with the host owning the render and a server
service where one is needed, not an allowed import.

### An agent's page is a messenger

An agent's conversation was first drawn as a report: a card per run with checks,
counters and buttons. It read as a planner, not as somebody one talks to. It is
now the same stream with `bubbles`: words on two sides, a day as one quiet word,
everything else about a run behind the dots. A long press selects words, as in
every chat.

The steps of a run stay out of that stream and are one press away: the run's own
chat opens in a window over the conversation, by `ConversationView`. Leading to
the chat instead was refused as the only way, because the person lost their place
in the talk each time they looked how something was done.

What the agent asks stands where it was said, as its message, with the answers on
the person's side. Nothing docks above the field, so the newest thing on the page
is always the last thing said.

The field is the chat's composer, with the agent's saved model, harness and
effort over the words. It began as one plain line and that choice was an option;
the person met two composers in one product, and the plain one squeezed a long
message between its buttons. Now it is the other way round: a plain field is what
an agent's settings may ask for (`simpleComposer`, under Model). An agent kept in
a repository has the chat's composer without that line, because its route is
written in its file.

A letter is changed in two ways that are never mixed: words for the agent
("Change", which aims the field at that letter and leaves no message behind) and
the person's own hand (the pencil). Both make a version. What would leave is only
what the person had before them: every change needs a new press, words typed in
the field never send anything, and a restart or a timeout sends nothing. The
text of a letter is kept in memory only, so after a reload a sent one shows whom,
about what and when. Keeping the text in the journal was refused: it would copy
other people's correspondence into a second store.
