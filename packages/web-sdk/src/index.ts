import type { ComponentPropsWithRef, ComponentType, ReactNode, Ref, RefObject } from "react";
import type {
  DraftExecutionConfig,
  JsonObject,
  SessionEvent,
  SessionProjection,
  SessionSummaryQuery,
  PackageOnboardingSpotlightStep,
  PackageOnboardingTour,
  UiSlot,
  WidgetKind,
  PanelItemSize,
  Project,
} from "@polyth/contracts";
import { errorBodyText, readErrorDiagnostics } from "@polyth/contracts";
import { fetchWithReadRetry, type ReadRetryOptions } from "@polyth/contracts/transport-retry";
import type { ProjectDirection, ProjectKind } from "@polyth/contracts/project-composition";

export type Unregister = () => void;
export type CapabilityTier = "primary" | "more" | "technical";

/** Draft context supplied to composer mini-widgets. Replace edits the draft only.
 * Read again before applying async results to preserve navigation and typing. */
export interface ComposerDraftSnapshot {
  projectId: string | null;
  sessionId: string | null;
  text: string;
  revision: number;
  latestSeq: number;
}
/** A package's suggested next prompt for one session's idle composer. */
export interface ComposerSuggestionOffer {
  sessionId: string;
  text: string;
  /** Shown over the harness's own suggestion: the person put this source
   * first, or asked it for a suggestion just now. A preferred offer with empty
   * text holds the chip while that source is still answering, so a harness
   * hint does not flash up and get replaced; withdraw it (`null`) when the
   * source has nothing, and the harness hint shows again. */
  preferred?: boolean;
}
/** A package's continuation of the draft the person is typing. */
export interface ComposerCompletionOffer {
  /** The draft revision `suffix` continues. The host ignores an offer for any
   * other revision, so a slow source can never complete an older draft. */
  revision: number;
  /** Text that would follow the draft's last character. Only its first line
   * is used. */
  suffix: string;
  /** The person dismissed this completion with Esc. */
  onDismiss?(): void;
}
export interface ComposerDraftContext extends ComposerDraftSnapshot {
  busy: boolean;
  read(): ComposerDraftSnapshot;
  /** Replace the draft. The caret lands at the end unless `caret: "start"`,
   * which opens a long inserted draft at its first line. Older hosts ignore
   * `options`. */
  replace(text: string, options?: { caret?: "start" | "end" }): void;
  /** Offer a next prompt the host shows exactly like a harness suggestion: one
   * chip above an idle, empty composer that click or Tab takes as an editable
   * draft (never sent) and × or Esc dismisses. The harness's own suggestion
   * wins unless the offer is `preferred`; `null` withdraws the offer. Offer
   * from a `composer.suggestion` slot contribution, which stays mounted when
   * the person hides or moves rail widgets. Optional for older hosts. */
  offerSuggestion?(offer: ComposerSuggestionOffer | null): void;
  /** Offer a continuation of the draft, drawn inline after its last character
   * in the placeholder's ink. Tab, ArrowRight or a tap on it inserts what is
   * drawn, Ctrl/Alt+ArrowRight its first word, Esc dismisses it; any other
   * edit clears it, so offer again for the new `revision`. The host draws only
   * the words that fit without growing the field, and nothing while the caret
   * is not at the end of the focused draft, during an IME composition, or
   * while a command, mention or history popup is open. Returns what was drawn
   * ("" when nothing); `null` withdraws. Optional for older hosts. */
  offerCompletion?(offer: ComposerCompletionOffer | null): string;
  /** The harness's own suggestion currently on offer for this session, if any. */
  harnessSuggestion?: string;
  /** The session's harness reports that it suggests next prompts itself. */
  harnessSuggests?: boolean;
}

/** `meta.covers` of a `session.timeline.event` contribution that also names
 *  its `meta.eventTypes`: the seqs of host rows the block for `event` already
 *  says (the person message that announced it, the link to a chat it
 *  started). The host leaves those rows undrawn while the contribution is
 *  registered; it only ever hides a person's message or its own
 *  started-session link, never agent output, an approval or a question. */
export type TimelineEventCovers = (event: SessionEvent, events: readonly SessionEvent[]) => readonly number[] | undefined;

export interface SlotRegistration {
  slot: UiSlot;
  id: string;
  render: (props: Record<string, unknown>) => ReactNode;
  order?: number;
  meta?: Record<string, unknown>;
  /** Host-bound owner package id. Package callers should omit this. */
  ownerPackageId?: string;
}

/** `meta.messageAction` on a `session.message.actions` contribution. The
 *  button then appears in Settings > Chat > Buttons and bars beside the built-in
 *  ones, where the user orders it and places it on the bar, in the "More"
 *  menu, or off. Without it the host still lists the button by its id. */
export interface MessageActionSlotMeta {
  /** The button's name in Settings. Also its "More" menu row, unless `menuLabel`
   *  says otherwise. */
  label: string | (() => string);
  /** The "More" menu row for this message, read each time the menu opens, for
   *  an action whose row says what a press would do ("Remove bookmark"). */
  menuLabel?: (context: Readonly<Record<string, unknown>>) => string;
  description?: string | (() => string);
  /** Glyph for Settings and the "More" menu (a host `ui` icon). */
  icon?: ComponentType<{ className?: string; strokeWidth?: number }>;
  /** Message roles the contribution renders for; both when omitted. */
  roles?: ReadonlyArray<"user" | "assistant">;
  /** The contribution honours `messageActionPlacement: "menu"` (see
   *  MessageActionSlotContext). Bar-only contributions stay on the bar even
   *  when the user folds every action into "More". */
  menu?: boolean;
  /** Whether this message can offer the action; drops its menu entry. */
  available?: (context: Readonly<Record<string, unknown>>) => boolean;
  /** Where the action starts for someone who never placed it; "bar" when
   *  omitted. */
  defaultPlacement?: "bar" | "menu" | "off";
  /** Saved action ids this contribution took over (a retired built-in): a
   *  person's placement of those carries over instead of the default. */
  replaces?: readonly string[];
}

/** Extra context the host gives every `session.message.actions` contribution.
 *  On "bar" the contribution renders its own button. On "menu" the host lists
 *  it in the "More" menu and keeps it mounted without a visible trigger:
 *  render no button, and act when `messageActionRequest` increases (anchor
 *  any popover to `messageActionAnchor()`). */
export interface MessageActionSlotContext {
  messageActionPlacement: "bar" | "menu";
  messageActionRequest: number;
  messageActionAnchor: () => HTMLElement | null;
}

/** `meta.navigatorSection` on a `sidebar.project.leading` contribution: a
 *  section the person can hide from the navigator's list options. With
 *  `capability`, while that capability's action row is shown above the list
 *  the section leaves the project's list and unfolds from the row instead.
 *  With `navigatorTop`, the list options also offer to draw it once at the
 *  top of the navigator for every project. It renders with
 *  `NavigatorSectionSlotContext`. */
export interface NavigatorSectionSlotMeta {
  /** The section's name in the list options. */
  label: string | (() => string);
  /** Capability id whose navigator action row owns the section. */
  capability?: string;
  /** The section can list every project's items at once (`scope: "all"`). */
  navigatorTop?: boolean;
}

/** Extra context a `meta.navigatorSection` contribution gets. `placement` is
 *  "project" in a project's list and "navigator" at the top of the whole
 *  navigator, above every project. Under its action row it is "action": draw
 *  only the rows (the row is the header), or, while `folded`, only a short
 *  inline summary. `scope: "all"` (always at "navigator", and at "action"
 *  while the section is at the top) means every project's items; there is no
 *  `projectId` then. "picker" is above the full project list of a new chat:
 *  draw something short, `scope` is "all", `query` is that list's search and
 *  `onNavigate()` closes it. Call `reportContent(false)` when there is nothing
 *  to show, so the row drops its disclosure. */
export interface NavigatorSectionSlotContext {
  placement: "project" | "action" | "navigator" | "picker";
  scope?: "project" | "all";
  folded?: boolean;
  reportContent?: (hasContent: boolean) => void;
}

/** Context of a `sidebar.project.create` contribution. On the desktop row
 *  (`placement` "row" or absent) it is a compact icon button drawn right after
 *  the project's New chat. The phone keeps its project header to New chat and
 *  ⋯ in every scroll state, so there it mounts with `placement: "menu"` at the
 *  top of the project's ⋯ menu: render one text-only `role="menuitem"` row
 *  (`ui-menu-item`) and call `closeMenu()` when it is chosen. */
export interface ProjectCreateSlotContext {
  projectId: string;
  surface: "desktop" | "phone";
  placement?: "row" | "menu";
  /** Present with `placement: "menu"`: closes the menu without moving focus,
   *  so a field the action mounts keeps it. */
  closeMenu?(): void;
  /** Open the project's session list (and the phone navigator) so a row the
   *  package adds through `sidebar.project.leading` is in view. */
  openList(): void;
}

/** Context of a `sidebar.container.actions` contribution: trailing icon
 *  buttons on one container heading (see `SessionContainerDefinition`). */
export interface ContainerActionsSlotContext {
  projectId: string;
  /** `SessionContainer.key` of the heading. */
  containerKey: string;
  surface: "desktop" | "phone";
  /** Expand the container (for example after starting a chat in it). */
  expand(): void;
  /** Bumped each time the person asks for the heading's menu (a right-click,
   *  the context-menu key): a contribution with a menu opens it. Absent on
   *  older hosts. */
  menuRequest?: number;
}

/** `meta.promptTab` on a `session.prompt.tabs` contribution: a tab beside the
 *  prompt list in the chat's bookmark popover. */
export interface PromptTabSlotMeta {
  label: string | (() => string);
  /** This chat has something to show. The tab strip appears only then; until
   *  then the popover is the prompt list plus each tab's "footer" rendering.
   *  It also fills the icon and shows it though its setting is off. */
  hasContent(sessionId: string): boolean;
  /** Notifies when `hasContent` may have changed. */
  subscribe(listener: () => void): Unregister;
}

/** Extra context the host gives every `session.prompt.tabs` contribution.
 *  "tab" is the tab's body. "footer" sits under the prompt list while no tab has
 *  content: render one quiet row or nothing. `closePromptPopover` gives focus
 *  back to the icon, so call it before moving focus elsewhere. */
export interface PromptTabSlotContext {
  sessionId: string;
  projectId: string | null;
  promptTabPlacement: "tab" | "footer";
  closePromptPopover: () => void;
  /** The answer being read when asked, and the heading above the reading line. */
  promptReadingPosition: () => { eventSeq: number; heading?: string } | null;
}

/** The host's copy of a transcript selection, taken while it was alive. */
export interface SelectionActionContext {
  text: string;
  /** The same passage as Markdown, so its links and code survive. */
  markdown: string;
  sessionId: string | null;
  projectId: string | null;
  /** The message the selection starts in; null outside any message. */
  eventSeq: number | null;
  messageRole: "user" | "assistant" | null;
}

/** `meta.selectionAction` on a `session.selection.actions` contribution. The host
 *  draws the button in its floating toolbar and touch strip and clears the
 *  selection after `run`; the contribution's `render` is never mounted. */
export interface SelectionActionSlotMeta {
  label: string | (() => string);
  /** Tooltip; `label` when omitted. */
  title?: string | (() => string);
  /** Glyph in the touch strip, beside the label (a host `ui` icon). */
  icon?: ComponentType<{ className?: string; strokeWidth?: number }>;
  available?: (context: SelectionActionContext) => boolean;
  run: (context: SelectionActionContext) => void | Promise<void>;
}

/** `meta.codeAction` on a `session.code.actions` contribution. The host mounts
 *  the contribution's `render` in the header of a completed code fence, beside
 *  Copy, with `CodeBlockActionSlotContext`. Without `languages` it mounts for
 *  every fence that has a language. */
export interface CodeBlockActionSlotMeta {
  /** Lower-case fence languages the action applies to (`"sh"`, `"bash"`…). */
  languages?: readonly string[];
}

/** One thing to do with the work a chat holds; the page that asks draws the button. */
export interface SessionWorkAction {
  id: string;
  label: string;
  /** Glyph before the label (a host `ui` icon). */
  icon?: ComponentType<{ className?: string; strokeWidth?: number }>;
  /** The step that finishes the work: the one the page gives its accent. */
  main?: boolean;
  /** It opens another place of the app (the chat, its changes) instead of
   *  acting from here. */
  leads?: boolean;
  /** Settles when it is over, cancelled and refused included; the package says
   *  itself what went wrong. */
  run: () => void | Promise<void>;
}

/** `meta.workActions` on a `session.work.actions` contribution: what a package
 *  can do with the work another chat holds, offered where a page asks the
 *  person to act on that chat (an agent's "Needs you"), so that they need not
 *  look for it there. The contribution's `render` is never mounted. */
export interface SessionWorkActionsSlotMeta {
  /** What can be done with it now, empty when that is nothing of this package's.
   *  Asked when the request comes on screen, when the chat changes and after
   *  one of the actions ran. A rejected read counts as empty. */
  read: (sessionId: string) => readonly SessionWorkAction[] | Promise<readonly SessionWorkAction[]>;
}

/** What the Add user flow knows when it asks an invite method about the new
 *  person. The account does not exist yet when `available` and `preferred`
 *  are asked; it does when `issue` is. */
export interface InviteMethodContext {
  /** The person will be a member of the current Space (their preset gives a
   *  Space role). */
  member: boolean;
  /** This server's address as others can open it in a browser, or null when
   *  the page was opened through an address that only works here
   *  (`localhost`, a desktop shell). */
  shareableAddress: string | null;
}

/** The invitation an invite method made for a new account. */
export interface InviteMethodInvitation {
  /** The link to send; the flow shows it with Copy. */
  url: string;
  /** When the link stops working, epoch milliseconds. */
  expiresAt: number;
  /** The whole message to send, link included, in the viewer's language. */
  message: string;
  /** One short line under the link: how it works and when it ends. */
  note?: string;
}

/** `meta.inviteMethod` on a `settings.users.invite.methods` contribution: one
 *  more way for a new person to reach this server besides its web address.
 *  The Add user flow lists it as a choice ("How will Maria connect?") beside
 *  the browser, and on Create asks it for the invitation instead of a web
 *  link. The contribution's `render` is never mounted. */
