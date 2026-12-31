# Standing conversations

`@polyth/standing-chat` is the shared base for a conversation that never ends:
one counterpart, one stream, time as its only axis. The coach and every agent
stand on it; a new counterpart needs a mark, a few entries and a server book.

Use it when the person talks with **someone** for months and comes back to what
was said. Use an ordinary chat when they work on **something** that will be
finished.

| | Ordinary chat | Standing conversation |
| --- | --- | --- |
| Begins | with a task, many side by side | once |
| Axis | turns | days, weeks, months, years, folded to one line each |
| Underneath | one session | any number of sessions and the owner's own records |
| Found by | the chat's title | day, words, kind of entry, across the whole history |
| Shows | the work: tools, steps, files | words, and what came of them |

## Make a variant

A diary is a counterpart with its own entries, one kind of record and one kind
of result. In order: keep its records and matters, open a `StandingBook` and
mount `standingRoutes` on the server; give the browser a `StandingStream` from
`standingSource` and draw its kinds and results with `Standing`.

Server (`@polyth/standing-chat/server`):

```ts
import type { JsonObject, RouteHandler } from "@polyth/contracts";
import { openMatters, standingRoutes, type ResultKind, type StandingBook, type StandingRecord } from "@polyth/standing-chat/server";

const mood: ResultKind = {
  kind: "mood",
  check: (value: JsonObject) => ({ value: String(value.value ?? "") }),
  words: (value: JsonObject) => `Настрій: ${String(value.value ?? "")}`,
};
const diary: StandingRecord[] = []; // the owner's records: kind "you" and "mood"
const store = openMatters("/path/to/diary/matters.json");
const chats = new Map<string, { id: string }>(); // the owner's chats

const book: StandingBook = {
  timeZone: "Europe/Kyiv",
  sessions: [], // none when the diary has no chat
  records: ({ from, to }) => diary.filter((one) => one.at >= from && one.at < to),
  recordsSince: diary[0]?.at ?? null,
  matters: {
    ...store,
    kinds: [mood],
    start: async (input) => {
      const id = `matter-${store.list().length + 1}`;
      chats.set(id, { id }); // your chat route creates the chat; this records it (see Matters)
      return store.add({ sessionId: id, title: input.title ?? "Запис", asked: input.text, at: Date.now() });
    },
  },
};
// `host` is what your server entry's activate(host) receives.
export const routes: RouteHandler = standingRoutes({
  prefix: "/api/diary/standing",
  open: async () => book,
  sessions: (request) => host.forSpace(request.space).sessions,
});
```

Browser (`@polyth/standing-chat/widgets`):

```tsx
import { createElement } from "react";
import { Standing, createStandingStream, standingSource, useStandingTalk,
  type ResultView, type ResultViewProps, type StandingEntryProps, type StandingKindView, type StandingRequest } from "@polyth/standing-chat/widgets";
const request: StandingRequest = (path, init) => fetch(path, init ? { method: init.method ?? "GET", headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) } : undefined).then((one) => one.json());
const stream = createStandingStream(standingSource(request, "/api/diary/standing", {}, { matters: true }));
const mark = ({ working }: { working: boolean }) => createElement("span", { "aria-hidden": true }, working ? "…" : "•");
function MoodEntry({ entry }: StandingEntryProps) { return <p>{entry.text}</p>; }
function MoodResult({ value }: ResultViewProps) { return <p>{String(value.value)}</p>; }
const kinds: Record<string, StandingKindView> = { mood: { view: MoodEntry, name: "Настрій" } };
const results: readonly ResultView[] = [{ kind: "mood", View: MoodResult, peek: (value) => String(value.value) }];
export function Diary({ sessionId }: { sessionId: string | null }) {
  const talk = useStandingTalk(stream, sessionId);
  return <Standing stream={stream} talk={talk} kind="diary" who={{ name: "Щоденник", you: "Ти", mark }} kinds={kinds} thinking="Думаю" placeholder="Напиши в щоденник…" send={(text, id) => request("/api/diary/send", { method: "POST", body: { text, id } })} history={{ chips: [{ id: "mood", label: "Настрій", kinds: ["mood"] }] }} matters={{ open: () => undefined, results }} />;
}
```