export interface InviteMethodSlotMeta {
  label: string | (() => string);
  /** One line under the label. */
  detail: string | (() => string);
  /** Glyph beside the choice (a host `ui` icon). */
  icon?: ComponentType<{ className?: string; strokeWidth?: number }>;
  /** Whether the method can be offered for this person: true, or a short
   *  sentence saying why not (shown under the disabled choice). Asked when the
   *  choice step opens; a throw counts as unavailable. */
  available?: (context: InviteMethodContext) => true | string | Promise<true | string>;
  /** Choose this method before the browser, e.g. because it works where the
   *  server's address does not. */
  preferred?: (context: InviteMethodContext) => boolean;
  /** Make the invitation for the account just created. A throw is shown as a
   *  problem and the flow falls back to the temporary password. */
  issue: (input: InviteMethodContext & {
    accountId: string;
    /** The name the person was added with. */
    name: string;
  }) => Promise<InviteMethodInvitation>;
  /** What became of the invitations it made, for the people list in
   *  Settings → Users: whose link is still unopened and who joined through
   *  one. Asked when the page loads; a throw shows nothing. */
  invitations?: () => Promise<InviteMethodInvitations>;
}

export interface InviteMethodInvitations {
  pending: Array<{ accountId: string; expiresAt: number }>;
  joined: Array<{ accountId: string; at: number }>;
}

/** Context the host gives every `session.code.actions` contribution. Render a
 *  small ghost `Button` (size "sm"), or nothing when the action does not apply.
 *  `sessionId` is absent when the block is shown outside a chat. The host never
 *  mounts the slot while the block is still streaming; `streaming` is always
 *  false for a mounted contribution. */
export interface CodeBlockActionSlotContext {
  sessionId?: string;
  /** Fence language, trimmed and lower-cased. */
  lang: string;
  /** The block's code, without the fence lines. */
  text: string;
  streaming: boolean;
}

/** Package status choice in the Settings → Packages toolbar. */
export type PackagesPageStatus = "all" | "enabled" | "disabled";

/** What a contribution currently lists under the page's find state: its
 *  matches for every status choice (the selected one decides what it shows). */
export interface PackagesPageMatches {
  all: number;
  enabled: number;
  disabled: number;
}

/** Extra context the host's Settings → Packages page gives every
 *  `settings.packages.content` contribution. The page owns one toolbar; a
 *  contribution lists its own packages under that find state instead of a
 *  second search, reports its matches so the toolbar counts and the single
 *  empty state stay honest, and may take the page over for a detail view
 *  (the host hides its toolbar and lists until the contribution gives the
 *  page back). `owner` is the contribution id. */
export interface PackagesPageSlotContext {
  /** Raw toolbar search; every whitespace-separated word must match. */
  packagesQuery: string;
  packagesStatus: PackagesPageStatus;
  /** Host category filter. Packages without a host category do not match
   *  while one is chosen. */
  packagesCategory: string | null;
  reportPackageMatches(owner: string, matches: PackagesPageMatches): void;
  setPackageDetailOpen(owner: string, open: boolean): void;
  /** A package source an install link handed over
   *  (`/?settings=packages&install=<source>`, for example from the package
   *  catalog), waiting for the library to open its installer with the link
   *  prefilled. Nothing installs until the person confirms there. Older hosts
   *  omit it. */
  packagesInstallRequest?: string | null;
  /** The contribution that opened the installer for the request clears it, so
   *  it opens once. */
  clearPackagesInstallRequest?(): void;
}

export interface WidgetRenderContext extends Record<string, unknown> {
  projectId: string | null;
  sessionId: string | null;
  editing: boolean;
  instanceId: string;
  config: Readonly<JsonObject>;
  updateConfig: (config: JsonObject) => void;
  /** The size the person chose for this instance in Workspace panel chrome
   *  (one of the widget's `panelSizes`). Absent everywhere else, where the
   *  widget follows the space it is given. */
  panelSize?: PanelItemSize;
  /** Only on the new-chat screen (`session.empty.widgets`): the model its
   *  composer would start the chat on, when one is known. */
  composerModel?: { harnessId: string; providerID: string; modelID: string };
}

/** Bounded context a widget's availability predicate decides on. */
export interface WidgetAvailabilityContext {
  projectId: string | null;
  sessionId: string | null;
  config: Readonly<JsonObject>;
  /** Only on the new-chat screen (`session.empty.widgets`): the model its
   *  composer would start the chat on, when one is known. */
  composerModel?: { harnessId: string; providerID: string; modelID: string };
}

export interface WidgetSettingsContext extends WidgetRenderContext {
  widgetId: string;
}

export interface WidgetSize {
  w: number;
  h: number;
}

export type WidgetAudience = "simple" | "standard" | "power";
export type WidgetScope = "global" | "workspace" | "plugin";
export type WidgetZone = "header" | "left" | "main" | "right" | "bottom" | "floating";
export type { PanelItemSize } from "@polyth/contracts";
export type {
  PackageOnboardingHighlightWhere,
  PackageOnboardingMedia,
  PackageOnboardingSpotlightStep,
  PackageOnboardingStep,
  PackageOnboardingTour,
} from "@polyth/contracts";

/** A "New" mark the shell pins to the first visible match of `anchors`. It
 *  follows the element while it is on screen and hides while none is. */
export interface OnboardingBadge {
  /** Unique and package-qualified, e.g. `start.news.agents/notebook`. */
  id: string;
  anchors: readonly string[];
  /** Short visible label; defaults to the shell's "New". */
  label?: string;
  /** Read aloud and shown on hover: what is new there. */
  title?: string;
  /** The person activated the marked control or the mark itself. The mark
   *  is removed before this runs. */
  onSeen?(): void;
}

/** The interface tour's own steps a package step can follow. */
export type ShellIntroHostStep =
  | "welcome"
  | "start"
  | "projects"
  | "add-project"
  | "top-rail"
  | "right-rail"
  | "drag"
  | "customize"
  | "appearance";

/** A step a package adds to the first-open interface tour, for a feature a
 *  new person should know about from the start. The step leaves with the
 *  package. Copy is translation keys from the package's own catalog. */
export interface ShellIntroStepContribution {
  /** Unique and package-qualified, e.g. `memory.where`. */
  id: string;
  /** The tour step this one comes after. When that step is not shown, the
   *  step keeps its place among the ones that are. */
  after: ShellIntroHostStep;
  title: string;
  body: string;
  /** CSS selectors tried in order; the first visible element gets the arrow.
   *  None (or none visible) centres the card. */
  anchors?: readonly string[];
  /** Side of the target the card prefers. Defaults to `bottom`. */
  prefer?: "right" | "left" | "bottom" | "top";
  /** The phone shell's copy and targets, or `skip` to leave the step out there. */
  phone?: "skip" | { title?: string; body?: string; anchors?: readonly string[] };
}

export interface WidgetDefinition {
  id: string;
  /**
   * Host-bound owner package id. Package callers should omit this; the
   * activation scope stamps it. Semantic grouping uses `WidgetPlugin.id` /
   * the `pluginId` argument to `widgets.register`, not this field.
   */
  ownerPackageId?: string;
  title: string;
  description: string;
  kind?: WidgetKind;
  defaultSlot?: UiSlot;
  supportedSlots?: readonly UiSlot[];
  defaultVisible?: boolean;
  requiredVisible?: boolean;
  /**
   * Marks this widget as a contributor to the status bar's minimal activity
   * strip (the `statusBar: "workflows"` mode): a slim bar that appears only
   * while this widget has something to say. The host renders strip widgets
   * bare in the two status-bar areas — no cluster or placement chrome — and
   * passes `context.strip = true`, so the contribution owns the strip frame
   * and simply returns nothing when it has no live content to show.
   */
  statusbarStrip?: boolean;
  /**
   * The widget acts on the agent's turn (a goal, approvals, workflows, voice
   * with the agent). A composer that writes only to people — a conversation,
   * or a chat the reader may only view — passes `context.agentless = true`
   * and the host leaves such widgets out.
   */
  agentOnly?: boolean;
  order?: number;
  category?: string;
  capabilities?: readonly string[];
  zone?: WidgetZone;
  supportedZones?: readonly WidgetZone[];
  recommendedSize?: WidgetSize;
  defaultSize?: WidgetSize;
  minSize?: WidgetSize;
  maxSize?: WidgetSize;
  audience?: WidgetAudience;
  showIn?: readonly WidgetAudience[];
  scope?: WidgetScope;
  resizable?: boolean;
  duplicatable?: boolean;
  floating?: boolean;
  recommended?: boolean;
  /** Semantic sizes supported when this widget is rendered in Workspace panel chrome. */
  panelSizes?: readonly PanelItemSize[];
  panelDefaultSize?: PanelItemSize;
  /** Where a fresh phone Workspace shows this widget among the summary
   *  widgets under its launchers, per project kind: lower ranks first, ties by
   *  widget id. A kind not listed does not show it by default. */
  panelDefaultRanks?: Readonly<Partial<Record<ProjectKind, number>>>;
  panelTitle?: string;
  settingsSchema?: Readonly<Record<string, unknown>>;
  /** Whether the widget has anything to show in this context (for example a
   *  session widget with no active session). Hosts that own the widget chrome
   *  omit the whole instance while this is false — outside edit mode, where the
   *  user must still be able to move or remove it. */
  isAvailable?: (context: WidgetAvailabilityContext) => boolean;
  render: (context: WidgetRenderContext) => ReactNode;
  settingsRender?: (context: WidgetSettingsContext) => ReactNode;
}

export interface WidgetPlugin {
  /** Semantic widget group id used by Widget Library grouping/filtering. */
  id: string;
  name: string;
  widgets?: readonly WidgetDefinition[];
  /** Host-bound owner package id. Package callers should omit this. */
  ownerPackageId?: string;
}

export interface SurfaceContext {
  changeCount: number;
  eventCount: number;
  totalTokens: number;
  hasSession: boolean;
}

export interface SurfaceComponentProps {
  active?: boolean;
  /** Canonical shell-owned workspace scope. Package surfaces must prefer these
   * ids over importing or reconstructing navigation state themselves. */
  projectId?: string | null;
  sessionId?: string | null;
  /** What the window was last asked to show, as passed to
   *  `openWorkspacePane(id, resource)` (for example a catalog entry id); null
   *  when it was opened without one. Presentation only, never persisted. */
  resource?: string | null;
  /** Grows on every `openWorkspacePane(id, resource)` request, so asking for
   *  the same resource again (after the person navigated away inside the
   *  window) still reaches the content. */
  resourceSeq?: number;
}

/** Props of a package page shown in place of Chat. */
export interface PageComponentProps {
  /** What the page shows (an agent id), as passed to `openPage`; null for
   * the page's own home. */
  resource: string | null;
  /** Canonical workspace project while the page is open. */
  projectId: string | null;
  /** True while the page stands as its project's home (a template's
   * `homePageId`) in place of the new-chat screen. The shell keeps its own
   * chrome over it, on a phone the floating menu and chat actions, so the
   * page draws no navigator button of its own and keeps its first row inside
   * `--page-head-lane-inline-start` / `--page-head-lane-inline-end`. */
  projectHome?: boolean;
}

/** Props of a page's own Back control (`PageDefinition.back`). */
export interface PageBackProps {
  /** What the page showed when a link on it opened the chat. */
  resource: string | null;
  /** "bar": a quiet pill before the chat title (desktop and tablet).
   * "island": an icon button in the phone's leading island. */
  presentation: "bar" | "island";
  /** Shows the page again as it was. */
  onBack(): void;
}

/** A package page: content that takes Chat's place in the main canvas, the
 * way a chat opens from the navigator (an agent's own screen). The host owns
 * the canvas, navigation in and out and failure isolation; the page owns
 * everything inside it, its header included. Opening a chat, starting a new
 * one or switching project returns the canvas to Chat. The canvas publishes
 * the lane its content keeps clear of the floating launcher strip as the CSS
 * lengths `--page-lane-inline-start` / `--page-lane-inline-end`. */
export interface PageDefinition {
  id: string;
  /** Host-bound owner package id. Package callers should omit this. */
  ownerPackageId?: string;
  /** Accessible name of the canvas while the page is shown. */
  title: string;
  component: (props: PageComponentProps) => ReactNode;
  /** The Back control of a chat a link on this page opened
   * (`conversation.openSession(id, { back: true })`), for a page that shows one
   * of many things and can name it: the host's `SessionBackButton` with the
   * agent's name and mark. Without it the host draws Back to `title`. */
  back?: (props: PageBackProps) => ReactNode;
  /** The chat this page is about, for a page that shows one chat in another
   * way: its row stays current in the lists while the page is open. Any other
   * page leaves every chat row at rest. */
  chat?: (resource: string | null) => string | null;
}

/** A ready-made kind of project the creation wizard offers. The server side
 * registers the same `id` (`ServerPackageHost.projectTemplates`), which decides
 * who may create it and who may see the project; this is its look and start. */
export interface ProjectTemplateDefinition {
  /** Unique; prefix with the package id. Equals `ServerProjectTemplate.id`. */
  id: string;
  /** Host-bound owner package id. Package callers omit it. */
  ownerPackageId?: string;
  label(): string;
  /** One sentence shown under the label in the wizard. */
  description(): string;
  /** Semantic icon key, as in a package descriptor. */
  icon: string;
  /** Name the identity step starts with (selected, so typing replaces it). */
  defaultName?(): string;
  /** Heading of the identity step; the host's own otherwise. */
  identityTitle?(): string;
  /** One line shown in the identity step where the folder row is for ordinary
   * projects (for example who can see it). */
  identityNote?(): string;
  /** Directions and package overrides a project created from it starts with. */
  composition?: {
    directions?: readonly ProjectDirection[];
    packageOverrides?: Readonly<Record<string, "include" | "exclude">>;
  };
  /** A page registered with `host.pages` by the same package: the project
   * opens on it instead of the new-chat screen. */
  homePageId?: string;
  /** The package's own sign: one bare `<svg>` in `currentColor`, drawn in
   * place of the folder wherever a project made from this template has no icon
   * of its own. */
  mark?(): ReactNode;
  /** How the navigator lists a project made from this template. `"home"`
   * (needs `homePageId`): the project is an entry into that page, not a list
   * of chats. Its row only unfolds and folds a menu, which starts folded; the
   * menu's rows open the page. The menu is only this package's
   * `sidebar.project.leading` contributions (other packages' sections and the
   * chat list are left out, while a search still finds the project's chats);
   * draw its rows with `ui.components.NavigatorRow`. While the menu is folded
   * the project's row renders the same contributions with `folded: true` in
   * their context: answer with a short inline summary, or nothing. New chat
   * opens the page with resource `"compose"` in place of the new-chat screen,
   * so the page decides where the person writes, and that screen never offers
   * the project. The package keeps every chat reachable from its page. */
  navigator?: "home";
}

/** The page shown in place of Chat, if any. */
export interface ActivePageSnapshot {
  pageId: string;
  resource: string | null;
}

export type WorkspacePaneDock = "side" | "bottom";

export interface SurfacePresentation {
  kind: "workspace";
  defaultRatio: number;
  minWidth: number;
  minHeight?: number;
  preferredMaxWidth: number;
  keepAlive: boolean;
  escape: "close" | "content";
  /** Which edge a PINNED pane attaches to. Optional; omitted means "side"
   *  (docks beside Chat with a vertical resize). "bottom" makes the pinned
   *  pane a full-width strip under the workspace, so Chat's composer sits
   *  directly above it, with a horizontal resize on the top edge. Only the
   *  pinned window mode is affected — dynamic and fullscreen are unchanged. */
  dock?: WorkspacePaneDock;
  /** Edges supported by the pinned window. When omitted, the package exposes
   *  only its default `dock` edge (or the classic side edge). */
  dockOptions?: readonly WorkspacePaneDock[];
}

// ---- Workbench -----------------------------------------------------------------
// Profile-driven layout of one workbench: semantic regions (never left/right),
// per-surface presentation, and a public profile registry. Packages contribute
// profiles and placement constraints; they never own global geometry.

export type WorkbenchRegion = "start" | "primary" | "end" | "bottom";
export const WORKBENCH_REGIONS: readonly WorkbenchRegion[] = ["start", "primary", "end", "bottom"];
export type WorkbenchPresentation = "docked" | "floating" | "fullscreen";

export interface WorkbenchSurfacePlacement {
  preferredRegion?: WorkbenchRegion;
  allowedRegions?: readonly WorkbenchRegion[];
  minInlineSize?: number;
  minBlockSize?: number;
  keepAlive?: boolean;
}

export interface WorkbenchLayoutTemplateEntry {
  surface: string;
  region: WorkbenchRegion;
  presentation?: WorkbenchPresentation;
  active?: boolean;
}

export interface WorkbenchLayoutTemplate {
  surfaces: readonly WorkbenchLayoutTemplateEntry[];
  sizes?: Partial<Record<WorkbenchRegion, number>>;
  collapsed?: readonly WorkbenchRegion[];
}

/** Typed focused-split hints a profile may put in `presentation` beside
 *  `focused`/`splitSurfaces`. They are preferences, not geometry: the host
 *  validates them as untrusted data, clamps them and owns every pixel. */
export interface WorkbenchFocusedSplitHints {
  /** Chat as a companion of comfortable fixed width (CSS px): the work surface
   *  becomes the flexible primary column. Host floor for `min` is 360. */
  companionWidth?: { min: number; target: number; max: number };
  /** Below this viewport width (CSS px) the wide shell shows the session
   *  sidebar as its project rail while the profile is active. Automatic and
   *  never written to the user's sidebar preference. */
  sidebarRailBelow?: number;
}

/** Typed hints the Files surface reads from the active profile. */
export interface WorkbenchFilesHints {
  /** Keep every file the active chat edited open as a Files tab (each chat
   *  has its own set), open new edits as they land and reload clean editors
   *  an agent changed on disk. On unless a profile sets it to `false`. */
  openSessionEdits?: boolean;
}

/** Typed shell hints. Like every presentation hint they are preferences: the
 *  host decides when they apply (the wide shell) and owns every pixel. */
export interface WorkbenchShellHints {
  /** Lay the wide shell out mirrored while the profile is active: sidebar
   *  and project rail at the end edge, launcher strip and docked windows at
   *  the start edge, with radii, resize handles and window motion mirrored.
   *  Content keeps the document direction. Legacy `sidebarSide: "end"` means
   *  the same. */
  mirrored?: boolean;
}

export interface WorkbenchProfileDefinition {
  id: string;
  label: string;
  description: string;
  order: number;
  available?: () => boolean;
  defaultLayout: WorkbenchLayoutTemplate;
  /** Presentation hints (e.g. `{ text: "prose" }`, `WorkbenchFocusedSplitHints`,
   *  `WorkbenchFilesHints`, `WorkbenchShellHints`). Never geometry: size hints
   *  are preferences the host clamps. */
  presentation?: Readonly<Record<string, unknown> & WorkbenchFocusedSplitHints & WorkbenchFilesHints & WorkbenchShellHints>;
  /** Give this profile its own chat lane. New chats started in the profile
   *  are created with this session `purpose`; only sessions with the same
   *  purpose open in it (the host routes any other session to its own
   *  profile), and its sessions stay out of other profiles' session lists. */
  sessionPurpose?: string;
  /** Host-bound owner package id. Package callers should omit this; the
   *  activation scope stamps it and the host remembers it for the purpose
   *  lane even after the profile unregisters (a disabled package's chats). */
  ownerPackageId?: string;
}

export interface WorkbenchProfileSummary {
  id: string;
  label: string;
  description: string;
  order: number;
  available: boolean;
  presentation: Readonly<Record<string, unknown>>;
  sessionPurpose?: string;
  /** Owner package of this profile's package contributions, host-stamped. */
  ownerPackageId?: string;
}

export interface WorkbenchRegionSnapshot {
  surfaces: readonly string[];
  active: string | null;
  collapsed: boolean;
}

export interface WorkbenchSnapshot {
  activeProfile: string;
  profiles: readonly WorkbenchProfileSummary[];
  regions: Readonly<Record<WorkbenchRegion, WorkbenchRegionSnapshot>>;
  floating: readonly string[];
  fullscreen: string | null;
}

export interface OpenSurfaceOptions {
  region?: WorkbenchRegion;
  presentation?: WorkbenchPresentation;
  activate?: boolean;
}

export interface SurfaceDefinition {
  id: string;
  /** Host-bound owner package id. Package callers should omit this. */
  ownerPackageId?: string;
  title: string;
  /** One-line purpose shown under the title in the shared module header. */
  description?: string;
  shortLabel?: string;
  icon?: () => ReactNode;
  capabilityId?: string;
  order: number;
  /** React always supplies a props object; an optional parameter here makes
   *  `createElement(component, { projectId })` infer empty props and reject it. */
  component: (props: SurfaceComponentProps) => ReactNode;
  badge?: (context: SurfaceContext) => number;
  visible?: (context: SurfaceContext) => boolean;
  /** Required package-window capabilities. The host owns all resulting chrome. */
  presentation: SurfacePresentation;
  /** Workbench placement constraints. Packages declare where their surface
   *  may live; they never own global geometry. */
  placement?: WorkbenchSurfacePlacement;
}

// ---- Resources --------------------------------------------------------------------
// Resource identity/data ≠ view/editor ≠ workbench placement.
// The document contract is pull-based: keystrokes must not require
// materializing the full buffer into this snapshot.

export interface ResourceRef {
  scheme: string;
  locator: string;
  projectId: string;
  sessionId: string | null;
  repositoryId?: string;
}

export interface ResourceSelection {
  startLine: number;
  endLine?: number;
  column?: number;
}

/** Host folder picker shared by package-owned management flows. */
export interface WebWorkspaceSurfaceHeaderProps {
  scope?: ReactNode;
  context?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  label?: string;
}

export interface WebFolderPickerProps {
  onClose(): void;
  onChoose(path: string): Promise<void>;
  title?: string;
  subtitle?: string;
  initialPath?: string;
  confirmLabel?: string;
}

export interface WebResourceLinkProps {
  resource: ResourceRef;
  children?: ReactNode;
  alias?: string;
  mode?: "compact" | "qualified" | "location" | "range";
  selection?: ResourceSelection;
  resolve?: boolean;
}

export type ResourceKind = "text" | "binary" | "unknown";

export interface ResourceDescriptor {
  label: string;
  kind: ResourceKind;
  mediaType?: string;
  language?: string;
  readOnly?: boolean;
  metadata?: Readonly<JsonObject>;
}

export interface ResourceContent {
  content: string;
  revision?: string;
  truncated?: boolean;
  tooLarge?: boolean;
  binary?: boolean;
}

export interface ResourceWriteResult {
  revision?: string;
}

export type ResourceStat =
  | { kind: "present"; revision?: string }
  | { kind: "missing" };

export interface ResourceProvider {
  scheme: string;
  describe(ref: ResourceRef): ResourceDescriptor;
  /** `opts.editable` means the caller will hold the result in a saveable
   *  buffer, so the provider must serve complete contents rather than a
   *  cheaper preview slice. Providers that never abbreviate ignore it. */
  read(ref: ResourceRef, opts?: { editable?: boolean }): Promise<ResourceContent>;
  write?(ref: ResourceRef, content: string, baseRevision?: string): Promise<ResourceWriteResult>;
  rename?(ref: ResourceRef, to: string): Promise<ResourceRef>;
  remove?(ref: ResourceRef): Promise<void>;
  stat?(ref: ResourceRef): Promise<ResourceStat>;
  subscribe?(ref: ResourceRef, listener: () => void): Unregister;
  rawUrl?(ref: ResourceRef): string;
}

export type ResourceDocumentStatus = "idle" | "loading" | "ready" | "error";
export type ResourceLiveKind =
  | "clean" | "dirty" | "saving" | "saved" | "external-change" | "conflict" | "deleted" | "check-failed";

export interface ResourceDocumentSnapshot {
  status: ResourceDocumentStatus;
  /** Last authoritative (saved) text. Not updated on keystrokes. */
  saved: string;
  revision?: string;
  dirty: boolean;
  readOnly: boolean;
  truncated: boolean;
  binary: boolean;
  live: { kind: ResourceLiveKind; noticeDismissed: boolean; message?: string } | null;
  error: string;
  composing: boolean;
  saveCount: number;
  /** Incremented on load, discard, and reload — invalidates retained editor state. */
  authoritativeGeneration: number;
}

/** Live editor (or other view) that owns the unsaved text without copying it
 *  into the document snapshot on every keystroke. */
export interface ResourceTextSource {
  getText(): string;
}

export interface ResourceDocumentHandle {
  key: string;
  ref: ResourceRef;
  getSnapshot(): ResourceDocumentSnapshot;
  subscribe(listener: () => void): Unregister;
  /** Materialize current text. Call on save/preview/chat-insert, not per keystroke. */
  getBuffer(): string;
  attachSource(source: ResourceTextSource): Unregister | null;
  /** User edited the attached source. First dirty transition notifies React. */
  markUserEdit(): void;
  /** Report edit equivalence to saved baseline without serializing on each keystroke. */
  reportUserEdit(equivalentToSaved: boolean): void;
  load(): Promise<void>;
  setComposing(composing: boolean): void;
  save(options?: { force?: boolean }): Promise<void>;
  reload(): Promise<void>;
  check(): Promise<void>;
  discard(): void | Promise<void>;
  dismissNotice(): void;
  autosaveDelay(enabled: boolean, delayMs?: number): number | null;
  moveTo(ref: ResourceRef): void | Promise<void>;
}

export { compactResourcePath } from "./resourcePath.ts";

/** Drag references carry identity; receiving surfaces resolve current authorized content. */
export type ResourceDragContext =
  | { kind: "working-changes"; staged?: boolean; snapshotDigest?: string; hunkDigest?: string }
  | { kind: "directory" };
export interface ResourceDragOptions {
  selection?: ResourceSelection;
  context?: ResourceDragContext;
}

export interface OpenResourceOptions {
  selection?: ResourceSelection;
  /** File opens use a replaceable preview unless explicitly pinned. */
  preview?: boolean;
}

export interface CapabilityDefinition {
  id: string;
  /** Host-bound owner package id. Package callers should omit this. */
  ownerPackageId?: string;
  label: string;
  plainDescription: string;
  technicalLabel?: string;
  keywords: string[];
  standardTier: CapabilityTier;
  /** Where this capability sat by default before `standardTier` changed. A
   * project that already saw it and never placed it explicitly was showing it
   * there, so it keeps that tier (`recordCapabilityArrivals`). */
  legacyStandardTier?: CapabilityTier;
  standardRank: number;
  /** False keeps an internal destination searchable without a rail launcher,
   * even when a saved placement assigns it to a visible tier. Defaults true.
   * A package may flip it at runtime by registering the same id again; while
   * false the capability gets no recorded rail placement, so turning it back
   * on places it by the project's defaults like a new launcher. */
  rail?: boolean;
  /** False when the owning package registers its own placeable widget, so the
   * host does not generate a second `capability:<id>` launcher. Defaults true. */
  launcherWidget?: boolean;
  /** `command` launchers act on a press (run something) instead of opening a
   * destination: they may live on any rail without a pane, never show as
   * active, never close an open pane, and each is its own launcher instead of
   * sharing its package's one rail slot. Defaults to `destination`. */
  kind?: CapabilityKind;
  /** The launcher's own monochrome mark, drawn with the rail's `size` and
   * `strokeWidth`. Defaults to the owning package's mark. */
  icon?: ComponentType<{ size?: number; strokeWidth?: number; "aria-hidden"?: boolean }>;
  open: () => void;
  available: () => boolean;
  unavailableReason?: () => string | null;
}

export type CapabilityKind = "destination" | "command";

/** What a tool call does, in the host's classification. Speech and status
 *  lines use it to say "reading config.ts" instead of a raw tool name. */
export type ToolActivityKind =
  | "shell" | "read" | "edit" | "write" | "create" | "delete" | "move" | "search" | "web"
  | "browser" | "mcp" | "subagent" | "test" | "git" | "plan" | "tool";

export interface ToolActivityDescription {
  kind: ToolActivityKind;
  /** A short, speakable subject: a file name, program, query, site or tool
   *  title; never a full path, command line or file content. */
  target?: string;
}

export interface SettingsSearchItem {
  id: string;
  pageId: string;
  label: string;
  description?: string;
  keywords?: string[];
  focusTarget: string;
  /** Host-bound owner package id. Package callers should omit this. */
  ownerPackageId?: string;
}

/** Optional target within a settings page. Page owners interpret the fields
 * they support; the host only carries the target through navigation. */
export interface SettingsNavigationTarget {
  itemId?: string;
  sectionId?: string;
  /** A value to prefill the section with, read once by its owner, which
   *  validates it (the join dialog accepts an https address or a pairing link;
   *  Skills opens the skill of that name). */
  input?: string;
}

export interface SettingsPageRedirect {
  pageId: string;
  target?: SettingsNavigationTarget;
}

/** Host settings rows that gather several pages: the row opens into a
 *  sub-row per page (`partOf` on `registerPage`). */
export type SettingsPageContainer = "tools" | "access";

/** Settings navigation groups. `Engineering` is the older name of `Code`. */
export type SettingsPageGroup = "Workspace" | "Agents" | "Code" | "Integrations" | "Customize" | "System" | "Engineering";

export interface ProjectContextItem {
  label: string;
  value: string;
}

export interface ProjectContextSnapshot {
  title: string;
  items?: readonly ProjectContextItem[];
  recommendedWidgetIds?: readonly string[];
  needsSetup?: {
    label: string;
    open(): void;
  };
}