## What it gives

- **Stream.** Today is open, the past is folded: these two weeks by day, then by
  week, month and year. Older months are read quietly. A part folds and unfolds
  in place, and the line under the finger stays under it.
- **Reader's place.** Opens at the newest, whatever was read by then: at the end,
  or at the start of a today that fits, with the last past line above it. Where
  the news begins is marked above. Another view of the page leads back to where
  the reader was; leaving the page does not. Follows an answer until its first
  line reaches the date and never pulls a reader who has scrolled up. While the
  end is out of view, the button of every chat leads there and says how much
  came meanwhile.
- **History.** Calendar, filters by kind, what is worth reading again, and a
  search that knows word forms, near misses and named times («коліно в
  листопаді»). A result opens in the stream, with the way back and to its
  neighbours.
- **Talk.** Sending, not sent, waiting for the network, queued, live answer,
  stop, failure with its reason, the host's permission and question cards.
- **Everything around it.** Message actions, quoting a selection, drafts,
  keyboard, screen reader, reduced motion, right to left, twelve languages.

## Server half (`@polyth/standing-chat/server`)

The owner opens a *book* for a request and mounts four routes. Nothing is
stored by the base: words are read from the sessions, records from the owner.

```ts
import { standingRoutes } from "@polyth/standing-chat/server";

standingRoutes({
  prefix: "/api/journal/standing",
  sessions: (request) => host.forSpace(request.space).sessions,
  open: async (request) => {
    const store = await journalOf(request); // null when it is not this person's
    return store && {
      timeZone: store.timeZone,
      sessions: store.sessionIds,           // only what the reader may open
      recordsSince: store.firstRecordAt,
      records: ({ from, to }) => store.records(from, to),
      facts: ({ days }) => store.lines(days), // { days: { [day]: { gist } }, spans: { "week:<Monday>": …, "month:YYYY-MM": … } }
      seen: { at: () => store.seenAt, set: (at) => store.markSeen(at) },
    };
  },
});
```

- `seen.set` comes once from each opened page and whenever more was read, also
  when the mark is there already: make it safe to repeat, and move there whatever
  else counts the unread words of these chats (`sessions.markRead`).
- A record is an entry: a stable `id`, a `kind`, `at`, and what its view needs in
  `text` or `data`. `words` is what a search reads in it; it never reaches the
  browser. Kinds `you` and `them` are words: an owner may keep some itself.
- `said: { sessionId, seq }` names the message a record was taken from: it then
  stands under the answer to that message.
- `gist` says what made a day, a week or a month different. Leave it out when
  nothing did: the person's own first words stand there instead.
- Pass the browser's submission id to `sessions.send` as `clientOperationId` (or
  return it as `clientId` of an owner's own `you`), so sent words are not shown
  twice.
- `records` and `facts` are asked for whole months: answer them with one indexed
  query, not one per day.

## Browser half (`@polyth/standing-chat/widgets`)

```tsx
const stream = createStandingStream(standingSource(request, "/api/journal/standing"));

function Journal({ sessionId }: { sessionId: string | null }) {
  const talk = useStandingTalk(stream, sessionId);
  return (
    <Standing
      stream={stream} talk={talk} kind="journal"
      who={{ name: "Щоденник", you: "Ти", mark: JournalMark }}
      thinking="Думаю над відповіддю" placeholder="Напиши в щоденник…"
      status="Читає щовечора о дев’ятій"
      send={(text, id) => sendMessage(text, id)}
      kinds={{ mood: { view: Mood, name: "Настрій" } }}
      history={{ chips: [{ id: "mood", label: "Настрій", kinds: ["mood"] }] }}
    />
  );
}
```

Keep the stream outside the component (one per counterpart): it holds what was
read and the draft between visits, and with `keep: "<name>"` the draft past a
reload too. `StandingProps` in
[`widgets/types.ts`](widgets/types.ts) documents every option. The ones that
shape a variant:

| Option | For |
| --- | --- |
| `kinds` | A view for each kind of the owner's records, and how it stands among the others: `stands` (`part`, `turn`, `apart`), `ownTime`, `gathers`, `quiet` |
| `today(entries)` | Open matters that belong to today: put them among the entries, or take out what they replace |
| `awaits` | The entry the page still waits for; told over the field once it has left the view. With `day` it may stand in an earlier day. With `inStatus` the `status` speaks of it: a press on the status leads there, and these words stand for it where the head is narrow. `id` is an entry's, or any `data-holds` inside one |
| `views` | Other pages of the same counterpart; the first one is the conversation. With an `icon` for each they stand in the name's own line. `more` names the one behind the three dots (see [Behind the three dots](#behind-the-three-dots)) |
| `surfaces` | Sheets and popovers of the owner: they may speak to the conversation but have no place in it |
| `files`, `maxLength` | The field takes files (picked, pasted or dropped on the page); how long the words may be |
| `field` | More ways for the words to go: `menu` behind the plus, `chip` for the one chosen, `take` to deliver them that way. `aside` in its answer sends words about one thing on the page that are not said in the conversation; when they do not arrive they return to the field |
| `bubbles`, `remember` | Both sides speak in bubbles (see [In bubbles](#in-bubbles)); the name under which the device keeps which days are folded |
| `details(entry)` | All about one entry: a sheet on a phone, beside the message on a wide screen, by the dots in the line under it or the second button. A long press selects words, with the actions of a selection near the finger. Its actions stand first, each with its name; one with `pressed` is left out while the line under the message shows it. What is returned here stands under them, so do not repeat what the message shows |
| `chats` | The chat behind an entry: `of(entry)` names it, or nothing; `open(sessionId)` opens it as an ordinary one. With it a message can be opened up into its whole chat (see [The whole chat](#the-whole-chat)) |
| `cards`, `side`, `over` | Cards above the field, a third column, the whole page for a while; `onOverBack` closes the last, also by the device's own Back |
| `target` | Bring the reader to a day or an entry, with a way back |
| `matters.show` | Bring the reader to the page of a matter (`{ id }`, a new object goes again) or to the `"list"`; a closed or missing one opens the conversation |

A view gets `{ entry, past, settled, opens, writing }`: `past` when its day is
over (nothing is asked any more), `settled` when the person has spoken since
(small actions wait behind a tap). `useStanding()` gives it the canvas: `say`,
`compose`, `jump`, `openHistory`, `hold(element)` before something above or under
it changes height, `labels` for dates.

A chat behind the stream is heard through `useStandingTalk`. An owner without one
chat (an agent whose every run has its own) returns the same `StandingTalk` from
what it knows. After something is written down outside the talk call
`stream.refresh()`, or `stream.refresh(day)` for an earlier day.

### Pieces

Compose these before drawing anything new; that is what makes variants one hand.

| Piece | Meaning |
| --- | --- |
| `StandingSaid`, `StandingYou` | Words of either side; `lead` sets the first sentence larger |
| `StandingRecord` | Something set down: icon, words, quiet actions. `row` for a line of a list |
| `StandingOffer` | One thing to decide or to start; answered, it keeps its words and place |
| `StandingReplies` | The person's unsaid words, under a question; inside its `StandingTurn`, the bubble's buttons |
| `StandingFolds` > `li` > `StandingFold` | Lines that open in place; `whole` is a line the variant draws itself |
| `StandingGo` | A line like them that leads elsewhere |
| `StandingTopic` | A part of a page: its name, what it comes to (`gist`), what it holds |
| `StandingAct`, `StandingLink` | An action in words; words that lead somewhere |
| `StandingMishap`, `StandingWait` | What went wrong, where it did; words on their way |
| `StandingTurn`, `StandingLong` | One message of the counterpart as a bubble with its line under it; a long one folded to its beginning |
| `StandingUnder`, `StandingIcon` | The line under a bubble: a state in words, an action as an icon with a name |
| `StandingWhole` | The sign that opens the chat behind an entry, for a line an owner draws itself; nothing where `chats` names none |
| `useEntryPress` | The second button and the keyboard's menu key, as `details` opens by them, and the tap that shows the line under it |

A page that tells of a chat in its own words reads it with `useChatLog(sessionId)`
(its messages, permissions and how far the reading is). `permissionWords` says
what a permission would do, `quickAsk` returns a question a press can answer,
and `StandingForm` is the chat's own form for the rest. A package of
this repository takes these from here, never from the web app's private files.

### In bubbles

`bubbles` is the look of a messenger (`widgets/messenger.css`):

- The stream and the field are as wide as Settings → Chat → Width says, and the
  counterpart's message takes all of it, a short one too; the person's own takes
  at most 85%. Without `bubbles` the column keeps its reading measure of 42rem.
- A day is one quiet word between messages. A press folds it to a line; the
  device remembers which are folded.
- The counterpart's message is a bubble, its line under it: time and state in
  words, actions as icons. On the newest message they stand; on the others they
  come with the pointer or a tap.
- What the counterpart asks is a bubble of its own with the answers in it, so a
  press agrees to what stands right above it, never to a whole message.
- Words selected by touch get the strip of icons every chat has, and by a mouse
  its toolbar: quote, copy, share where the device can, and the whole chat.
- Under 45rem (`data-islands`) the head floats over the stream as two glass
  islands, in the place of every chat's islands on a phone. They hold signs
  alone: the name is kept for a screen reader and the status is not drawn,
  because the mark and the stream already tell both. No connection, and the
  name of a view opened from a menu, are said nowhere else, so they stay.
  `--standing-over` is what the islands cover. Whatever scrolls under them takes
  it as padding and as scroll padding, which `scroll.ts` reads (`coveredTop`).
- The open view is a light under its sign. `--standing-at` (0 for the first)
  places it; a swipe moves it with the pages (`marker` of `useSidePage`), and
  with `more` it goes on to the three dots.
- Icons have two sizes and one ink: 20 px in the head, the field and in sheets,
  16 px in and under messages, both `--text-dim`. Only an answer to the
  counterpart is words, and only one of them on the page carries the accent.
- A run of messages by one side stands closer than a change of sides. Distances
  still come from `src/rhythm.ts`.

### The whole chat

A message says what came of the work; the chat behind it holds every step. With
`chats` a sign in the line under the message, and one among the actions of a
selection, opens that chat in a window over the conversation (`widgets/Peek.tsx`).

- The window grows out of the sign that was pressed and goes back into it. The
  chat is read meanwhile and drawn once the window stands still. Without motion
  it is simply there.
- It is the host's own transcript and field (`ConversationView`), standing at the
  message it was opened from, with the selected words lit. What is written or
  quoted there goes to that chat, not to the page.
- Close, Escape, a press beside it and the device's own Back put it away. Its
  second sign opens the same chat as an ordinary one, and Back from there leads
  to the page.

### Behind the three dots

By default the three dots open a menu (`menu` and the `tucked` views). With
`views.more` they open one page instead, and the other `tucked` views are pages
under it, each opened by a control of the owner with `data-leads="<view id>"`.

- On a narrow page it stands in place of the open view; where there is room it is
  a third column, and the conversation or the view beside it stays. `render(id,
  beside)` is told which.
- The three dots close it again, to the view it was opened from. A page under it
  has its name and Back in its first line. Escape and the device's own Back take
  the same steps.
- The keyboard's place goes with the page: to Back on a page under it, then to
  the control that opened it, then to the three dots.
- `marked` on any `tucked` view puts a dot on the three dots.
- History and a matter's page cover the column; the three dots bring it back.

## Matters

A matter is a chat of its own that branched off the conversation: it works, asks
and ends by itself, and the conversation keeps one living line about it. Nothing
about the chat is copied: a record holds its name, where it began and what it
last said about itself, and whose move it is comes from the chat (`turnOf` in
`src/turn.ts`, the same on both sides).

Server:

- `openMatters(file)` keeps the records. The file belongs to one conversation and
  lies in the owner's own folder of the Space.
- `matters: { ...openMatters(file), start }` in the `StandingBook` gives the
  routes, the entries and the search. `start` makes the chat with the owner's
  own route, profile and rights; its purpose is `matterPurpose(owner)`.
- `sessions` of `standingRoutes` then also needs `snapshot`: each chat is read
  with the reader's own rights, and one they may not open is not there at all.
- `matterTools(options)` makes `<owner>_matter_start`, `<owner>_matter_say` and
  `<owner>_matter_result`.
  A matter cannot begin another one and can speak only about itself.
- Claim the purpose with `claimListing` and count its questions and permissions
  in the owner's project status, or nobody hears of them.

Browser:

- `standingSource(request, prefix, params, { matters: true })` and
  `matters={{ open }}` on `Standing` are all it takes: the ring round the mark,
  the way from the name to the list, the lines and the answers in place come
  with it. `title` and `informal` are the owner's words. Without `matters` nothing
  of it is drawn.
- `stream.startMatter(text, from?)` begins one for the person.
- While one reads up, the field is folded to its name and the microphone. It is
  the same field, so a draft, a file or a chosen way keeps it open.
- A need is fed only while it is open and on the screen.
- An answered row of the list keeps its place for 1.5 s, or until the mouse
  leaves it, and then travels. What moves goes through `matters/motion.ts`.
- The matter says what it waits for with `said`. `waiting` is for other people:
  nobody but the person sees their answer come, so the page asks for it («Мені
  відповіли») and promises nothing. `planned` is an agreed moment and needs
  `until`: up to an hour past it the state is `planned` (the person may be late
  or there right now), then `after`, "How did it go?".
  The answer, and "I am running late" on the day itself, go to the matter as
  words of the person, shown whole before the press.
- `planned` reminds of nothing by itself. `after` follows the rule of two
  reminders, the first an hour after the end: `until` and the `minutes` of the
  newest `visit`.
- The line itself changes. Never write a second entry about the same thing.

### What a matter brought

A result is data, never a page: a kind, a value that its kind checks, and one
sentence. Every change is a new version beside the record, with who made it and
the words that asked for it; the last 30 are kept, 128 KB each.

- Kinds of the base (`src/resultKinds.ts`): `document`, `letter`, `options`,
  `table`, `picture`, `visit`, `nothing`. Only `http` and `https` links pass.
- An image of a `picture` has a `url` or a `path`: a file of the project. The tool
  looks at it once (inside the project, a picture by its content) and keeps a seal
  of it, so a file that an earlier version shows is not drawn over unseen. The
  page shows it through `/api/files/raw` with the reader's own rights.
- A `visit` is one place at one time. `at` is a day or an hour as the clock at the
  place shows it, and is never converted; `timeZone` is named only when it is
  another one than the person's. Without `booked` the page says that the hour may
  be taken, and its button asks the matter to book. The address leaves for the
  map only when the person presses the way there; the number is digits and a
  leading plus, and on a desktop it is copied instead of called.
- What is ticked under "Take with you" is a memo of the person on this device
  (`widgets/matters/ticks.ts`). Ticks do not travel between devices, are no
  version and no message, and go when the matter ends.
- An owner adds a kind in two halves: `kinds: [{ kind, check, words }]` for the
  server and its tools, `matters={{ open, results: [{ kind, View, peek }] }}` for
  the page. What no view knows is read as a document.
- `<owner>_matter_result { kind, value, sentence }` works only from the matter's
  own chat. When the person corrected the newest version by hand and the chat
  has not seen it, the tool refuses once and tells it the person's words.
- `GET matters/:id`, `POST matters/:id/results { from, value }` (409 with the
  newest version when `from` is not it) and `POST matters/:id/choose { result,
  option }`. Each looks the matter up in this conversation and reads its chat
  with the reader's rights. A choice changes the newest version in place.
- A matter that declared nothing shows its last answer.

### Its page

- It opens over the stream, or beside it when there is room, with a place of its
  own in the browser's history: Back and Escape lead to the same spot.
- The result stands still while the state changes. What comes and goes with a
  state is below it.
- Words go whole to the matter's chat. An open question takes them as its
  answer. Under a permission they decide nothing, and the page says so.
- Words begun and a value under the pen are kept per matter in the stream
  (`stream.note`) and survive Back.
- A control that takes the place of another goes through `useReplacedPress`
  (`PressButton`, `PressAct`), so that a second tap never decides what it was not
  meant for. Its id names the matter and the action.
- It opens out of its line and goes back into it (`matters/grow.ts`): the sign,
  the name and the words travel, the rest comes in under them. 240 ms, only
  transform and opacity, and Back turns it round where it is. On a phone it is
  also pulled down from its top. With reduced motion it is a plain cut.
- While it is on the screen its chat is marked read, as the app does for an open
  chat, and again when a new version comes. A line in the stream, a hidden tab or
  a page going back marks nothing.
- "No more reminders" is in its menu and in the menu of its line. A crossed bell
  then stands in both, and a press on it turns reminders on again. A source
  without `mute` has neither.
- A matter just begun, whose chat is not known yet, belongs to "Working"
  (`src/turn.ts`). After ten minutes without a chat it no longer does.
- `run(action)` on a view is for acts that leave the house, with their ten
  seconds. It is absent until the host has them: draw no "Send" without it.

### What leaves the house

A call that sends, shares or deletes waits ten seconds after the press. The
server holds it; the browser only shows it.

- `src/leaving.ts` reads one state from the chat's own log: open, held, stopped,
  going, gone, failed or unknown. The page, the line, the list and the strip at
  the name all take it from `matters.holds`, so they never differ. "Sent" is said
  only when the call's result is in the log.
- Seconds are counted by the server's clock (`stream.now()`). Nothing is kept in
  the browser: a page opened in the middle or woken shows the truth.
- One press on "Cancel" takes it back from any of those places. Sending is
  possible only on the page, where the whole of it was seen.
- `src/outgoing.ts` draws what would leave from the request's own input, and
  names what its numbers stand for from `about`, which the server has read. A
  number is shown only when nobody can name it, and then it is said so.
- What the log tells of the call stands at once; the names come into places kept
  for them. The button waits for the whole of it.
- What could not be read or named has no button, only "Try again" and a way to
  refuse it. A change of an event shows what it was beside what it will be.
- When it changed while it waited nothing goes. It says so, reads it anew every
  time, and marks what is new.
- Words that begin with a stop word (`src/stopWords.ts`) freeze it before the
  chat hears them. When two things leave and no matter is named, both freeze.
- Without a network it says that it cannot be cancelled from here, and does not
  claim to know the end.

An owner that draws its page in a package of its own imports
`@polyth/standing-chat/widgets/standing.css` before its own styles.

## Rules for a variant

1. **Kinds, not margins.** All distances come from `src/rhythm.ts`. A view has no
   outer margin, card, frame or shadow of its own.
2. **One accent** in view, on the one thing to do now. Everything else is ink.
3. **A mark or a large first sentence**, not both in colour: one thing makes the
   counterpart recognisable, the rest is shared.
4. **The past is told, not asked.** With `past` there are no questions and no
   primary buttons; what came of them stays.
5. **Nothing jumps.** The room an answered entry leaves closes softly; a control that
   opens something calls `hold` first.
6. **Say what made it different.** No attendance counts, streaks or blame in
   folded lines.
7. **Own styles** go under `[data-kind="…"]` in `@layer base` with the product's
   tokens. A line that must stay visible is a background of `--borderless-edge`.
8. **One line to write in.** A choice that is rare lives behind the plus and shows
   as a chip before it is sent. Nobody is asked per message about a model, a
   session or a queue. Send stays Send while the counterpart works: Stop stands
   where the work is seen; in a stream of bubbles it is one line: what is
   being done in the bubble, how long it takes and Stop beside it.

`npm`-free checks: `node --experimental-strip-types --test packages/standing-chat/test/*.test.ts`.