export interface ProjectContextContribution {
  /** Semantic contribution id. Owner package identity is host-bound. */
  id: string;
  order?: number;
  getSnapshot(projectId: string): ProjectContextSnapshot | null;
  subscribe?(listener: () => void): Unregister;
}

/** Narrow, project-labelled contribution shown by the host's project settings
 * dialog. Feature packages own the page content; the host owns the menu,
 * dialog chrome, focus and mobile navigation. */
export interface ProjectSettingsContribution {
  id: string;
  order?: number;
  label: string;
  description?: string;
  icon?: string;
  visible?: (projectId: string) => boolean;
  render(context: {
    projectId: string;
    project: Readonly<Project>;
    mobile: boolean;
    stage: "menu" | "page";
    open(): void;
    onBack(): void;
    onClose(): void;
  }): ReactNode;
  /** Host-bound owner package id. Package callers should omit this. */
  ownerPackageId?: string;
}

export interface SettingsPageDefinition {
  /** Semantic settings route id (for example `voice`). */
  id: string;
  /**
   * Owner package id. Optional for package callers — the activation scope
   * binds it. Do not use this as the settings route id.
   */
  packageId?: string;
  label: string;
  /** Where Settings lists the page; the host never places a package's page itself. */
  group: SettingsPageGroup;
  /** Semantic icon key of the nav row. */
  icon?: string;
  /** Position within the group, lower first. The host's own pages hold
   * multiples of 10; a page without one comes after every ordered page, by label. */
  order?: number;
  /**
   * Settings has two lists: Main (the product's own settings) and Packages.
   * A package's page lists under Packages. Set this only for a page the
   * product cannot be configured without (harnesses, permissions): it then
   * lists in Main beside the host's pages. Installed packages cannot claim
   * it, and the number of pages that do is budgeted
   * (`apps/web/test/settingsNavTabs.test.ts`).
   */
  primary?: boolean;
  /**
   * List the page as a sub-row of a host row instead of a nav row of its
   * own: `tools` (what agents can call) or `access` (ways into this server).
   * The page keeps its id, title, deep links and search items. It lists in
   * Main with the host row, so it counts toward the same budget as `primary`;
   * an installed package cannot claim it. While it is the only page of that
   * host row, it is listed as an ordinary page.
   */
  partOf?: SettingsPageContainer;
  /** Keep compatibility aliases addressable without showing another nav row. */
  nav?: boolean;
  redirect?: SettingsPageRedirect;
  component: ComponentType<{ settingsTarget?: SettingsNavigationTarget }>;
  settingsItems?: SettingsSearchItem[];
  /** The page's words by name, for each locale, when a package keeps them out
   *  of the shared catalogs: a change an agent asks for names a setting in
   *  English, and the person reads it in these. */
  words?: (locale: string) => object;
}

export interface WebStoreSnapshot {
  activeProjectId: string | null;
  activeSessionId: string | null;
  /** The chat project-scoped work runs in. Null on a new chat, and while the
   * open chat belongs to no project (a chat between people): send this, never
   * `activeSessionId`, together with `activeProjectId`. */
  workspaceSessionId: string | null;
  activeView: string;
  overlay: string | null;
  railPlugin: string | null;
  /** Active workbench profile id ("conversation" by default). */
  workbenchProfile: string;
  settings: Readonly<Record<string, unknown>>;
  /** The package page shown in place of Chat. While it is set no chat is on
   * screen, even though `activeSessionId` still names the one Chat returns
   * to. Absent on older hosts. */
  activePage?: ActivePageSnapshot | null;
}

export type WebEventReducer<State = unknown> = (
  state: State,
  event: SessionEvent,
) => void;

export interface WebDialogProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  backdropClassName?: string;
  size?: "md" | "lg" | "full";
  initialFocus?: string;
  resolveRestoreFocus?: (opener: HTMLElement | null) => HTMLElement | null;
  ariaDescribedBy?: string;
}

/** One dictation run streaming into the composer draft. `text` is always the
 * run's cumulative transcript; `final` releases the run's span. `discard`
 * removes the run's words from the draft (a spoken command, not a message). */
export interface ComposerDictationUpdate {
  runId: string;
  text: string;
  final: boolean;
  discard?: boolean;
}

export interface HandoffTargetInput {
  projectId: string;
  sessionId?: string | null;
  text: string;
}

/**
 * Bounded context the host gives a package-owned composer contribution. A
 * contribution never reaches into the shell store or composer event bus: it
 * reads the current draft context and asks the host to open its own dialog,
 * insert text, or report a failure.
 */
export interface ComposerContributionContext {
  projectId: string | null;
  sessionId: string | null;
  /** Current draft text snapshot at activation/paste time. */
  draftText: string;
  /** Mount a package-owned inline panel or dialog. The render function
   *  receives `close`; the returned function closes it too (idempotent). */
  openDialog(render: (close: () => void) => ReactNode): () => void;
  /** Close every dialog this contribution currently has open. */
  close(): void;
  /** Insert plain text into the composer draft at the caret (never sends). */
  insertText(text: string): void;
  /** Host-owned transient error notice. */
  error(message: string, action?: WebErrorAction): void;
  /** Enter a registered composer mode (`null` leaves the current one). An
   *  unavailable or unknown mode is ignored. Optional for older hosts. */
  setMode?(modeId: string | null): void;
}

/**
 * One composer mode: while it is on, the host composer shows the mode's chip,
 * placeholder and submit label, and Enter/Send hand the draft text to
 * `submit` instead of the session. A mode submission is never queued, steered
 * or blocked by a running turn and never creates a session. The host owns the
 * chip, the focus and the leave gestures (× on the chip, Esc in an empty
 * draft, Backspace at the start of an empty draft); a session change leaves
 * the mode. A composer that writes only to people never offers modes.
 */
export interface ComposerMode {
  id: string;
  /** Chip label; resolved on every render so a locale switch stays live. */
  label: string | (() => string);
  /** A word of its own that enters the mode and is removed from the draft:
   *  at the start of the draft followed by whitespace, typed after existing
   *  text and followed by a space, or the word at the caret on Send (e.g.
   *  `/btw`). A slash trigger is also listed, and picked, in the `/` menu. */
  trigger?: string;
  /** One line beside a slash trigger in the `/` menu; the label when absent. */
  description?: string | (() => string);
  placeholder?: string | (() => string);
  /** Send control label while the mode is on, e.g. "Ask". */
  submitLabel?: string | (() => string);
  /** Chip glyph. */
  icon?: () => ReactNode;
  /** False keeps the mode off in this context (and leaves it if it is on). */
  isAvailable?(context: ComposerContributionContext): boolean;
  /** Receives the trimmed draft. The host clears the draft once this resolves
   *  and keeps it when it throws or rejects; the mode stays on either way. */
  submit(context: ComposerContributionContext, text: string): void | Promise<void>;
}

/** One composer Add-menu contribution. The host owns menu chrome, roles, focus
 *  and ordering; the package owns the label, activation and any dialog. */
/** What a contributed Add-menu row's summary and trigger marker are told. */
export interface ComposerAddMenuScope {
  projectId: string | null;
  sessionId: string | null;
}

/** Props of a contributed submenu. The host draws its frame: a back button,
 *  the item's label and its summary; the panel draws the rest. */
export interface ComposerAddMenuPanelProps {
  context: ComposerContributionContext;
  /** Return to the menu's first page. */
  back(): void;
  /** Close the whole menu; focus returns to the Add trigger. */
  closeMenu(): void;
}

export interface ComposerAddMenuItem {
  id: string;
  /** Resolved on every render so a locale switch stays live. */
  label: string | (() => string);
  /** Compact label kept for older hosts. The Add menu now shows a contribution
   *  once, as a full labelled row, so current hosts do not read it. */
  shortLabel?: string | (() => string);
  description?: string | (() => string);
  /** Host icon renderer, drawn at the start of the menu row. */
  icon?: () => ReactNode;
  /** Ascending order after the built-in mention row. */
  order?: number;
  /** False hides the item in this context (never a disabled label). */
  isAvailable?(context: ComposerContributionContext): boolean;
  /** Called when the row is chosen. With `panel`, hosts that draw panels
   *  open it instead and never call this; it stays the fallback for older
   *  hosts (open the same content with `openDialog`). */
  activate(context: ComposerContributionContext): void;
  /** `agent`: the row joins the group that heads the menu, for what the
   *  chat's agent may use. Default `context`: after the mention row. */
  section?: "agent" | "context";
  /** A short trailing summary (a count, "2 off"), drawn before the chevron
   *  and in the panel header. A component, so it may keep its own state. */
  summary?: ComponentType<ComposerAddMenuScope>;
  /** A submenu shown in place of the menu's first page. Optional for older
   *  hosts, which call `activate`. */
  panel?: ComponentType<ComposerAddMenuPanelProps>;
  /** Mounted inside the Add trigger while the composer is: render any
   *  element to mark the trigger (the host draws one dot for all marks),
   *  `null` for none. Optional for older hosts. */
  marker?: ComponentType<ComposerAddMenuScope>;
}

/** One composer paste handler. Handlers are offered pasted text before the
 *  default paste; returning true consumes it. */
export interface ComposerPasteHandler {
  id: string;
  match(text: string): boolean;
  handle(context: ComposerContributionContext, text: string): Promise<boolean>;
}

/** Context for an "after new session created" composer hook: the host has just
 *  created `sessionId` for `projectId` for the composer's first message
 *  `text`. This is a post-creation step, not a send: the message is delivered
 *  only after every hook resolves. */
export interface ComposerSessionCreatedContext {
  projectId: string;
  sessionId: string;
  /** The first message text the composer is about to send. */
  text: string;
}

/** One composer "after new session created" hook. The host awaits every
 *  registered hook in registration order before it delivers the first message,
 *  and a rejection aborts the send the same way it always has. */
export interface ComposerSessionCreatedHook {
  id: string;
  run(context: ComposerSessionCreatedContext): Promise<void>;
}

/** One package's payload for a new chat's server-side start step
 *  (`SessionStartRequest.extensions[id]`, run by the step the package
 *  registered under the same id in `SESSION_START_STEPS`). It replaces a
 *  session-created hook: the server runs the step, so nothing depends on this
 *  client after Send. */
export interface ComposerSessionStartExtension {
  /** The server start step's id. */
  id: string;
  /** Called once per Send on a new chat. Return the step's JSON payload, or
   *  `undefined` to contribute nothing. Take pending state here: it is asked
   *  for once. */
  collect(context: { projectId: string; text: string }): Record<string, unknown> | undefined;
  /** Only when the server is older and ignored the start: apply the collected
   *  payload to the created session over the package's own route. */
  legacy?(context: ComposerSessionCreatedContext, payload: Record<string, unknown>): Promise<void>;
}

export interface HandoffTargetRegistration {
  id: "current-session" | "queue" | "new-session" | "draft";
  label: string;
  available(): boolean;
  send(input: HandoffTargetInput): Promise<void>;
}

/**
 * Shared host primitives exposed to feature packages. Individual components
 * retain their concrete props in the shell; packages pass their known props
 * through this bounded component handle.
 */
export type WebUiComponent<Props extends object = Record<string, unknown>> = ComponentType<Props>;
/** A glyph a control draws: an `iconSet` component or a legacy `icons` mark. */
export type WebGlyph = WebIconComponent | (() => ReactNode);
/** The host `Button`: every native button attribute plus the shared look. */
export interface WebButtonProps extends Omit<ComponentPropsWithRef<"button">, "children"> {
  children?: ReactNode;
  size?: "sm" | "md" | "lg";
  variant?: "primary" | "ghost" | "quiet" | "danger";
  busy?: boolean;
  /** Full-width in its container. */
  block?: boolean;
  iconStart?: WebGlyph;
  iconEnd?: WebGlyph;
}
/** The host `IconButton`: a glyph-only button whose `label` is its name. */
export interface WebIconButtonProps extends Omit<ComponentPropsWithRef<"button">, "children" | "aria-label"> {
  icon: WebGlyph;
  label: string;
  variant?: "quiet" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
  busy?: boolean;
  /** Toggle state (sets aria-pressed). */
  pressed?: boolean;
}
export interface WebTextareaProps extends ComponentPropsWithRef<"textarea"> {
  invalid?: boolean;
  autoGrow?: boolean;
  minRows?: number;
  maxRows?: number;
}
export interface WebCheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  className?: string;
}
export interface WebTabItem { id: string; label: ReactNode; disabled?: boolean }
export interface WebTabsProps {
  tabs: readonly WebTabItem[];
  value: string;
  onChange: (id: string) => void;
  /** Accessible name of the tab list. */
  label: string;
  /** Ids for `TabPanel` (see `host.ui.tabIds`). */
  idBase?: string;
  size?: "sm" | "md";
  className?: string;
}
export interface WebSelectProps {
  label: string;
  value?: string;
  options: readonly WebSelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  mobileSheet?: boolean;
  searchable?: boolean;
  align?: "start" | "center" | "end";
}
/** What a `Menu` hands its trigger: spread it on the opening button. */
export interface WebMenuTriggerProps {
  ref: Ref<HTMLButtonElement>;
  onClick: () => void;
  "aria-haspopup": "menu" | "dialog";
  "aria-expanded": boolean;
}
export interface WebMenuProps {
  /** Accessible name; also the phone-sheet title unless `title` is set. */
  label: string;
  title?: string;
  entries: readonly WebMenuEntry[];
  children: (trigger: WebMenuTriggerProps) => ReactNode;
  align?: "start" | "center" | "end";
  className?: string;
  phonePresentation?: "sheet" | "popover";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  anchorRef?: RefObject<HTMLElement | null>;
  header?: ReactNode;
  footer?: ReactNode;
  renderContent?: (context: { close: () => void; sheet: boolean }) => ReactNode;
  /** Leave focus where it is (a selection toolbar over an editor): typing
   *  outside the menu dismisses it and the keys still reach their target. */
  passive?: boolean;
}
/** The host `TextInput`: every native input attribute (id, ref, aria-*,
 *  enterKeyHint, autoCapitalize…) plus the shared invalid state and size.
 *  `type="password"` always carries a show/hide eye button. */
export interface WebInputProps extends Omit<ComponentPropsWithRef<"input">, "size"> {
  /** Visual + accessible invalid state (sets aria-invalid). */
  invalid?: boolean;
  uiSize?: "sm" | "md";
  /** Password fields only: controls the eye button from outside. */
  revealed?: boolean;
  onRevealedChange?: (revealed: boolean) => void;
}
export interface WebEmptyStateProps { title: string; description?: string; actionLabel?: string; onAction?: () => void; variant?: "page" | "panel" | "compact"; }

/** A host action glyph (the curated Lucide set): sized by `size` in px or the
 *  surrounding control, coloured by `currentColor`. */
export interface WebIconGlyphProps {
  size?: number | string;
  strokeWidth?: number | string;
  className?: string;
  "aria-hidden"?: boolean | "true" | "false";
  "aria-label"?: string;
}
export type WebIconComponent = (props: WebIconGlyphProps) => ReactNode;

/** The legacy domain marks every host carries in `host.ui.icons` (15px line
 *  glyphs). Other keys may exist on newer hosts; read those as optional. */
export const WEB_LEGACY_ICON_NAMES = [
  "workflow", "gear", "palette", "chat", "coach", "bell", "keyboard", "widgets", "package", "plug", "link",
  "home", "puzzle", "plus", "question", "search", "tree", "files", "globe", "context", "usage", "compare",
  "fuse", "term", "events", "clock", "paperclip", "focus", "send", "stop", "github", "gitlab", "mic",
  "speaker", "book", "pencil", "shield", "copy", "markdown", "json", "fork", "rewind", "check", "select",
  "list", "hierarchy", "filter", "sort", "target", "sync", "fetch", "pull", "push", "shuffle", "branch",
  "worktree", "pullRequest", "stage", "unstage", "trash", "discard", "close", "chevronDown", "chevronUp",
  "chevronRight", "back", "commit", "session", "more", "external", "refresh", "sliders", "image", "bookmark",
  "pin", "regenerate", "fileEdit", "text", "download", "brain", "plan", "newSession", "multirun", "video",
  "file",
] as const;
export type WebLegacyIconName = (typeof WEB_LEGACY_ICON_NAMES)[number];
export type WebLegacyIcons = Readonly<Record<WebLegacyIconName, () => ReactNode>> & Readonly<Record<string, (() => ReactNode) | undefined>>;

/** Action glyphs the host promises to packages (`host.ui.iconSet`). One action
 *  always uses one glyph, so packages pick from here instead of drawing their
 *  own. `FitIcon` frames the whole image (a viewer's "fit to screen"). */
export const WEB_ICON_NAMES = [
  "AddIcon", "ArchiveIcon", "AttachmentIcon", "BackIcon", "BoardViewIcon", "ChatIcon",
  "CheckIcon", "ChevronDownIcon", "ChevronLeftIcon", "ChevronRightIcon", "ChevronUpIcon", "CloseIcon",
  "CopyIcon", "DeleteIcon", "DockSideIcon", "DownloadIcon", "EditIcon", "ExternalLinkIcon", "FileIcon",
  "FilterIcon", "FitIcon", "ImageIcon", "LayersIcon", "LinkIcon", "ListViewIcon", "MinusIcon", "MoreIcon",
  "NewChatIcon", "PlusIcon", "RefreshIcon", "SearchIcon", "SendIcon", "SettingsIcon", "SharedIcon",
  "TasksIcon", "UploadIcon", "ViewOptionsIcon", "ZoomInIcon", "ZoomOutIcon",
] as const;
export type WebIconName = (typeof WEB_ICON_NAMES)[number];
export type WebIconSet = Readonly<Record<WebIconName, WebIconComponent>>;

/** The design-system dialog: header with title and close, a scrolling body
 *  and an action row pinned under it (`footer`). `ui.Dialog` stays the bare
 *  modal engine for surfaces that draw their own frame. */
export interface WebFramedDialogProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Action row pinned under the body (Buttons, usually end-aligned). */
  footer?: ReactNode;
  size?: "sm" | "md" | "lg" | "full";
  className?: string;
  initialFocus?: string;
  /** Hide the visible header when the content owns its heading. */
  hideHeader?: boolean;
  resolveRestoreFocus?: (opener: HTMLElement | null) => HTMLElement | null;
  ariaDescribedBy?: string;
}

export interface WebSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Accessible name; required unless an external <label> is wired. */
  label?: string;
  labelledBy?: string;
  disabled?: boolean;
  className?: string;
}

/** Props of `ui.components.Composer`: the chat composer's card with one
 *  message field and Send, for a package that writes to its own agent or
 *  thread. Controlled: the package owns `value` and clears it after a send. */
export interface WebComposerProps {
  value: string;
  onChange(value: string): void;
  /** Enter, or Send, with a non-empty draft. Send shows its working state
   *  until the returned promise settles; a second send waits for it. */
  onSend(text: string): void | Promise<unknown>;
  placeholder?: string;
  /** Accessible name of the field; the placeholder when absent. */
  label?: string;
  maxLength?: number;
  disabled?: boolean;
  /** The message field, for focus. */
  inputRef?: Ref<HTMLTextAreaElement>;
  className?: string;
}

export interface WebSpinnerProps {
  size?: "sm" | "md" | "lg";
  /** Accessible status text (e.g. "Loading boards"). */
  label?: string;
  className?: string;
}

export interface WebBadgeProps {
  tone?: "neutral" | "accent" | "success" | "warning" | "danger" | "info";
  children: ReactNode;
  /** Leading status dot. */
  dot?: boolean;
  className?: string;
}

export interface WebNoticeProps extends Omit<ComponentPropsWithRef<"div">, "children"> {
  tone?: "error" | "warning" | "success" | "info";
  heading?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
  leading?: ReactNode;
  icon?: ReactNode;
  iconPosition?: "leading" | "trailing";
}

export interface WebSkeletonProps {
  shape?: "text" | "block" | "circle";
  width?: string | number;
  height?: string | number;
  className?: string;
}

/** The panel a `Tabs` tab controls; ids come from `ui.tabIds`. */
export interface WebTabPanelProps {
  idBase: string;
  tabId: string;
  active: boolean;
  children: ReactNode;
  className?: string;
}

/** A glyph from `iconSet` at a token size step (18px control glyph default). */
export interface WebIconProps {
  icon: WebIconComponent;
  size?: "sm" | "md" | "lg" | "xl";
  /** Accessible name. Omit for decorative icons (they become aria-hidden). */
  label?: string;
  className?: string;
}

export interface WebMenuAction {
  id: string;
  label: string;
  icon?: WebIconComponent | (() => ReactNode);
  detail?: string;
  danger?: boolean;
  disabled?: boolean;
  kind?: "action" | "radio" | "checkbox" | "switch";
  checked?: boolean;
  /** Small color dot for label-style entries (a literal color is data). */
  swatch?: string;
  keywords?: readonly string[];
  /** Drill-in list opened in place of the menu; `onSelect` is not called. */
  entries?: readonly WebMenuEntry[];
  value?: string;
  onSelect: () => void;
}
export type WebMenuEntry = WebMenuAction | { heading: string } | "separator";

export interface WebSelectOption { value: string; label: string; group?: string; detail?: string }

export interface WebPickerItem { id: string; label: string; group: string; detail?: string; keywords?: readonly string[] }

/** The host's searchable chip picker (single or multi-select). */
export interface WebPickerProps {
  label: string;
  items: WebPickerItem[];
  value?: string;
  /** Multi-select mode: toggles stay open, the chip shows a count. */
  values?: readonly string[];
  onPick: (id: string) => void;
  onOpen?: () => void;
  placeholder?: string;
  searchPlaceholder?: string;
  direction?: "up" | "down";
  disabled?: boolean;
  searchable?: boolean;
  align?: "start" | "center" | "end";
  className?: string;
  popoverClassName?: string;
  ariaLabel?: string;
  triggerIcon?: ReactNode;
  displayValue?: ReactNode;
  itemIcon?: (item: WebPickerItem) => ReactNode;
  emptyMessage?: string;
  emptyAction?: { label: string; run: () => void };
  footerAction?: { label: string; run: () => void; stayOpen?: boolean; disabledReason?: string };
  mobileSheet?: boolean;
}

/** One labelled setting row of a settings page (`SettingsSection` child). */
export interface WebSettingsRowProps {
  label?: ReactNode;
  hint?: ReactNode;
  /** Stable id for settings search / reveal. */
  itemId?: string;
  children: ReactNode;
  layout?: "inline" | "stacked";
  top?: boolean;
  /** Dims the copy; the control itself must still be disabled by the page. */
  disabled?: boolean;
}

/** A titled group of settings rows, laid out like the host Settings window. */
export interface WebSettingsSectionProps {
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
  itemId?: string;
  tone?: "danger";
  children: ReactNode;
}

/** A row of a navigator section that opens a page, drawn as a chat's row. */
export interface WebNavigatorRowProps {
  label: string;
  /** The page this row opens is in sight: the row takes the current chat's
   *  mark and `aria-current="page"`. */
  current?: boolean | undefined;
  /** The slot context's `surface`. */
  surface?: "desktop" | "phone" | undefined;
  onClick(): void;
}

/** One item of the host media viewer. A missing or `image/*` mime shows an
 *  image; video, audio, PDF and text render inline; anything else is a card
 *  with a download action. */
export interface WebMediaItem {
  id: string;
  name: string;
  url: string;
  mime?: string;
}

/** The host full-screen media viewer: swipe/arrow paging, pinch/wheel/double
 *  tap zoom, pull to dismiss, the thumbnail strip and glass chrome. Packages
 *  extend it instead of copying it. */
export interface WebMediaViewerProps {
  items: readonly WebMediaItem[];
  /** First item shown when the viewer manages its own position. */
  start?: number;
  /** Controlled position; pair with `onIndexChange`. */
  index?: number;
  onIndexChange?: (index: number) => void;
  onClose: () => void;
  /** Drawn over the shown image, inside the zoomed frame and sized to the
   *  rendered image box, so percentage coordinates land on image pixels. */
  renderOverlay?: (item: WebMediaItem, index: number) => ReactNode;
  /** A package panel beside the stage (below it on phones). */
  aside?: ReactNode;
  /** Accessible name of the aside region. */
  asideLabel?: string;
  /** Package controls in a row under the stage (tools, toggles). */
  actions?: ReactNode;
  /** Suspend zoom, paging and pull-to-dismiss gestures (e.g. while the
   *  person draws on the overlay). Buttons, keys and the strip still work. */
  gesturesDisabled?: boolean;
  className?: string;
}

/** Where a media viewer was opened from: the chat whose message or draft
 *  holds the item, or the active chat when the surface has none of its own. */
export interface MediaViewerContext {
  projectId: string | null;
  sessionId: string | null;
}

export interface MediaViewerModeProps {
  /** The image on screen. */
  item: WebMediaItem;
  context: MediaViewerContext;
  /** Leave the mode and stay in the viewer. */
  exit(): void;
  /** Close the whole viewer. */
  closeViewer(): void;
}

/**
 * A way to work on the image a host media viewer shows, added by a package:
 * the viewer draws one button per mode in its bar and, while a mode is on,
 * mounts the mode's `Overlay` over the image box and its `Actions` under the
 * stage, and suspends its own zoom, paging and pull-to-dismiss gestures. The
 * host owns the button, the pressed state and the keys; one mode is on at a
 * time and paging to another item keeps it on where it is available.
 * Offered for images only, in every viewer the host opens for its own
 * surfaces (chat images, message and draft attachments); a package viewer
 * that draws its own overlay (`MediaViewer renderOverlay`) offers none.
 */
export interface MediaViewerMode {
  /** Unique among modes; a second registration of the id is refused. */
  id: string;
  /** Button label, read at render time so it follows the language. */
  label(): string;
  icon: WebIconComponent;
  order?: number;
  /** One letter that toggles the mode while the viewer has the keyboard and
   *  no field is being typed in, e.g. `"c"`. */
  shortcut?: string;
  /** False hides the mode for this item. */
  isAvailable?(item: WebMediaItem, context: MediaViewerContext): boolean;
  /** True opens the viewer with the mode already on for this item, e.g. an
   *  image the person has unfinished work on. */
  startsOn?(item: WebMediaItem, context: MediaViewerContext): boolean;
  /** Drawn over the image, inside the zoomed frame and sized to the rendered
   *  image box, so percentage coordinates land on image pixels. */
  Overlay: ComponentType<MediaViewerModeProps>;
  /** Controls in the row under the stage while the mode is on. */
  Actions?: ComponentType<MediaViewerModeProps>;
  ownerPackageId?: string;
}

/** The message draft a package adds files to: a chat's, or the unsent new
 *  chat's (`sessionId: null`). */
export interface ConversationDraftTarget {
  projectId: string;
  sessionId: string | null;
}

/** One file waiting in a message draft. */
export interface ConversationDraftAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  /** Project-relative path of the stored copy, which is what the agent reads. */
  path?: string;
  url?: string;
}

export type ConversationAttachResult =
  | { ok: true; attachment: ConversationDraftAttachment }
  | { ok: false; reason: string };

/** One element of a page snapshot. Every string comes from the page: treat it
 *  as data and render it as text only. */
export interface WebPageElement {
  selector?: string;
  /** Lowercase tag name. */
  tag: string;
  role?: string;
  /** Accessible name, shortened. */
  name?: string;
  /** Visible text, shortened; never what a person typed into a field. */
  text?: string;
  /** The element's box in CSS pixels of the snapshot's viewport. */
  rect: { x: number; y: number; width: number; height: number };
}

/** A frozen picture of what a page showed at one moment, with the elements
 *  on it. Marks made on the picture name elements from this list, so nothing
 *  drifts when the live page moves on. */
export interface WebPageSnapshot {
  id: string;
  /** Null when the page may not be captured as pixels; `elements` is then
   *  all there is. `url` is fetched with the person's own session. */
  image: { url: string; width: number; height: number } | null;
  title: string;
  /** Without credentials, query or hash. */
  url: string;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number };
  capturedAt: string;
  /** In document order. */
  elements: readonly WebPageElement[];
  /** The tab, as the agent's browser tool names it. */
  tabId: string;
}

/** The page a browser surface shows, as the `browser.page.actions` slot hands
 *  it to a contribution. */
export interface WebPageHandle {
  /** The tab; stable while it lives. */
  id: string;
  /** Freeze what the tab shows now. Rejects with a message for the person
   *  when there is no page or it cannot be read. */
  snapshot(): Promise<WebPageSnapshot>;
}

/** Context of the `browser.page.actions` slot. */
export interface WebPageActionsContext {
  projectId: string;
  /** Null for a chat that has not been saved yet. */
  sessionId: string | null;
  page: WebPageHandle;
  /** The toolbar has room for icons only. */
  compact: boolean;
}

/** Context of the `files.file.actions` slot: the file an editor pane shows. */
export interface FileActionsContext {
  projectId: string;
  /** The chat whose checkout is shown. Null shows the project's own folder. */
  sessionId: string | null;
  repositoryId?: string;
  /** Relative to that checkout; absolute for a file outside it. */
  path: string;
  /** The editor holds edits the file does not have yet. */
  dirty: boolean;
  /** Another number whenever the file's saved content is another. */
  revision: number;
  /** Writes those edits. False when they are still not in the file. */
  save(): Promise<boolean>;
}

/** Props of `host.conversation.View`. */
export interface ConversationViewProps {
  sessionId: string;
  placeholder?: string;
  /** When given, the composer's send goes through the package (it may add
   *  hidden context and calls the server itself); otherwise the host's normal
   *  send. `clientId` is unique per submission. */
  send?: (input: { text: string; clientId: string }) => Promise<void>;
  className?: string;
}

export interface ConversationSeed {
  title?: string;
  draft?: string;
  /** Existing validated checkout; session creation still waits for first send. */
  worktreePath?: string;
  repositoryIds?: string[];
  /** Preselect a managed isolated workspace, created only on first send. */
  isolate?: boolean;
  /** Create the chat with this session `purpose` — a session kind the
   *  package registered with `sessions.registerKind`. Unlike a profile's
   *  `sessionPurpose` it opens no lane: the chat lists among ordinary chats.
   *  Older hosts ignore it. */
  purpose?: string;
  /** File the chat in this session folder of the project when it is created
   *  (`CreateSessionInput.folderId`). Older hosts ignore it. */
  folderId?: string;
}

/** One project's share of a package's work, counted like chats: each item
 *  once, under the state it shows. Zero or absent counts add nothing. */
export interface ProjectStatusContribution {
  /** Working now: the mark's turning ring. */
  working?: number;
  /** Waiting on a person's approval: the shield seal. */
  permissions?: number;
  /** Waiting on a person's reply: the "?" seal. */
  questions?: number;
  /** Stopped or raised an alert the person has not read: the "!" seal. */
  failed?: number;
  /** A result the person has not read: the counted accent disc. */
  results?: number;
}

/** A live per-project reading, keyed by project id. `read` returns the
 *  current map; `subscribe` calls back whenever it changes. */
export interface ProjectStatusSource {
  read(): ReadonlyMap<string, ProjectStatusContribution>;
  subscribe(listener: () => void): Unregister;
}

/** Where the notifications of a package's own sessions lead
 *  (`sessions.registerNoticeOpener`). */
export interface NoticeOpenerDefinition {
  /** Shows the page, at its newest; false (or a rejection) opens the session. */
  open(notice: { sessionId: string; projectId: string }): boolean | Promise<boolean>;
  /** Host-bound owner package id; package callers omit it. */
  ownerPackageId?: string;
}

/** A kind of chat a package starts (`sessions.registerKind`). Its chats list
 *  among ordinary chats with the kind's icon, and opening one presents the
 *  kind's workspace surface over the chat; closing the surface reveals the
 *  chat beneath. Delegated children are ordinary chats. */
export interface SessionKindDefinition {
  /** Session purpose the package creates these chats with
   *  (`ConversationSeed.purpose`). */
  purpose: string;
  /** Short accessible name of the kind ("Music video"). */
  label: string;
  /** Semantic icon key, as in a package descriptor (`"clapperboard"`). */
  icon: string;
  /** Workspace surface the chat opens in; registered by the same package. */
  surface: string;
  /** Host-bound owner package id; package callers omit it. */
  ownerPackageId?: string;
}

/** An extra action beside Continue while a person chooses messages of a
 *  conversation between people. The host draws the button. */
export interface ConversationSelectionAction {
  /** Unique within the shell; prefix it with the package id. */
  id: string;
  label(): string;
  order?: number;
  /** Whether the current choice suits it. The host already disables it while
   *  nothing is chosen. */
  enabled?(seqs: readonly number[]): boolean;
  run(selection: {
    sessionId: string;
    /** Chosen `person/message` seqs in conversation order. */
    seqs: readonly number[];
    /** Leaves the selection mode, once the action no longer needs it. */
    done(): void;
  }): void;
}

/** The host's "start a session from this conversation" dialog, prefilled. The
 *  person still reviews it, picks the model and confirms. */
export interface ConversationStartRequest {
  /** The conversation. */
  sessionId: string;
  sourceSeqs: readonly number[];
  title?: string;
  /** Prefills the instruction. */
  prompt?: string;
  /** Preselects the project of a conversation that belongs to none. */
  projectId?: string;
  /** Whom the new chat starts shared with: the conversation's people (the
   *  default, as the person's own Start session) or nobody, a private chat. */
  participants?: "conversation" | "none";
  /** The start's idempotency key. A repeat with the same key in the same
   *  conversation answers the session already started instead of making
   *  another. Absent: the dialog makes one per request intent. */
  clientOperationId?: string;
  /** The new session exists. */
  onStarted?(sessionId: string): void;
}

export interface WebErrorAction {
  label: string;
  run(): void | Promise<void>;
}

/** What a transient notification is about. The kind picks its glyph, tone,
 *  default lifetime and whether the stack announces it assertively (`error`)
 *  or politely (everything else). */
export type WebNotificationKind =
  | "error"
  | "warning"
  | "success"
  | "info"
  | "progress"
  | "update"
  | "news"
  | "hint";

export type WebNotificationDismissReason = "user" | "timeout" | "programmatic" | "overflow";

export interface WebNotificationAction {
  label: string;
  run(): void | Promise<void>;
  /** The one emphasized action (at most one per notification). */
  primary?: boolean;
  /** A host `ui` icon component (e.g. `host.ui.components`' icon set). */
  icon?: ComponentType<{ size?: number; strokeWidth?: number; "aria-hidden"?: boolean }>;
  /** Draw only the icon; `label` becomes its accessible name. */
  iconOnly?: boolean;
  busy?: boolean;
  disabled?: boolean;
  /** Leave the notification open after the action runs (default: it closes). */
  keepOpen?: boolean;
}

/** One transient notification (`host.notifications.show`). */
export interface WebNotificationInput {
  /** Stable id: showing the same id again replaces that notification in place.
   *  A package's ids live in its own namespace; it can only reach its own. */
  id?: string;
  kind: WebNotificationKind;
  title: string;
  body?: ReactNode;
  /** A short monospace excerpt under the body (e.g. the last lines of output). */
  excerpt?: string;
  /** Replaces the kind's glyph (e.g. a package mark). */
  icon?: ReactNode;
  actions?: readonly WebNotificationAction[];
  /** 0..1 shows a determinate bar; `null` on a `progress` kind shows activity. */
  progress?: number | null;
  /** Lifetime in ms, or "sticky" to stay until dismissed. Defaults per kind. */
  duration?: number | "sticky";
  /** Whether the person can close it (button, swipe, Escape). Default true. */
  dismissible?: boolean;
  /** Accessible name of the close control (default "Dismiss notification"). */
  dismissLabel?: string;
  /** Extra `data-*` attributes on the card, for package styling hooks/tests.
   *  Keys must match `/^[a-z0-9-]+$/`; other keys are dropped. */
  data?: Readonly<Record<string, string>>;
  onDismiss?(reason: WebNotificationDismissReason): void;
}

export type WebNotificationPatch = Partial<Omit<WebNotificationInput, "id" | "kind">> & {
  kind?: WebNotificationKind;
};

export interface WebNotificationHandle {
  readonly id: string;
  update(patch: WebNotificationPatch): void;
  dismiss(): void;
}

/** A package-owned durable UI preference. The host validates JSON and mirrors
 * the value through the account settings transport; the package owns parsing,
 * local caching, and its subscription lifecycle. */
export interface WebUiPreferenceAdapter {
  read(): unknown;
  write(value: unknown): void;
  subscribe(listener: () => void): Unregister;
}

/** Where a fenced Markdown block renders. `blockKey` is stable for one block
 * of one message across re-renders and streaming, so it keys presentation-only
 * state (sort, selection); it is not a durable identifier. */
export interface MarkdownFenceContext {
  blockKey: string;
  projectId?: string;
  sessionId?: string | null;
  /** True only for an agent's answer in the conversation. Absent for files,
   *  issue and pull request text, user prompts and every other surface: a
   *  renderer that runs code must wait for a click there. */
  conversation?: boolean;
  /** In an agent's answer: the text of the first user message after that
   *  answer, once there is one. A renderer whose buttons send messages can
   *  recognise its own reply and show itself answered after a reload. It is
   *  canonical history, so it survives reloads; absent everywhere else. */
  reply?: string;
}

export interface MarkdownFenceRendererProps {
  /** The fence info-string language, lowercase. */
  lang: string;
  /** Fence body the package parses. When the opening line carries extra
   * info-string tokens after the language (e.g. `ui steps Plan`), the host
   * folds them in as the first line (`text` keeps that folding for older
   * renderers); `info` carries the same tokens separately. */
  text: string;
  /** The raw info string after the language (everything after the first
   * whitespace run on the opening fence line), or `""` when there is none.
   * When it is non-empty, `text` starts with exactly `info` + `"\n"` unless
   * the body is empty, in which case `text` is exactly `info`. Prefer this over
   * guessing from `text`; it is `undefined` on older hosts. */
  info?: string;
  /** False while the closing marker has not arrived (streaming). */
  closed: boolean;
  context: MarkdownFenceContext;
  /** The host's own code-block rendering of the same fence, for a
   * "show as text" toggle and as the package's invalid-input fallback. */
  source: ReactNode;
}

/** A package renderer for fenced Markdown blocks of the given languages. The
 * host keeps built-in fences (`mermaid`, `json`) and refuses a language
 * another package already owns. A renderer that throws falls back to `source`. */
export interface MarkdownFenceRegistration {
  languages: readonly string[];
  component: ComponentType<MarkdownFenceRendererProps>;
  ownerPackageId?: string;
}

/** What a fence renderer hands an action: the block as the person sees it. */
export interface MarkdownFenceActionInput {
  /** The fence language, lowercase. */
  lang: string;
  /** The block's own title. */
  title: string;
  /** The content the block shows (for `page`, its HTML), which is not always
   *  the fence text: a block may have loaded it from a project file. */
  content: string;
  /** That project-relative file, when the fence named one. */
  from?: string;
  context: MarkdownFenceContext;
}

/** A button one package adds to the blocks another package renders, for
 *  example "Save as app" on a `page`. The host only keeps the list: the
 *  renderer of the language decides where the buttons go and calls `run`
 *  from the person's click, never on its own. A renderer that shows no
 *  actions is valid, so an action must not be the only way to a feature. */
export interface MarkdownFenceAction {
  /** Unique among actions; a second registration of the id replaces nothing
   *  and is refused. */
  id: string;
  languages: readonly string[];
  /** Read at render time, so it follows the language. */
  label(): string;
  icon: WebIconComponent;
  order?: number;
  /** A one-shot action. An action has `run`, `Layer`, or both; one with
   *  neither is refused. */
  run?(input: MarkdownFenceActionInput): void | Promise<void>;
  /** A mode instead of a one-shot: the renderer keeps the button pressed
   *  while the mode is on and mounts `Layer` over the block's content. The
   *  layer stays mounted while the mode is off, so what it drew stays visible;
   *  `run`, when also given, is not called for the toggle. A renderer that
   *  cannot mount layers shows no button for a layer-only action. */
  Layer?: ComponentType<MarkdownFenceLayerProps>;
  ownerPackageId?: string;
}

/** An element of a block's content, as the renderer reports it to a layer.
 *  Text comes from content an agent wrote: treat it as data. */
export interface MarkdownFenceElement {
  /** Locator inside the block's document, good for `locate` while the
   *  content does not change. */
  path: string;
  /** Lowercase tag name. */
  tag: string;
  role?: string;
  /** Visible text or accessible name, shortened. */
  text?: string;
  /** The element's box in CSS pixels from the layer's top-left corner. */
  rect: { x: number; y: number; width: number; height: number };
}

/** How a layer looks into content it cannot touch (a sandboxed frame). */
export interface MarkdownFenceInspector {
  /** The element under a point given in CSS pixels from the layer's top-left
   *  corner; null when there is none or the content does not answer. */
  elementAt(x: number, y: number): Promise<MarkdownFenceElement | null>;
  /** Where elements found earlier are now, in the order asked; null for one
   *  that is gone. */
  locate(paths: readonly string[]): Promise<readonly (MarkdownFenceElement | null)[]>;
  /** The content moved or changed size (scroll, resize, reload): boxes a
   *  layer holds may be stale. */
  subscribe(listener: () => void): Unregister;
}

export interface MarkdownFenceLayerProps {
  input: MarkdownFenceActionInput;
  /** True while the person has the mode on. */
  active: boolean;
  /** Turn the mode off. */
  exit(): void;
  /** Null when the renderer cannot look into the content right now (the
   *  block shows its source, or has not started). */
  inspector: MarkdownFenceInspector | null;
}

/** A package's way to group the session lists. Pure functions of a session
 *  and the package's own state: the host draws the headings and rows. */
export interface SessionGroupingDefinition {
  /** Stable id; the person's choice is saved under it. */
  id: string;
  /** Shown in the "Group by" menu. */
  label: string;
  /** The group a session belongs to; one per session. */
  keyOf(session: SessionProjection): string;
  /** Heading for a key (the key itself when omitted); null draws none. */
  labelOf?(key: string): string | null;
  /** Group position, lower first (first appearance when omitted). */
  rankOf?(key: string): number;
  /** Called when the state behind keyOf changes, so the list re-sorts. */
  subscribe?(listener: () => void): Unregister;
}

/** One container (for example a folder) in a project's session list. */
export interface SessionContainer {
  /** Stable key, unique within the project. */
  key: string;
  /** The enclosing container's key; absent at the top level. A key that is
   *  not among the project's containers puts it at the top level. */
  parentKey?: string;
  label: string;
}

/** A package's way to file a project's chats into nested, collapsible
 *  containers drawn at the top of the project's session list, above the
 *  loose chats (which keep the person's "Group by" and sort). Pure reads of
 *  the package's own state: the host draws the headings, rows, counts,
 *  collapse state and drag-and-drop, and mounts `sidebar.container.actions`
 *  on each heading. One definition is active at a time (the first
 *  registered). While the person searches, the lists are flat. */
export interface SessionContainerDefinition {
  id: string;
  /** The project's containers, parents before children, in display order.
   *  An empty list (or one not loaded yet) draws no containers. */
  containersOf(projectId: string): readonly SessionContainer[];
  /** The key of the container a chat sits in; undefined, or a key that is not
   *  among its project's containers, leaves the chat loose. */
  containerOf(session: SessionProjection): string | undefined;
  /** The summaries filter listing the chats filed directly in a container.
   *  With it, an open container whose older chats the project list has not
   *  loaded yet offers to load them; without it, a container shows only the
   *  loaded chats. */
  pageQuery?(projectId: string, containerKey: string): Pick<SessionSummaryQuery, "folderId"> | undefined;
  /** Chats dragged onto a container heading; the package files them. */
  drop?(projectId: string, containerKey: string, sessionIds: readonly string[]): void;
  /** The core chat folder (`SessionFolderDto.id`) a container is, when it is
   *  one. With it, the heading drags onto the composer as a mention of that
   *  folder, and the agent is told what the folder holds. */
  folderIdOf?(projectId: string, containerKey: string): string | undefined;
  /** Called when the containers or the filing change, so the lists redraw. */
  subscribe?(listener: () => void): Unregister;
}

/** What a client diagnostic event is about. */
export type ClientDiagnosticKind = "sync" | "route" | "send" | "lifecycle" | "viewport" | "console" | "error" | "http";
export type ClientDiagnosticValue = string | number | boolean | null;

/** One entry of the host's local client diagnostics ring. The host redacts
 *  it when it is recorded: no message or draft text, request bodies or
 *  headers, query strings, home-directory names or token-like strings. */
export interface ClientDiagnosticEvent {
  /** Monotonic within this page. */
  seq: number;
  /** `Date.now()` when recorded. */
  at: number;
  kind: ClientDiagnosticKind;
  /** What happened within the kind, e.g. `close`, `keyboard`, `warn`. */
  name: string;
  data?: Readonly<Record<string, ClientDiagnosticValue>>;
}

/** A point-in-time summary of this client, assembled on demand. Carries ids
 *  and states only, never message or draft text. */
export interface ClientDiagnosticSnapshot {
  at: number;
  build: string;
  platform: "ios" | "android" | "desktop" | "browser";
  userAgent: string;
  route: { page: string | null; path: string };
  activeSession: { id: string; status: string; lastSeq: number | null } | null;
  sync: {
    status: string;
    reconnects: number;
    lastClose: { code: number; reason: string; at: number } | null;
    lastFrameAt: number | null;
  };
  sends: Array<{ id: string; state: string }>;
  visibility: "visible" | "hidden";
  viewport: { height: number; keyboardInset: number; keyboardOpen: boolean; offsetTop: number };
  appearance: { density: string; motion: string; fontSize: string };
  memory: { usedJSHeapSize: number; jsHeapSizeLimit: number } | null;
  /** Errors seen on this page, with the newest few (at most 5). */
  errors: { count: number; recent: ClientDiagnosticEvent[] };
}

export interface WebPackageHost {
  /** Markdown extension seams. Optional for older hosts. */
  markdown?: {
    registerFence(registration: MarkdownFenceRegistration): Unregister;
    /** Add a button to the blocks of some languages. Optional for older hosts. */
    registerFenceAction?(action: MarkdownFenceAction): Unregister;
    /** The actions for `lang`, ordered. The same array until the list changes,
     *  so it can be a `useSyncExternalStore` snapshot. */
    fenceActions?(lang: string): readonly MarkdownFenceAction[];
    subscribeFenceActions?(listener: () => void): Unregister;
  };
  slots: {
    register(registration: SlotRegistration): Unregister;
    list(slot: UiSlot): Array<{ id: string; order: number; meta?: Readonly<Record<string, unknown>> }>;
    /** Called after any slot's contributions change, for a package that reads a
     *  data-only slot. Optional for older hosts. */
    subscribe?(listener: () => void): Unregister;
  };
  widgets: {
    register(pluginId: string, definition: WidgetDefinition): Unregister;
    registerPlugin(plugin: WidgetPlugin): Unregister;
  };
  surfaces: {
    register(definition: SurfaceDefinition): Unregister;
    /** Whether a package window with this id is registered right now, so a
     *  package that only offers a way into another package's window renders
     *  no control while it is absent. Optional for older hosts; a missing
     *  answer means unknown. */
    has?(surfaceId: string): boolean;
  };
  /** Package pages shown in place of Chat. Optional for older hosts. */
  pages?: {
    register(definition: PageDefinition): Unregister;
    /** Whether a page with this id is registered right now. A package that
     *  merely offers a way in (for example "browse the catalog") asks first,
     *  so the control disappears with the page instead of doing nothing.
     *  Optional for older hosts; treat a missing answer as "unknown". */
    has?(pageId: string): boolean;
  };
  /** Project templates the creation wizard offers. Optional for older hosts. */
  projectTemplates?: {
    register(definition: ProjectTemplateDefinition): Unregister;
    /** The template a project was created from, when it is registered right now. */
    of?(projectId: string): ProjectTemplateDefinition | undefined;
  };
  capabilities: {
    register(definition: CapabilityDefinition): Unregister;
    /** Re-render consumers when a registered capability's `available()`
     *  result changes without replacing the descriptor. */
    notify(): void;
    /** Where a registered capability sits in the active project: its
     *  resolved tier and whether it has a rail home. `null` if unknown.
     *  Optional for older hosts. */
    placement?(id: string): { tier: CapabilityTier; onRail: boolean } | null;
    /** Put a capability on the right rail (`more`), the top rail (`primary`)
     *  or take it off every rail (`technical`; it stays searchable). Acts on
     *  the active project's synced layout, like the rail editor. */
    place?(id: string, tier: CapabilityTier): void;
    /** Notified when any capability's placement may have changed. */
    subscribePlacement?(listener: () => void): Unregister;
  };
  settings: {
    registerPage(definition: SettingsPageDefinition): Unregister;
    registerItems(items: SettingsSearchItem[]): Unregister;
  };
  preferences: {
    register(id: string, adapter: WebUiPreferenceAdapter): Unregister;
  };
  /** Package onboarding tours shown by the shell's settings overlay. Optional
   *  for older hosts; package entries should feature-detect it. */
  onboarding?: {
    registerTour(tour: PackageOnboardingTour): Unregister;
    /** Adds a step to the first-open interface tour. Optional for older
     *  hosts; feature-detect it. */
    registerShellIntroStep?(step: ShellIntroStepContribution): Unregister;
    /** Open a registered tour now, whatever its skip flags (the person asked
     *  for it, or it carries news). False when none is registered or another
     *  tour or spotlight is open. Optional; feature-detect it. */
    openTour?(packageId: string, options?: {
      /** How it closed: `dismiss` (Esc, outside click: show it again next
       *  time), `skip`/`skip-all`/`done`, or `show` (the person left for a
       *  step's spotlight). `step` is the step on screen when it closed. */
      onClose?(reason: "dismiss" | "skip" | "skip-all" | "done" | "show", step: number): void;
    }): boolean;
    /** Point at real controls with arrows and captions, one step at a time.
     *  False when there are no steps or another guide is open. Optional;
     *  feature-detect it. */
    spotlight?(steps: readonly PackageOnboardingSpotlightStep[], options?: {
      /** `done` after the last step, `skip` for Skip, Esc or another overlay
       *  taking over. `step` is the step on screen when it ended. */
      onClose?(reason: "done" | "skip", step: number): void;
    }): boolean;
    /** Pin a "New" mark on the interface until the returned function runs.
     *  Optional; feature-detect it. */
    badge?(badge: OnboardingBadge): Unregister;
    /** What a `[label](polyth://guide/<id>)` link in any message opens (an
     *  agent offering "Show me"). `id` is `name` or `scope/name`, lowercase
     *  `[a-z0-9._-]`; the same id replaces the earlier handler. An id nobody
     *  registered renders as plain text. Optional; feature-detect it. */
    guideLink?(id: string, open: () => boolean): Unregister;
    /** Register a place a guide step can open first (`step.place`), such as
     *  one tab of a page: `<your package id>/<place>`. `open` returns false
     *  when it cannot be shown now. Optional; feature-detect it. */
    guidePlace?(id: string, open: () => boolean): Unregister;
    /** The kind of interface on screen now, for news about one of them only.
     *  Optional; feature-detect it. */
    device?(): "phone" | "desktop";
    /** Fetch the drawings announcement cards carry (`media` patterns), so a
     *  window that opens by itself never opens with an empty picture. Settles
     *  when they are here or could not be fetched. Optional; feature-detect it. */
    loadDrawings?(): Promise<void>;
  };
  projectSettings: {
    register(contribution: ProjectSettingsContribution): Unregister;
    list(projectId: string): readonly ProjectSettingsContribution[];
    subscribe(listener: () => void): Unregister;
    /** Open a project dialog at an optional registered contribution. */
    open?(projectId: string, contributionId?: string): void;
  };
  projectContext: {
    register(contribution: ProjectContextContribution): Unregister;
  };
  reducers: {
    register<State = unknown>(eventType: string, reducer: WebEventReducer<State>): Unregister;
  };
  store: {
    getSnapshot(): WebStoreSnapshot;
    subscribe(listener: () => void): Unregister;
    select<T>(selector: (snapshot: WebStoreSnapshot) => T): T;
  };
  /** This client's own diagnostics: a local ring of redacted events and an
   *  on-demand snapshot. The host keeps them in page memory and sends them
   *  nowhere; a package that forwards them owns the person's consent for it.
   *  Optional for older hosts; feature-detect it. */
  diagnostics?: {
    /** The listener first receives the ring's current events, oldest first,
     *  then every new one. */
    subscribe(listener: (event: ClientDiagnosticEvent) => void): Unregister;
    snapshot(): ClientDiagnosticSnapshot;
  };
  executionDraft: {
    get(projectId: string): DraftExecutionConfig;
    update(projectId: string, patch: Partial<DraftExecutionConfig>): DraftExecutionConfig;
    clear(projectId: string): void;
    subscribe(listener: () => void): Unregister;
  };
  sessions: {
    upsert(session: SessionProjection): void;
    get(sessionId: string): SessionProjection | undefined;
    events(sessionId: string): readonly SessionEvent[];
    subscribe(listener: () => void): Unregister;
    /** Observe newly ingested canonical events. Events are delivered after
     * the host store accepts them and are never a substitute for durable
     * session history. Package UI uses this for presentation-only reactions
     * such as revealing a surface before a tool's permission/mutation. */
    subscribeEvents(listener: (event: SessionEvent) => void): Unregister;
    /** Present sessions of this `purpose` (and their delegated children) in
     *  the package's own UI instead of the ordinary session lists — for
     *  example an agent's runs, read from its diary. Opening such a session
     *  is unchanged. Optional for older hosts. */
    claimListing?(purpose: string): Unregister;
    /** Add what the package's own work does to each project's status mark
     *  (the rail tile and the tree row): the sessions it claims with
     *  `claimListing` are left out of the counts, so it reports them here in
     *  its own terms. Optional for older hosts. */
    contributeProjectStatus?(source: ProjectStatusSource): Unregister;
    /** Give the chats this package starts with a `purpose` a kind of their
     *  own: an icon in the ordinary session lists and a surface they open in
     *  (see `SessionKindDefinition`). Optional for older hosts. */
    registerKind?(kind: SessionKindDefinition): Unregister;
    /** Show a pressed notification of a session this package started (its
     *  `origin.source` is the package id) on the package's own page, such as
     *  an agent's, instead of the bare session. Optional for older hosts. */
    registerNoticeOpener?(opener: NoticeOpenerDefinition): Unregister;
    /** Offer a way to group the session lists (their "Group by" menu).
     *  Optional for older hosts. */
    registerGrouping?(grouping: SessionGroupingDefinition): Unregister;
    /** File a project's chats into containers drawn at the top of its
     *  session list (see `SessionContainerDefinition`). Optional for older
     *  hosts. */
    registerContainers?(containers: SessionContainerDefinition): Unregister;
    /** Open a container heading, and the ones around it, in the session
     *  lists, so chats just filed there are in view. Optional for older
     *  hosts. */
    revealContainer?(projectId: string, containerKey: string): void;
  };
  /** The host's reading of a tool call, as the timeline cards show it.
   *  Optional for older hosts; package entries should feature-detect it. */
  execution?: {
    describe(tool: string, input: Readonly<Record<string, unknown>>): ToolActivityDescription;
  };
  /** Canonical composer/session handoff. Package UI never reaches into the
   * shell store or composer event bus directly. */
  conversation: {
    insert(text: string): void;
    /** Bring the chat composer into view and focus it: closes a package layer
     * that covers the chat (a phone or full-screen window) and leaves a side
     * window open. For "Go to message" after an insert. Optional for older hosts. */
    revealComposer?(): void;
    startNewSession(projectId: string, seed?: ConversationSeed): void;
    /** Show a chat. `back: true` is for a link in a message or on a page: the
     * chat's header then leads Back to the page or chat on screen now. Leave it
     * out where the chat is chosen from a list; an older host ignores it. */
    openSession(sessionId: string, options?: { back?: boolean }): Promise<void>;
    /** The host's own conversation (its timeline and a composer) for one session,
     * filling its container; the package owns height and any sheet. Reading
     * follows `openSession`: a session that is absent or not the reader's shows
     * a neutral empty state. Safe to mount while the same session is open in the
     * chat. Optional for older hosts; feature-detect it. */
    View?: ComponentType<ConversationViewProps>;
    /** Add an action to the conversation message selection bar. Optional for
     * older hosts. */
    registerSelectionAction?(action: ConversationSelectionAction): Unregister;
    /** Open the start-session dialog over the conversation on screen. False
     * when it cannot be opened (not a conversation the reader may work in, or
     * no messages). Optional for older hosts. */
    openConversationStart?(request: ConversationStartRequest): boolean;
    /** Reveal a visible canonical message, paging older history if needed.
     * False means the target could not be displayed. Optional for older hosts. */
    revealEvent?(sessionId: string, eventSeq: number, options?: {
      focus?: boolean;
      signal?: AbortSignal;
      /** Text inside the message to land on and light for a moment. The message
       *  alone is shown when the text is no longer in it. */
      passage?: string;
    }): Promise<boolean>;
    /** Send text to a conversation without the composer. While a turn runs,
     * `queue` waits behind it, `interrupt` stops it and sends, and `steer`
     * adds the text to the running turn (a harness that cannot steer stops
     * the turn and sends it instead). `steer` is absent on older hosts, which
     * treat it as a plain send. */
    send(sessionId: string, text: string, options?: { delivery?: "normal" | "queue" | "interrupt" | "steer" }): Promise<boolean>;
    /** Stream a spoken transcript into the mounted composer as a run-scoped
     * span (a draft, never a canonical turn). False when no composer took it.
     * Optional for older hosts. */
    dictate?(update: ComposerDictationUpdate): boolean;
    /** Send the mounted composer's draft exactly as its Send control would:
     * same target, new-session creation, model, attachments and follow-up
     * delivery. True means a composer accepted the request; admission is still
     * asynchronous and a refusal surfaces in that composer. Never queued for a
     * later composer. `delivery` chooses the follow-up mode while a turn runs
     * (the user's setting otherwise). Optional for older hosts. */
    submitDraft?(options?: { delivery?: "queue" | "steer" | "interrupt" }): boolean;
    /** Store a file in the project's inbox and add it to a message draft as
     * an ordinary attachment: it shows in the composer's tray, the person can
     * remove it, and it leaves with their next Send. Never sends. Refused
     * past the per-message limit. Optional for older hosts. */
    attachFile?(target: ConversationDraftTarget, file: File, options?: { name?: string }): Promise<ConversationAttachResult>;
    /** Take one attachment out of a draft (the stored copy stays). A no-op
     * for an id that is not there. Optional for older hosts. */
    detachAttachment?(target: ConversationDraftTarget, id: string): void;
    /** The files waiting in a draft. The same array until the draft changes,
     * so it can be a `useSyncExternalStore` snapshot; pair it with
     * `subscribeDraftAttachments`. An attachment that is gone was sent or
     * removed. Optional for older hosts. */
    draftAttachments?(target: ConversationDraftTarget): readonly ConversationDraftAttachment[];
    subscribeDraftAttachments?(target: ConversationDraftTarget, listener: () => void): Unregister;
  };
  /** Host media viewer extension seams. Optional for older hosts. */
  media?: {
    /** Add a mode to the host's image viewers. */
    registerViewerMode(mode: MediaViewerMode): Unregister;
    /** The registered modes, ordered. The same array until the list changes. */
    viewerModes(): readonly MediaViewerMode[];
    subscribeViewerModes(listener: () => void): Unregister;
  };
  navigation: {
    setActiveView(view: string): void;
    openSettingsPage(pageId: string, target?: SettingsNavigationTarget): void;
    openWorkspacePane(surfaceId: string, resource?: string): boolean;
    closeWorkspacePane(): void;
    /** Open a workspace window in a browser or desktop window of its own,
     * showing `resource`. Every (window, resource) pair has its own window, and
     * asking again brings it forward. False when the browser blocked it or no
     * such window is registered. Optional for older hosts. */
    openPaneWindow?(surfaceId: string, resource: string): boolean;
    /** In a window opened by `openPaneWindow`: the name that window carries
     * (its title bar and the task switcher), or null for the surface's own
     * title. Ignored in every other window. Optional for older hosts. */
    setPaneWindowTitle?(title: string | null): void;
    /** The resource this window was opened for by `openPaneWindow`, or null in
     * every other window. A surface uses it to show that one thing with no
     * way back to its own list. Optional for older hosts. */
    paneWindowResource?(): string | null;
    /** Show a registered page in place of Chat, as opening a chat from the
     * navigator does. `projectId` first switches the workspace to that
     * project. False when no such page is registered. Optional for older
     * hosts. */
    openPage?(pageId: string, resource?: string | null, options?: { projectId?: string }): boolean;
    /** Return the canvas to Chat. */
    closePage?(): void;
    openRailSurface(surfaceId: string): void;
    setOverlay(overlay: string | null): void;
    /** Canonical resource navigation: every file/artifact/diff open lands here. */
    openResource(ref: ResourceRef, options?: OpenResourceOptions): void;
    revealResource(ref: ResourceRef): void;
  };
  workbench: {
    profiles: {
      register(definition: WorkbenchProfileDefinition): Unregister;
      list(): readonly WorkbenchProfileSummary[];
    };
    activateProfile(profileId: string): boolean;
    getProfileSession(profileId: string): string | null | undefined;
    getActiveProfile(): WorkbenchProfileSummary;
    getSnapshot(): WorkbenchSnapshot;
    subscribe(listener: () => void): Unregister;
    openSurface(surfaceId: string, options?: OpenSurfaceOptions): boolean;
    closeSurface(surfaceId: string): void;
    moveSurface(surfaceId: string, region: WorkbenchRegion): boolean;
    swapSurfaces(surfaceId: string, otherSurfaceId: string): boolean;
    setPresentation(surfaceId: string, presentation: WorkbenchPresentation): boolean;
    resetProfileLayout(profileId?: string): void;
  };
  resources: {
    drag?(transfer: Pick<DataTransfer, "setData" | "getData">, resource: ResourceRef, options?: ResourceDragOptions): void;
    registerProvider(provider: ResourceProvider): Unregister;
    getProvider(scheme: string): ResourceProvider | undefined;
    describe(ref: ResourceRef): ResourceDescriptor | null;
    key(ref: ResourceRef): string;
    notifyMoved(from: ResourceRef, to: ResourceRef): void;
    notifyRemoved(ref: ResourceRef): void;
    documents: {
      open(ref: ResourceRef): ResourceDocumentHandle;
      isDirty(ref: ResourceRef): boolean;
      subscribe(listener: () => void): Unregister;
    };
  };
  ui: {
    icons: WebLegacyIcons;
    Dialog: ComponentType<WebDialogProps>;
    Slot: ComponentType<{ slot: UiSlot; context?: Record<string, unknown>; customizable?: boolean }>;
    components: Readonly<{
      Button: WebUiComponent<WebButtonProps>;
      IconButton: WebUiComponent<WebIconButtonProps>;
      Menu: WebUiComponent<WebMenuProps>;
      Tabs: WebUiComponent<WebTabsProps>;
      TextInput: WebUiComponent<WebInputProps>;
      Textarea: WebUiComponent<WebTextareaProps>;
      Checkbox: WebUiComponent<WebCheckboxProps>;
      Select: WebUiComponent<WebSelectProps>;
      EmptyState: WebUiComponent<WebEmptyStateProps>;
      MarkdownDoc: WebUiComponent<Record<string, unknown>>;
      FolderPicker?: WebUiComponent<WebFolderPickerProps>;
      ResourceLink?: WebUiComponent<WebResourceLinkProps>;
      WorkspaceSurfaceHeader?: WebUiComponent<WebWorkspaceSurfaceHeaderProps>;
      /** A row above the composer that grows in and folds away instead of
       *  popping the composer; it keeps its last content while it closes.
       *  Optional for older hosts. */
      ComposerNoticeRow?: WebUiComponent<{ open: boolean; children?: ReactNode }>;
      /** The chat composer's card with one field and Send, in every theme the
       *  chat's composer has. Optional for older hosts. */
      Composer?: WebUiComponent<WebComposerProps>;
      /** The framed dialog with a footer row. Optional for older hosts. */
      Dialog?: WebUiComponent<WebFramedDialogProps>;
      Switch?: WebUiComponent<WebSwitchProps>;
      Spinner?: WebUiComponent<WebSpinnerProps>;
      Badge?: WebUiComponent<WebBadgeProps>;
      Notice?: WebUiComponent<WebNoticeProps>;
      Skeleton?: WebUiComponent<WebSkeletonProps>;
      TabPanel?: WebUiComponent<WebTabPanelProps>;
      Icon?: WebUiComponent<WebIconProps>;
      Picker?: WebUiComponent<WebPickerProps>;
      SettingsRow?: WebUiComponent<WebSettingsRowProps>;
      SettingsSection?: WebUiComponent<WebSettingsSectionProps>;
      MediaViewer?: WebUiComponent<WebMediaViewerProps>;
      NavigatorRow?: WebUiComponent<WebNavigatorRowProps>;
    }>;
    /** Action glyph components (see `WEB_ICON_NAMES`). Optional for older
     *  hosts; `icons` keeps the legacy domain marks. */
    iconSet?: WebIconSet;
    /** The ids `Tabs` gives a tab and its panel for one `idBase`. */
    tabIds?: {
      tab(idBase: string, id: string): string;
      panel(idBase: string, id: string): string;
    };
    /** The host confirmation alert; resolves true when the person confirms. */
    confirm?(message: string, options?: { title?: string; confirmLabel?: string; destructive?: boolean }): Promise<boolean>;
    syntax: {
      highlight(code: string, language: string): string;
      languageForPath(path: string): string;
    };
    /** React hook for a package window with an inner level (a list and one
     *  item). Pass the step back to the list while the item is shown, else
     *  null. Returns true when the window's own Back (the phone layer) now
     *  performs that step: hide the content's back control then. Returns
     *  false outside a window or on a wide layout. Optional for older hosts. */
    useWindowBack?(handler: (() => void) | null): boolean;
    locale: {
      get(): string;
      translate(key: string, values?: Record<string, string | number>): string;
    };
  };
  errors: {
    friendly(action: string, cause: unknown): string;
    /** Host-owned transient error notice. Optional for compatibility with
     * older package hosts; packages keep contextual form errors in place.
     * `options.kind` (default "error") marks a calm word that is no failure. */
    show?(message: string, action?: WebErrorAction, options?: { kind?: "error" | "warning" | "info" }): void;
    /** The tab's last error notices (at most 10, oldest first): the time and
     *  the copyable report, or the words shown. For a bug report the person
     *  reviews before sending. Optional for older hosts. */
    recent?(): ReadonlyArray<{ time: string; text: string }>;
  };
  /** The single transient-notification standard (errors, results, updates,
   *  news, hints). Optional for older hosts; feature-detect it. Persistent
   *  records belong to the notification centre, not here. */
  notifications?: {
    show(input: WebNotificationInput): WebNotificationHandle;
    update(id: string, patch: WebNotificationPatch): boolean;
    dismiss(id: string): void;
  };
  handoffTargets: {
    register(registration: HandoffTargetRegistration): Unregister;
    list(): HandoffTargetRegistration[];
  };
  /** Composer contribution seam. Packages add their own items and paste
   *  handlers; the host owns the composer UI and ordering. Optional for older
   *  hosts — packages should feature-detect it. */
  composer?: {
    registerAddMenuItem(item: ComposerAddMenuItem): Unregister;
    registerPasteHandler(handler: ComposerPasteHandler): Unregister;
    /** Register an awaited post-creation step for the composer's new session.
     *  Optional for older hosts; feature-detect it. */
    registerSessionCreatedHook?(hook: ComposerSessionCreatedHook): Unregister;
    /** Register a server start-step payload for the composer's new chat.
     *  Optional for older hosts; feature-detect it and fall back to
     *  `registerSessionCreatedHook`. */
    registerSessionStartExtension?(extension: ComposerSessionStartExtension): Unregister;
    listAddMenuItems(): readonly ComposerAddMenuItem[];
    listPasteHandlers(): readonly ComposerPasteHandler[];
    /** All registered session-created hooks in registration order. Optional for
     *  older hosts. */
    listSessionCreatedHooks?(): readonly ComposerSessionCreatedHook[];
    /** Register (or same-id replace) a composer mode. Optional for older
     *  hosts; feature-detect it. */
    registerMode?(mode: ComposerMode): Unregister;
    /** Registered modes, ordered by id. */
    listModes?(): readonly ComposerMode[];
    /** Ask the mounted composer of `sessionId` (any mounted composer when
     *  omitted) to enter `modeId`, or to leave its mode with `null`. True
     *  when a composer took the request. */
    setMode?(modeId: string | null, options?: { sessionId?: string }): boolean;
    /** The mode the mounted composer of `sessionId` is in, if any. Changes
     *  notify `subscribe` listeners. */
    activeMode?(sessionId: string | null): string | null;
    subscribe(listener: () => void): Unregister;
  };
}

export type WebPackageInstaller = () => Unregister;
export type WebPackageEntry = (host: WebPackageHost) => WebPackageInstaller;

export function defineWebPackage(entry: WebPackageEntry): WebPackageEntry {
  return entry;
}

export interface ApiTransportOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  onUnauthorized?: () => void;
  /** Reads that lose their connection are retried; `false` sends each once. */
  readRetry?: ReadRetryOptions | false;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

export interface ApiTransport {
  request<T>(path: string, init?: RequestInit): Promise<T>;
  get<T>(path: string, init?: RequestInit): Promise<T>;
  post<T>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
  put<T>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
  patch<T>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
  delete<T>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
}

export function createApiTransport(options: ApiTransportOptions = {}): ApiTransport {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const url = `${options.baseUrl ?? ""}${path}`;
    const response = options.readRetry === false
      ? await fetchImpl(url, init)
      : await fetchWithReadRetry(fetchImpl, url, init, options.readRetry);
    if (!response.ok) {
      if (response.status === 401) options.onUnauthorized?.();
      const text = await response.text().catch(() => "");
      let code: string | undefined;
      let diagnostics = {};
      const fallback = `HTTP ${response.status} ${response.statusText}`.trim();
      let message = text ? errorBodyText(text) || fallback : fallback;
      try {
        const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
        diagnostics = readErrorDiagnostics(parsed);
        if (typeof parsed.error === "string") code = parsed.error;
        if (typeof parsed.message === "string") message = parsed.message;
      } catch {
        // Preserve a non-JSON response as the diagnostic message.
      }
      throw Object.assign(new ApiError(message, response.status, code), diagnostics);
    }
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  };
  const withBody = (
    method: string,
    body: unknown,
    init?: RequestInit,
  ): RequestInit => ({
    ...init,
    method,
    headers: body === undefined
      ? init?.headers
      : { ...Object.fromEntries(new Headers(init?.headers)), "content-type": "application/json" },
    body: body === undefined ? init?.body : JSON.stringify(body),
  });
  return {
    request,
    get: (path, init) => request(path, { ...init, method: "GET" }),
    post: (path, body, init) => request(path, withBody("POST", body, init)),
    put: (path, body, init) => request(path, withBody("PUT", body, init)),
    patch: (path, body, init) => request(path, withBody("PATCH", body, init)),
    delete: (path, body, init) => request(path, withBody("DELETE", body, init)),
  };
}

export function friendlyError(action: string, cause: unknown): string {
  const raw = cause instanceof Error ? cause.message.trim() : String(cause).trim();
  const detail = errorBodyText(raw);
  return detail ? `${action}: ${detail}` : action;
}

/** Stable, scoped identity of a resource — independent of any view or placement. */
/** True while an input method (IME) is composing: Escape then closes the
 *  candidate list and Enter commits a candidate, so neither may close, submit
 *  or cancel anything. Takes a DOM event or a React synthetic event; keyCode
 *  229 covers engines whose events drop `isComposing`. */
export function isImeComposing(event: {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
} | null | undefined): boolean {
  if (!event) return false;
  return event.isComposing === true || event.keyCode === 229
    || event.nativeEvent?.isComposing === true || event.nativeEvent?.keyCode === 229;
}

export function resourceKey(ref: ResourceRef): string {
  if (ref.repositoryId !== undefined && ref.repositoryId !== "primary") return JSON.stringify([ref.scheme, ref.projectId, ref.sessionId, ref.repositoryId, ref.locator]);
  return `${ref.scheme}:${ref.projectId}:${ref.sessionId ?? "project"}:${ref.locator}`;
}
