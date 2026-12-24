/**
 * The chat, `<upkeep-chat>`: the page. It shows the selected coordinator's
 * current session, or, when a worker is picked in the left column, that
 * worker's transcript read-only, and the composer under it always addresses
 * the coordinator. It mounts once and stays: picking another coordinator,
 * opening a sheet or resizing only changes what it shows.
 *
 * A session's newest page is read with `sessions.transcript`, then
 * `sessions.follow` brings what the runner writes; a message written again
 * with the same id replaces that one. The list is virtualised, each message
 * is rendered once per change (by id and content), and the scroll position is
 * kept per session, with new output following the bottom while he's there.
 * Messages that asked him link to the Decisions sheet rather than drawing a
 * card here, since there is one Decisions section. Permissions are answered
 * here too: an open permission from this session, or from any agent it
 * started, at any depth (OpenCode's subagents and Upkeep's workers), is a card
 * at the foot of the transcript above the composer, the same card Decisions
 * draws, and while the Needs-you column isn't showing (collapsed, or a sheet
 * on a phone) every open permission is there. The agents the session started
 * itself are cards in the transcript where they started, live, each opening
 * its own chat when pressed.
 *
 * What he writes goes through the outbox: the composer hands each message
 * over, it shows as a pending bubble at the end of the transcript (a worker's
 * shown beside the coordinator's chat too, while it hasn't gone), goes out
 * one at a time in order, and stays until the transcript shows it, or, when it
 * didn't go, until he retries it or takes it back into the box. One that
 * didn't go never holds the ones behind it.
 */
import "@timmo001/groundwork-ui/define/gw-action-button.ts";
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-skeleton.ts";
import "./about.ts";
import "./composer.ts";
import "./menu.ts";
import "./model.ts";
import "./share.ts";
import "./viewer.ts";
import "../permission/list.ts";
import { ContextConsumer } from "@lit/context";
import { fadeIn } from "@timmo001/groundwork-ui/motion.ts";
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import { CopyFeedback } from "@timmo001/groundwork-ui/copy.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import { shareText } from "@timmo001/groundwork-pwa";
import type { ShellShare } from "@timmo001/groundwork-mobile/view";
import { VirtualizerController } from "@tanstack/lit-virtual";
import type {
  Coordinator,
  CoordinatorChange,
  CoordinatorNotFound,
  CoordinatorRetired,
} from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { pictureTypes } from "@upkeep/api/files";
import {
  type CoordinatorId,
  type SessionId,
  type WorkId,
} from "@upkeep/api/ids";
import type { MoveId } from "@upkeep/api/moves/Schema";
import { unauthorized } from "@upkeep/api/remote";
import type { Repository } from "@upkeep/api/repositories";
import type { NotDelivered } from "@upkeep/api/requests/Schema";
import {
  type FilePart,
  type CommandFailed,
  type ImagePart,
  type LinkFailed,
  type NoRunner,
  type Session,
  type SessionEnded,
  type SessionNotFound,
  type SkillsRefused,
  type TranscriptMessage,
  type TypedCommand,
  type WorkerOutdated,
  waitingStart,
} from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import type { Work } from "@upkeep/api/work/Schema";
import * as WorkService from "@upkeep/api/work/Service";
import {
  Cause,
  DateTime,
  Effect,
  Fiber,
  Match,
  Option,
  Predicate,
  Result,
  Stream,
} from "effect";
import {
  css,
  html,
  LitElement,
  nothing,
  type PropertyValues,
  render,
} from "lit";
import { keyed } from "lit/directives/keyed.js";
import { createRef, ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { Clock, memoised } from "../live/support.ts";
import {
  openContext,
  remoteContext,
  selectedContext,
  serverContext,
  sessionBarContext,
} from "../shell/contexts.ts";
import { heldContext, type OpenHeld } from "../shell/held.ts";
import { movingContext, type Moving } from "../shell/moves.ts";
import * as Actions from "../sessions/actions.ts";
import "../sessions/focus.ts";
import type { FocusDialog } from "../sessions/focus.ts";
import "../sessions/move.ts";
import type { MoveDialog } from "../sessions/move.ts";
import { menuItems, openItem, rowActionOf } from "../sessions/menu.ts";
import { type RowAction, RowMenu } from "../row-menu.ts";
import {
  elsewhereOf,
  holding,
  latest,
  machineLabel,
  namesOf,
  unreachableNote,
} from "../sessions/moves.ts";
import type { Remote } from "../shell/remote.ts";
import { storedToken, tokenKey } from "../shell/token.ts";
import {
  shareCoordinators,
  shareShortcutId,
  takePendingShares,
} from "../shell/share.ts";
import { homeContext } from "../shell/home.ts";
import { uuid } from "../shell/uuid.ts";
import { askingBy } from "../sessions/nav.ts";
import { fetchRepositories } from "../sessions/repositories.ts";
import { noteFor, reconnecting, type Connection } from "../sessions/watch.ts";
import { capitalised } from "../sessions/title.ts";
import { openWork } from "../sessions/tree.ts";
import {
  androidApp,
  openOutside,
  setLauncherShortcuts,
} from "../android-app.ts";
import { followGithubLink } from "../shell/github-link.ts";
import { Refused, serverOf } from "../shell/plain-http.ts";
import {
  phArrowClockwise,
  phArrowDown,
  phArrowSquareOut,
  phArrowsInLineVertical,
  phArrowsOutLineVertical,
  phCaretDown,
  phCaretLeft,
  phCaretUp,
  phCheck,
  phCopy,
  phFile,
  phInfo,
  phLink,
  phPencilSimple,
  phPuzzlePiece,
  phX,
} from "../icons.ts";
import type { About } from "./about.ts";
import type { MoreSelected } from "./menu.ts";
import type { ShareDialog } from "./share.ts";
import { agentsRow, agentStyles, type AgentsView } from "./agent-card.ts";
import { type Attached, sendingLabel, sizeLabel } from "./attachments.ts";
import { save, stored, upload } from "./files.ts";
import {
  askingUnder,
  cardOf,
  chainOf,
  parentsOf,
  placeAgents,
  sameKin,
  startedBy,
  startsOf,
} from "./agents.ts";
import {
  type Composer,
  type ComposerSend,
  type ComposerUpkeep,
  readDraft,
  writeDraft,
} from "./composer.ts";
import { sayOrStart } from "./deliver.ts";
import { type Display, readDisplay, watchDisplay } from "./display.ts";
import { readStreaming, watchStreaming } from "./streaming.ts";
import { stateWords } from "./lane.ts";
import { renderMarkdown } from "./markdown.ts";
import { filesOf, imagesOf, indexOf, sourceOf, withLinks } from "./images.ts";
import type { ImageViewer } from "./viewer.ts";
import {
  abandoned,
  commanded,
  decode,
  encode,
  enqueue,
  type Entry,
  mark,
  messageId,
  next as nextEntry,
  pending as pendingOf,
  remove,
  retried,
  sendTimeout,
  sentGrace,
  settle,
} from "./outbox.ts";
import { Catalogs, type Source } from "./catalogs.ts";
import { FromUpkeep } from "./from-upkeep.ts";
import { withoutItems } from "./items.ts";
import { exportSession } from "./export.ts";
import "../sessions/rename.ts";
import type { RenameDialog } from "../sessions/rename.ts";
import { enrich } from "./rich.ts";
import {
  applyMessage,
  empty,
  madeSince,
  mergeLatest,
  prependPage,
  saidText,
  textPrint,
  textWithSkills,
  type Transcript,
} from "./transcript.ts";
import {
  askedHeld,
  carried,
  entriesOf,
  indexHolding,
  onlyNotes,
  partsOf,
  spoken,
  type Turn,
} from "./turns.ts";
import {
  allOpen,
  foldKeys,
  workGroup,
  sendingRow,
  sentRow,
  workStyles,
  type WorkView,
} from "./work.ts";

type Status = "none" | "loading" | "live" | "ended" | "missing" | "unreachable";

/** What the chat knows of the session it shows. */
interface View {
  readonly status: Status;
  readonly session: Session | undefined;
  readonly work: Work | undefined;
  readonly transcript: Transcript;
  /** The session that took over from an ended one, when there is one. */
  readonly successor: Session | undefined;
  /** Every session of the same coordinator, by id, once read: the agents it started are found among them. */
  readonly family: ReadonlyMap<SessionId, Session> | undefined;
  /** The repositories each piece of open work touches, as the left column reads them for an agent's name. */
  readonly repos: ReadonlyMap<WorkId, ReadonlyArray<string>>;
}

/** The row he was reading, and how far below the top of the list the row's top sat, so it can be put back where it was. */
interface Place {
  readonly key: string;
  readonly top: number;
}

/** A session left behind, with where he had scrolled to, so switching back returns there. */
interface Kept {
  readonly view: View;
  readonly top: number;
  readonly pinned: boolean;
  readonly place?: Place;
}

/** How long a row he's reading is held in place after the last time it had to be moved, while rows around it are measured. */
const holdFor = 600;

/** The rows drawn in the list, top to bottom. */
const rowsOf = (scroller: HTMLElement) =>
  [...scroller.querySelectorAll(".row")].filter(
    (each) => each instanceof HTMLElement,
  );

/** A row held where it is, by its top, its foot, or something drawn inside it. */
interface Hold extends Place {
  readonly until: number;
  readonly foot?: boolean;
  /** What is held inside the row, and where the row's foot sat, which holds it until that's drawn. */
  readonly within?: { readonly selector: string; readonly end: number };
}

/** How long a place is held while older messages' rows are drawn, which can take a moment. */
const olderHoldFor = 3000;

/** What keeps its identity when older messages join its reply: what was said, and each step. */
const leaves = ["said", "tool", "thought", "system"] as const;

/** A row of one of the assistant's replies: the whole of it, or a stretch between what is drawn inside it. */
interface TurnRow {
  readonly key: string;
  readonly turn: Turn;
  readonly reply: Turn;
}

type Item =
  | { readonly key: string; readonly divider: SessionId }
  | { readonly key: string; readonly message: TranscriptMessage }
  | TurnRow
  | { readonly key: string; readonly agents: ReadonlyArray<SessionId> }
  | { readonly key: string; readonly pending: Entry };

/** The groups of work in the rows' replies. */
const groupsIn = (items: ReadonlyArray<Item>) =>
  items.flatMap((item) =>
    "turn" in item
      ? item.turn.blocks.filter((block) => block.kind === "work")
      : [],
  );

interface Rendered {
  readonly print: string;
  readonly html: string;
  readonly renders: number;
}

const none: View = {
  status: "none",
  session: undefined,
  work: undefined,
  transcript: empty,
  successor: undefined,
  family: undefined,
  repos: new Map(),
};

const loading: View = { ...none, status: "loading" };

const pageSize = 40;

/** Sessions kept in memory to switch back to. */
const keptSessions = 8;

const bottomGap = 48;

/** The window's width, in rem, from which the chat's controls in the header show as buttons; below it About, Start fresh and Compact are items in its menu, so the header stays one row. */
const buttonsFromRem = 56;

/** A message longer than this folds to a few lines, with Show more. */
const longChars = 1800;
const longLines = 28;

const isLong = (text: string) =>
  text.length > longChars || text.split("\n").length > longLines;

const time = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

/** A moment to the second, for when a machine went away. */
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** What the empty list says, by whether the session was read: an unreachable one wasn't, so it isn't shown as empty. */
const emptyNote = (status: Status) =>
  Match.value(status).pipe(
    Match.when("none", () => "Nothing to show yet."),
    Match.when(
      "unreachable",
      () => "This session couldn't be read before its machine went away.",
    ),
    Match.orElse(() => "No messages yet."),
  );

type SendError =
  | SessionNotFound
  | SessionEnded
  | NoRunner
  | CoordinatorNotFound
  | CoordinatorRetired
  | LinkFailed
  | NotDelivered
  | Refused
  | WorkerOutdated
  | SkillsRefused
  | CommandFailed;

const outboxKey = "upkeep.chat.outbox";

const storage = getStorage();

/** Why a message didn't go; a dropped link is a defect, so it has no error. */
const refusal = (name: string, error: SendError | undefined) =>
  Option.match(Option.fromNullishOr(error), {
    onNone: () => "Couldn't reach the server.",
    onSome: (known) =>
      // A file the server wouldn't take, or never heard
      known instanceof Refused
        ? known.message
        : Match.value(known).pipe(
            Match.tags({
              NoRunner: () => `${name}'s machine isn't reachable.`,
              SessionEnded: () => `${name}'s session has ended.`,
              SessionNotFound: () => `${name}'s session isn't there.`,
              CoordinatorNotFound: () => `${name} isn't there any more.`,
              CoordinatorRetired: () => `${name} has been retired.`,
              LinkFailed: (failed) =>
                `${name}'s session couldn't be started: ${failed.message}`,
              NotDelivered: (failed) => failed.message,
              WorkerOutdated: (outdated) => outdated.message,
              SkillsRefused: (refused) => refused.message,
              CommandFailed: (failed) => failed.message,
            }),
            Match.exhaustive,
          ),
  });

/** The line the worker adds to a user message that carried files. */
const attachedLine = /(?:^|\n\n)Attached: (?:`[^`\n]*`(?:, )?)+$/;

/** The texts of the user messages a transcript holds, trimmed and without their files' line, to tell when a sent one has landed. */
const usersOf = (transcript: Transcript) =>
  transcript.messages.flatMap((message) =>
    message.role === "user"
      ? [message.text.replace(attachedLine, "").trim()]
      : [],
  );

/** A header action that asks first: the popover's wording and what a confirm runs. */
interface Asking {
  readonly heading: string;
  readonly text: string;
  readonly label: string;
  readonly run: () => void;
}

export class Chat extends LitElement {
  static override readonly properties = {
    coordinators: { state: true },
    view: { state: true },
    outbox: { state: true },
    announce: { state: true },
    connection: { state: true },
    display: { state: true },
    away: { state: true },
    copied: { state: true },
    stopping: { state: true },
    confirming: { state: true },
    narrow: { state: true },
    bar: { state: true },
    held: { state: true },
    repositories: { state: true },
    folding: { state: true },
  };

  static override readonly styles = css`
    :host {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      color: var(--gw-color-text-primary, CanvasText);
      font-size: var(--gw-font-size-m, 1rem);
    }

    /* The worker's chat says whose it is under the header, one quiet line */
    .subtitle {
      flex: none;
      margin: 0;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      border-block-end: 1px solid var(--gw-color-border-quiet, GrayText);
    }

    .subtitle,
    .time {
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .banner {
      flex: none;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      margin: 0;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      background: var(--gw-color-surface-raised, rgb(128 128 128 / 0.12));
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    gw-alert.move {
      flex: none;
      margin: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem) 0;
    }

    .link {
      all: unset;
      cursor: pointer;
      color: var(--gw-color-link, LinkText);
      text-decoration: underline;
      min-height: var(--gw-target-min, 2.75rem);
      display: inline-flex;
      align-items: center;
    }

    .link:focus-visible {
      outline: 2px solid var(--gw-color-focus, Highlight);
    }

    .frame {
      position: relative;
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      container-type: inline-size;
      --reading: 52rem;
    }

    @container (min-width: 70rem) {
      .frame {
        --reading: 60rem;
      }
    }

    .scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      position: relative;
    }

    .sizer {
      position: relative;
      width: 100%;
    }

    .row {
      position: absolute;
      inset: 0 0 auto 0;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      box-sizing: border-box;
    }

    .column {
      max-width: var(--reading);
      margin-inline: auto;
    }

    .empty {
      margin: var(--gw-space-4, 1rem);
      color: var(--gw-color-text-secondary, GrayText);
    }

    .skeleton {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-5, 1.25rem);
      max-width: var(--reading);
      margin-inline: auto;
      padding: var(--gw-space-4, 1rem) var(--gw-space-3, 0.75rem);
      box-sizing: border-box;
    }

    .skeleton gw-skeleton {
      width: 8rem;
      height: 1rem;
    }

    .skeleton .you {
      align-self: flex-end;
      width: min(100%, 22rem);
    }

    .jump {
      position: absolute;
      inset-inline: 0;
      inset-block-end: var(--gw-space-3, 0.75rem);
      width: max-content;
      margin-inline: auto;
      background: color-mix(
        in oklch,
        var(--gw-color-surface-raised, Canvas) 84%,
        var(--gw-color-text-strong, CanvasText)
      );
      border: 1px solid var(--gw-color-border-normal, GrayText);
      border-radius: var(--gw-radius-pill, 999px);
      box-shadow: var(--gw-shadow-l, none);
    }

    .message,
    .pending {
      min-width: 0;
      border-radius: var(--gw-radius-panel, 0.5rem);
    }

    .message[data-role="assistant"] {
      padding: var(--gw-space-1, 0.25rem) 0;
    }

    .message[data-role="user"],
    .pending {
      max-width: min(100%, 44rem);
      margin-inline-start: auto;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      background: var(--gw-color-fill-accent-quiet, rgb(128 128 255 / 0.15));
    }

    .message > header,
    .pending > header {
      display: flex;
      gap: var(--gw-space-2, 0.5rem);
      align-items: center;
      min-height: 1.75rem;
      font-weight: var(--gw-font-weight-strong, 600);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .message > header .copy {
      margin-inline-start: auto;
      opacity: 0;
      transition: opacity var(--gw-motion-fast, 120ms);
    }

    .message:hover > header .copy,
    .message:focus-within > header .copy,
    .copy:focus-visible,
    .copy[data-copied] {
      opacity: 1;
    }

    @media (hover: none) {
      .message > header .copy {
        opacity: 1;
      }
    }

    .said {
      position: relative;
    }

    .said[data-clamped] .body {
      max-height: 18rem;
      overflow: hidden;
      mask-image: linear-gradient(black 70%, transparent);
    }

    .said gw-button.more {
      margin-block-start: var(--gw-space-1, 0.25rem);
    }

    .images {
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-2, 0.5rem);
      padding: 0;
      margin: var(--gw-space-2, 0.5rem) 0 0;
      list-style: none;
    }

    .images .thumb {
      display: block;
      padding: 0;
      border: 1px solid var(--gw-color-border-quiet, GrayText);
      border-radius: var(--gw-radius-control, 0.375rem);
      background: none;
      cursor: zoom-in;
      overflow: hidden;
    }

    .images .thumb img {
      display: block;
      min-width: 3rem;
      min-height: 3rem;
      max-width: min(12rem, 40vw);
      max-height: 8rem;
      object-fit: cover;
    }

    /* Text reads as gw-markdown draws it on the simple page */
    .body {
      line-height: 1.5;
      overflow-wrap: anywhere;
    }

    .body :is(p, ul, ol, pre, blockquote, table) {
      margin-block: 0 var(--gw-space-3, 0.75rem);
    }

    .body > :first-child {
      margin-block-start: 0;
    }

    .body > :last-child {
      margin-block-end: 0;
    }

    .body :is(h1, h2, h3, h4, h5, h6) {
      margin-block: var(--gw-space-4, 1rem) var(--gw-space-2, 0.5rem);
      font-size: var(--gw-font-size-m, 1rem);
      font-weight: var(--gw-font-weight-strong, 600);
      line-height: 1.3;
      color: var(--gw-color-text-strong, CanvasText);
    }

    .body h1 {
      font-size: var(--gw-font-size-l, 1.25rem);
    }

    .body :is(ul, ol) {
      padding-inline-start: var(--gw-space-5, 1.25rem);
    }

    .body li + li {
      margin-block-start: var(--gw-space-1, 0.25rem);
    }

    .body li:has(> input[type="checkbox"]) {
      list-style: none;
    }

    .body a {
      color: var(--gw-color-link, LinkText);
    }

    .body code {
      padding: 0.1em 0.3em;
      font-family: var(--gw-font-mono, monospace);
      font-size: 0.9em;
      background: var(--gw-color-fill-neutral-resting, rgb(128 128 128 / 0.12));
      border-radius: var(--gw-radius-xs, 0.25rem);
    }

    .body pre code {
      padding: 0;
      font-size: inherit;
      background: none;
      overflow-wrap: normal;
    }

    .body blockquote {
      padding-inline-start: var(--gw-space-3, 0.75rem);
      margin-inline: 0;
      color: var(--gw-color-text-secondary, GrayText);
      border-inline-start: 0.25rem solid
        var(--gw-color-border-normal, GrayText);
    }

    .body hr {
      margin-block: var(--gw-space-4, 1rem);
      border: 0;
      border-block-start: 1px solid var(--gw-color-border-quiet, GrayText);
    }

    .body pre {
      overflow-x: auto;
      padding: var(--gw-space-2, 0.5rem);
      border-radius: var(--gw-radius-control, 0.375rem);
      background: var(--gw-color-surface-default, rgb(128 128 128 / 0.12));
      font-family: var(--gw-font-mono, monospace);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .body table {
      border-collapse: collapse;
      display: block;
      overflow-x: auto;
    }

    .body th,
    .body td {
      padding: var(--gw-space-1, 0.25rem) var(--gw-space-2, 0.5rem);
      border: 1px solid var(--gw-color-border-quiet, GrayText);
    }

    .body img {
      max-width: 100%;
    }

    ${workStyles}

    ${agentStyles}
    .divider {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .divider::before,
    .divider::after {
      content: "";
      flex: 1;
      border-block-start: 1px solid var(--gw-color-border-quiet, GrayText);
    }

    .pending {
      border: 1px dashed var(--gw-color-border-quiet, GrayText);
    }

    .pending[data-status="failed"] {
      border-color: var(--gw-color-border-danger, GrayText);
    }

    .pending .status {
      margin-inline-start: auto;
      color: var(--gw-color-text-secondary, GrayText);
      font-weight: normal;
    }

    .pending .text {
      margin: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .pending .files {
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-2, 0.5rem);
      margin: var(--gw-space-2, 0.5rem) 0 0;
      padding: 0;
      list-style: none;
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .pending .files li {
      display: inline-flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      min-inline-size: 0;
    }

    .pending .files img {
      inline-size: 2.5rem;
      block-size: 2.5rem;
      border-radius: var(--gw-radius-s, 0.25rem);
      object-fit: cover;
    }

    .pending .failure {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      margin-block-start: var(--gw-space-2, 0.5rem);
      color: var(--gw-color-danger, GrayText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .pending .failure p {
      flex: 1 1 auto;
      margin: 0;
    }

    /* Retry and Edit, or Edit and Cancel, wrap as one group */
    .pending .actions {
      display: flex;
      flex: none;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
    }
  `;

  declare private coordinators: ReadonlyMap<CoordinatorId, Coordinator>;
  declare private view: View;
  declare private outbox: ReadonlyArray<Entry>;
  declare private announce: string;
  declare private connection: Connection;
  declare private display: Display;
  declare private away: boolean;
  /** The message or turn whose copy button just copied, for a moment. */
  declare private copied: string | undefined;
  /** The session a stop was asked of and hasn't answered yet. */
  declare private stopping: SessionId | undefined;
  /** The header action waiting on its confirmation popover. */
  declare private confirming: Asking | undefined;
  /** Whether the window is too narrow for the header's buttons, so Expand all, About, Start fresh and Compact are in its menu. */
  declare private narrow: boolean;
  /** Where the page's header holds the chat's controls, once it has drawn it. */
  declare private bar: HTMLElement | undefined;
  private readonly aboutRef = createRef<About>();
  /** The open held items, for which agents are waiting on a permission. */
  declare private held: OpenHeld;
  /** The repositories the agents are named after, as the left column names them. */
  declare private repositories: ReadonlyArray<Repository>;
  /** Which of the work rows he has opened or shut, by key, so they survive scrolling out of the virtual list. */
  private readonly toggled = new Map<string, boolean>();
  /** Expand all or Collapse all, pressed for one session: it stands over the setting until the session is left or the setting changes. */
  declare private folding:
    { readonly session: SessionId; readonly open: boolean } | undefined;
  /** The long messages he has opened in full. */
  private readonly unfolded = new Set<string>();
  private readonly copying = new CopyFeedback((state) => {
    if (state === "idle") this.copied = undefined;
  });
  private stopDisplay: (() => void) | undefined;
  private stopStreaming: (() => void) | undefined;
  private remote: Remote | undefined;
  private coordinatorFiber: Fiber.Fiber<void> | undefined;
  private sessionFiber: Fiber.Fiber<void> | undefined;
  /** The session being followed: the selected worker, or the coordinator's own. */
  private following: SessionId | undefined;
  private readonly kept = new Map<SessionId, Kept>();
  private readonly rendered = new Map<string, Rendered>();
  private items: ReadonlyArray<Item> = [];
  private itemsOf:
    | {
        messages: unknown;
        replaces: unknown;
        pending: unknown;
        scope: unknown;
        own: unknown;
        agents: string;
      }
    | undefined;
  private pinned = true;
  private top = 0;
  private restore:
    | {
        readonly top: number;
        readonly pinned: boolean;
        readonly place?: Place;
      }
    | undefined;
  /** The row he's reading, held where it is until he scrolls or the rows around it stop changing size. */
  private hold: Hold | undefined;
  private loadingOlder = false;
  private announced = 0;
  /** The files of the messages in the outbox, by key: in memory only, so a retry sends them again. */
  private readonly attached = new Map<string, ReadonlyArray<Attached>>();
  /** How many bytes of a message's files have gone, by its key, while they're going. */
  private readonly uploading = new Map<string, number>();
  /** The commands being sent, by their message's key, with the messages their session had then. */
  private readonly running = new Map<
    string,
    {
      readonly session: SessionId;
      readonly command: TypedCommand;
      readonly had: ReadonlySet<string>;
    }
  >();
  /** What was typed for each message this page's commands made. */
  private readonly typed = new Map<string, TypedCommand>();
  /** The listed pictures' object URLs by file id; unset while one is being fetched. */
  private readonly pictures = new Map<string, string | undefined>();
  /** The listed files that couldn't be fetched when asked for. */
  private readonly unfetched = new Set<string>();

  private readonly scroller = createRef<HTMLElement>();
  private readonly composer = createRef<Composer>();
  private readonly viewer = createRef<ImageViewer>();
  private readonly shareDialog = createRef<ShareDialog>();
  private readonly renamer = createRef<RenameDialog>();
  private readonly catalogs = new Catalogs(() => this.requestUpdate());
  private readonly fromUpkeep = new FromUpkeep(() => this.requestUpdate());

  private stopShares: (() => void) | undefined;
  /** A share waiting for the coordinators to load. */
  private shared: ShellShare | undefined;

  /** The agents the session has had, so one that turns up later is told apart and fades in. */
  private knownAgents: Set<SessionId> | undefined;
  private readonly freshAgents = new Set<SessionId>();

  /** The memoised answers to who belongs to the chat that's open, each redone only when its inputs change. */
  private readonly entries = memoised(entriesOf);

  private readonly parents = memoised(
    (
      family: ReadonlyMap<SessionId, Session> | undefined,
      adopter: SessionId | undefined,
    ) =>
      parentsOf(
        [...(family?.values() ?? [])].map((session) => ({
          id: session.id,
          parent: session.owner.parent,
          role: session.role,
        })),
        adopter,
      ),
  );

  private readonly chain = memoised(
    (
      parents: ReturnType<typeof parentsOf>,
      root: SessionId | undefined,
    ): ReadonlySet<SessionId> =>
      root === undefined ? new Set() : chainOf(root, parents),
  );

  private readonly started = memoised(
    (
      root: SessionId | undefined,
      parents: ReturnType<typeof parentsOf>,
      family: ReadonlyMap<SessionId, Session> | undefined,
    ) =>
      root === undefined || family === undefined
        ? []
        : startedBy(root, parents, family),
  );

  private readonly asking = memoised((held: OpenHeld) => askingBy(held.items));

  /** The coordinators' names the permission prompts say who is asking by. */
  private readonly names = memoised(
    (coordinators: ReadonlyMap<CoordinatorId, Coordinator>) =>
      new Map(
        [...coordinators.values()].map((each) => [each.id, each.name] as const),
      ),
  );

  private readonly agentsView: AgentsView = {
    open: (key, fallback) => this.toggled.get(key) ?? fallback,
    toggled: (key, open, fallback) => this.remember(key, open, fallback),
    href: (id) => this.agentHref(id),
    pick: (event, id) => {
      // A key that asks for a new tab or window gets the link as it is
      if (
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey
      )
        return;

      event.preventDefault();
      this.selectedConsumer.value?.selectSession(id);
    },
    menu: new RowMenu((row) =>
      this.agentEntries(row.getAttribute("data-agent")),
    ),
    drawn: (id, card) => {
      if (card instanceof HTMLElement && this.freshAgents.delete(id))
        fadeIn(card);
    },
  };

  /** The machines the agents' menu was last filled from, to fill an open one again when they're read. */
  private menuMoving: Moving | undefined;

  private readonly mover = createRef<MoveDialog>();
  private readonly focuser = createRef<FocusDialog>();

  /** The menu of an agent's card: Open and its link, then what its row in the left column offers; an ended agent has only the first and its ID. */
  private agentEntries(id: string | null) {
    const session = [...(this.view.family?.values() ?? [])].find(
      (each) => each.id === id,
    );

    if (session === undefined) return undefined;

    const moving = this.movingConsumer.value;
    const name = capitalised(session.title);
    const address = this.agentHref(session.id);

    const own = menuItems(session.id, {
      title: session.title,
      state: session.state,
      coordinator: false,
      machine: session.machine,
      queued: session.queued,
      ...(moving !== undefined && {
        move: holding(moving.moves, session.id),
        where: elsewhereOf(moving.machines, moving.targets),
      }),
    }).filter((item) =>
      session.state === "ended"
        ? item.value === "copy-id"
        : item.value !== "open",
    );

    const run = (value: string) => () => {
      const action = rowActionOf(value);
      const { remote } = this;

      if (action === undefined || remote === undefined) return;

      Actions.runOnSession(action, session, name, {
        remote,
        selected: this.selectedConsumer.value,
        moving: this.movingConsumer.value,
        renamer: this.renamer.value,
        mover: this.mover.value,
        focuser: this.focuser.value,
        source: this,
      });
    };

    const actions: ReadonlyArray<RowAction> = [
      {
        ...openItem,
        run: () => this.selectedConsumer.value?.selectSession(session.id),
      },
      // The app has no tabs
      ...(androidApp === undefined
        ? [
            {
              value: "open-tab",
              label: "Open in new tab",
              icon: phArrowSquareOut,
              run: () => openOutside(address),
            },
          ]
        : []),
      {
        value: "copy-link",
        label: "Copy link",
        icon: phLink,
        run: () => void Actions.copy(address, "the link"),
      },
      ...own.map((item) => ({ ...item, run: run(item.value) })),
    ];

    return { name, actions };
  }

  private readonly selectedConsumer = new ContextConsumer(this, {
    context: selectedContext,
    subscribe: true,
    callback: () => this.retarget(),
  });

  /** The share sheet and the launcher's shortcuts list the coordinators in the page's order. */
  private readonly homeConsumer = new ContextConsumer(this, {
    context: homeContext,
    subscribe: true,
    callback: (home) => {
      if (this.coordinators.size > 0)
        setLauncherShortcuts(false, this.coordinators.values(), home);
    },
  });

  private readonly openConsumer = new ContextConsumer(this, {
    context: openContext,
    subscribe: true,
  });

  private readonly movingConsumer = new ContextConsumer(this, {
    context: movingContext,
    subscribe: true,
  });

  private readonly serverConsumer = new ContextConsumer(this, {
    context: serverContext,
    subscribe: true,
  });

  private readonly virtualizer = new VirtualizerController<
    HTMLElement,
    HTMLElement
  >(this, {
    count: 0,
    getScrollElement: () => this.scroller.value ?? null,
    estimateSize: () => 120,
    overscan: 8,
  });

  constructor() {
    super();
    this.coordinators = new Map();
    this.view = none;
    this.outbox = decode(storage.get(outboxKey));
    this.announce = "";
    this.connection = "unpaired";
    this.display = readDisplay();
    this.away = false;
    this.copied = undefined;
    this.stopping = undefined;
    this.confirming = undefined;
    this.narrow = this.buttons.matches;
    this.bar = undefined;
    this.held = { items: [], connection: "unpaired" };
    this.repositories = [];
    this.folding = undefined;
    // The agents' elapsed times move on once a minute, as the left column's do
    new Clock(this);

    new ContextConsumer(this, {
      context: heldContext,
      subscribe: true,
      callback: (held) => {
        this.held = held;
      },
    });

    new ContextConsumer(this, {
      context: remoteContext,
      subscribe: true,
      callback: (remote) => this.watch(remote),
    });

    new ContextConsumer(this, {
      context: sessionBarContext,
      subscribe: true,
      callback: (bar) => {
        this.bar = bar;
      },
    });
  }

  /** The window's width, not the chat's: the header the controls are in runs across all of it. */
  private readonly buttons = window.matchMedia(
    `(width < ${buttonsFromRem}rem)`,
  );

  private readonly onButtons = () => {
    this.narrow = this.buttons.matches;
  };

  override connectedCallback() {
    super.connectedCallback();
    this.buttons.addEventListener("change", this.onButtons);
    this.narrow = this.buttons.matches;
    this.stopShares = takePendingShares((share) => {
      this.shared = share;
      void this.deliverShare();
    });
    this.display = readDisplay();
    this.stopDisplay = watchDisplay(() => {
      this.display = readDisplay();
      this.folding = undefined;
    });
    this.stopStreaming = watchStreaming(this.restream);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stopShares?.();
    this.stopShares = undefined;
    this.stopDisplay?.();
    this.stopDisplay = undefined;
    this.stopStreaming?.();
    this.stopStreaming = undefined;
    this.buttons.removeEventListener("change", this.onButtons);

    // The header outlives the chat's controls drawn in it
    if (this.bar !== undefined) render(nothing, this.bar);
    this.stop();

    for (const url of this.pictures.values())
      if (url !== undefined) URL.revokeObjectURL(url);

    this.pictures.clear();
  }

  /**
   * A share from another app lands unsent in the box of the coordinator it
   * was sent to, or, when it names none, of the one picked for it.
   */
  private async deliverShare() {
    const share = this.shared;

    // Held until there are coordinators to choose from
    if (share === undefined || this.coordinators.size === 0) return;

    this.shared = undefined;

    const text = shareText(share);

    if (text === "") return;

    await this.updateComplete;

    const coordinators = shareCoordinators(
      this.coordinators.values(),
      this.homeConsumer.value,
    );

    const picked =
      coordinators.find((each) => shareShortcutId(each) === share.shortcutId) ??
      (await this.shareDialog.value?.ask(text, coordinators));

    if (picked === undefined) return;

    // To the chat, which closes any sheet or drawer over it
    this.openConsumer.value?.open("chat");
    this.selectedConsumer.value?.select(picked.id);

    const known = readDraft(picked.id);

    writeDraft(picked.id, known === "" ? text : `${known}\n\n${text}`);
    await this.updateComplete;
    this.composer.value?.focus();
  }

  private stop() {
    for (const fiber of [this.coordinatorFiber, this.sessionFiber])
      if (fiber !== undefined) void Effect.runFork(Fiber.interrupt(fiber));

    this.coordinatorFiber = undefined;
    this.sessionFiber = undefined;
  }

  private get coordinator(): Coordinator | undefined {
    const id = this.selectedConsumer.value?.coordinator;

    return id === undefined ? undefined : this.coordinators.get(id);
  }

  /** The repositories the agents are named after, asked of the server once when the page connects, as the left column's. */
  private async nameAgents() {
    const server = this.serverConsumer.value;
    const token = storedToken(localStorage.getItem(tokenKey));

    if (server === undefined || token === undefined) return;

    const listed = await fetchRepositories(server, token);

    if (listed !== undefined) this.repositories = listed;
  }

  private watch(remote: Remote | undefined) {
    this.stop();

    // What was on its way through the runtime that is gone will never be answered, and would hold the queue behind it
    if (
      remote !== this.remote &&
      this.outbox.some((each) => each.status === "sending")
    )
      this.setOutbox(
        abandoned(
          this.outbox,
          "The connection was replaced before the server confirmed it.",
        ),
      );

    this.remote = remote;
    this.following = undefined;

    if (remote === undefined) {
      this.connection = "unpaired";

      return;
    }

    this.connection = "loading";
    void this.nameAgents();

    const failed = (cause: Cause.Cause<unknown>) => {
      this.connection = Option.isSome(unauthorized(cause))
        ? "refused"
        : "reconnecting";
    };

    const known = (change: CoordinatorChange) => {
      if (!Predicate.isTagged(change, "Coordinator")) return;

      this.coordinators = new Map(this.coordinators).set(
        change.coordinator.id,
        change.coordinator,
      );
      this.retarget();
    };

    const loaded = (list: ReadonlyArray<Coordinator>) => {
      this.coordinators = new Map(list.map((each) => [each.id, each]));
      this.connection = "connected";

      // Messages that were waiting on a connection carry on now that there is one
      for (const scope of new Set(this.outbox.map((each) => each.scope)))
        this.pump(scope);

      // With no session to follow, there is nothing left to wait for
      if (this.following === undefined && this.view.status === "loading")
        this.view = none;

      this.retarget();
    };

    const follow = Effect.gen(function* () {
      const coordinators = yield* Coordinators.Service;
      const early: Array<CoordinatorChange> = [];
      let listed = false;

      const following = yield* coordinators.changes().pipe(
        Stream.runForEach((change) =>
          Effect.sync(() => (listed ? known(change) : early.push(change))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      loaded(yield* coordinators.list());

      for (const change of early) known(change);

      listed = true;
      early.length = 0;

      yield* Fiber.join(following);
    }).pipe(Effect.scoped);

    this.coordinatorFiber = remote.runFork(reconnecting(follow, failed));
  }

  /** The session the page asks for: the selected worker, or the selected coordinator's own. */
  private wanted(): SessionId | undefined {
    const selected = this.selectedConsumer.value;

    if (selected === undefined) return undefined;

    return (
      selected.session ?? this.coordinators.get(selected.coordinator)?.session
    );
  }

  private readonly revise = (id: SessionId, change: (view: View) => View) => {
    if (this.following !== id) return;

    const next = change(this.view);

    if (next !== this.view) this.view = next;
  };

  /** Follows the open session again, as the setting for streaming replies asks it to be followed now. */
  private readonly restream = () => {
    const { following, remote } = this;

    if (following === undefined || remote === undefined) return;

    if (this.sessionFiber !== undefined)
      void Effect.runFork(Fiber.interrupt(this.sessionFiber));

    this.sessionFiber = remote.runFork(
      reconnecting(this.session(following), () => undefined),
    );
  };

  /** Shows the session the page now asks for, keeping where he was in the one it leaves. */
  private retarget() {
    const wanted = this.wanted();

    if (wanted === this.following && this.remote !== undefined) return;

    const remote = this.remote;

    if (this.following !== undefined)
      this.keep(
        this.following,
        this.view,
        this.scroller.value?.scrollTop ?? this.top,
        this.pinned,
        this.placeAt(),
      );

    this.hold = undefined;

    // Leaving the session Expand all was pressed for puts it back to the setting
    if (this.folding !== undefined && this.folding.session !== wanted) {
      this.clearFolds();
      this.folding = undefined;
    }

    if (this.sessionFiber !== undefined)
      void Effect.runFork(Fiber.interrupt(this.sessionFiber));

    this.sessionFiber = undefined;
    this.following = wanted;
    this.loadingOlder = false;
    this.knownAgents = undefined;
    this.freshAgents.clear();

    if (wanted === undefined) {
      this.view = this.coordinators.size === 0 ? loading : none;
      this.restore = { top: 0, pinned: true };

      return;
    }

    const kept = this.kept.get(wanted);

    this.view = kept?.view ?? loading;
    this.restore = kept ?? { top: 0, pinned: true };

    if (remote === undefined) return;

    this.sessionFiber = remote.runFork(
      reconnecting(this.session(wanted), () => undefined),
    );
  }

  /** The row at the top of what he's reading, and where its top sits in the list's window, read from the page. */
  private placeAt(): Place | undefined {
    const scroller = this.scroller.value;

    if (scroller === undefined) return undefined;

    const edge = scroller.getBoundingClientRect().top;

    for (const row of rowsOf(scroller)) {
      const rect = row.getBoundingClientRect();
      const key = row.dataset["key"];

      if (rect.bottom > edge + 1)
        return key === undefined ? undefined : { key, top: rect.top - edge };
    }

    return undefined;
  }

  /** Where the list has to be scrolled for a row to sit where the place gives it, going by the sizes known so far. */
  private scrollFor(place: Place | Hold): number | undefined {
    const index = this.items.findIndex((item) => item.key === place.key);

    if (index < 0) return undefined;

    const virtualizer = this.virtualizer.getVirtualizer();

    // What's held inside a row can't be placed from the row's top, only its foot
    const foot =
      "within" in place && place.within !== undefined
        ? place.within.end
        : "foot" in place && place.foot === true
          ? place.top
          : undefined;

    if (foot !== undefined) {
      const end = virtualizer.measurementsCache[index]?.end;

      return end === undefined ? undefined : end - foot;
    }

    const start = virtualizer.getOffsetForIndex(index, "start");

    return start === undefined ? undefined : start[0] - place.top;
  }

  /** Puts the row he's reading back where it was, as the rows around it are measured and move it. */
  private holdPlace(scroller: HTMLElement) {
    const { hold } = this;

    if (hold === undefined) return;

    if (performance.now() > hold.until) {
      this.hold = undefined;

      return;
    }

    const edge = scroller.getBoundingClientRect().top;

    const row = rowsOf(scroller).find(
      (each) => each.dataset["key"] === hold.key,
    );

    const held =
      hold.within === undefined
        ? row
        : scroller.querySelector(hold.within.selector);

    if (hold.within !== undefined && row !== undefined) this.watchRow(row);

    // What isn't drawn yet is in a row still growing, so its foot says where it goes
    const delta = held
      ? held.getBoundingClientRect()[hold.foot === true ? "bottom" : "top"] -
        edge -
        hold.top
      : row === undefined || hold.within === undefined
        ? (this.scrollFor(hold) ?? scroller.scrollTop) - scroller.scrollTop
        : row.getBoundingClientRect().bottom - edge - hold.within.end;

    if (Math.abs(delta) <= 0.5) return;

    scroller.scrollTop += delta;
    this.top = scroller.scrollTop;

    this.hold = {
      ...hold,
      until: Math.max(hold.until, performance.now() + holdFor),
    };
  }

  /** Holds the place again as soon as the watched row draws more, rather than at the page's next update. */
  private readonly drawing = new ResizeObserver(() => {
    const scroller = this.scroller.value;

    if (scroller !== undefined && !this.pinned) this.holdPlace(scroller);
  });

  private watched: Element | undefined;

  private watchRow(row: Element) {
    if (row === this.watched) return;

    this.drawing.disconnect();
    this.drawing.observe(row);
    this.watched = row;
  }

  /** What of the first row in view to hold where it is while older messages load above it, and the message its row is then found by. */
  private readingPlace() {
    const scroller = this.scroller.value;

    if (scroller === undefined) return undefined;

    const edge = scroller.getBoundingClientRect().top;
    const inView = (each: Element) => each.getBoundingClientRect();

    for (const row of rowsOf(scroller)) {
      const item = this.items.find((each) => each.key === row.dataset["key"]);

      if (
        item === undefined ||
        "divider" in item ||
        inView(row).bottom <= edge + 1
      )
        continue;

      if (!("turn" in item))
        return {
          last: item.key,
          place: { key: item.key, top: inView(row).top - edge },
        };

      // A turn the page joins onto is found by the last of its messages
      const last = item.turn.messages.at(-1)?.id ?? item.key;

      // Not one in a shut group, which is drawn over and may not be drawn again
      const leaf = [
        ...row.querySelectorAll(
          leaves.map((each) => `[data-${each}]`).join(","),
        ),
      ].find(
        (each) =>
          each.parentElement?.closest("gw-expansion:not([open])") === null &&
          inView(each).bottom > edge + 1,
      );

      const name = leaves.find((each) => leaf?.hasAttribute(`data-${each}`));

      return {
        last,
        place:
          leaf === undefined || name === undefined
            ? // What joins a reply is above all that was in it
              { key: item.key, top: inView(row).bottom - edge, foot: true }
            : {
                key: item.key,
                top: inView(leaf).top - edge,
                within: {
                  selector: `[data-${name}="${CSS.escape(leaf.getAttribute(`data-${name}`) ?? "")}"]`,
                  end: inView(row).bottom - edge,
                },
              },
      };
    }

    return undefined;
  }

  private releaseHold = () => {
    this.hold = undefined;
  };

  private keep(
    id: SessionId,
    view: View,
    top: number,
    pinned: boolean,
    place: Place | undefined,
  ) {
    if (view.status === "loading" || view.status === "none") return;

    this.kept.delete(id);
    this.kept.set(id, {
      view,
      top,
      pinned,
      ...(place !== undefined && { place }),
    });

    for (const [old] of this.kept) {
      if (this.kept.size <= keptSessions) break;

      this.kept.delete(old);
    }
  }

  /**
   * Loads the session and its newest page, and follows it. What the runner
   * writes while the page loads is held and applied over it, so nothing
   * between the two is missed; a session that has ended is read once.
   */
  private session(id: SessionId) {
    const apply = (message: TranscriptMessage) =>
      this.revise(id, (view) => {
        const transcript = applyMessage(view.transcript, message);

        return transcript === view.transcript ? view : { ...view, transcript };
      });

    const status = (next: Status) =>
      this.revise(id, (view) =>
        view.status === next ? view : { ...view, status: next },
      );

    /** The session couldn't be read: it's known, so the banner can name its machine, whose state is read again. */
    const unreachable = (session: Session) => {
      this.revise(id, (view) => ({ ...view, session, status: "unreachable" }));
      this.movingConsumer.value?.refresh();
    };

    const loaded = (
      session: Session,
      work: Work | undefined,
      page: {
        readonly messages: ReadonlyArray<TranscriptMessage>;
        readonly next?: string | undefined;
      },
    ) =>
      this.revise(id, (view) => ({
        ...view,
        session,
        work,
        transcript: mergeLatest(view.transcript, page),
        status: session.state === "ended" ? "ended" : "live",
      }));

    const changed = (session: Session) =>
      this.revise(id, (view) => ({
        ...view,
        session,
        status: session.state === "ended" ? "ended" : view.status,
      }));

    const successor = (found: Session | undefined) =>
      this.revise(id, (view) => ({ ...view, successor: found }));

    /** A waiting start launched as `found`: the chat goes over to it, so it's watched as it starts. */
    const launched = (found: Session) => {
      if (this.following === id) this.goTo(found);
    };

    /** The session landed on another machine: what was followed there is gone, so follow it again where it is. */
    const relocated = () => {
      if (this.following === id) this.restream();
    };

    /** The session set among the coordinator's, unless it reads the same as the one there. */
    const kin = (each: Session) =>
      this.revise(id, (view) => {
        const known = view.family?.get(each.id);

        if (known !== undefined && sameKin(known, each)) return view;

        return {
          ...view,
          family: new Map(view.family ?? []).set(each.id, each),
        };
      });

    const family = (all: ReadonlyArray<Session>) =>
      this.revise(id, (view) => ({
        ...view,
        family: new Map(all.map((each) => [each.id, each])),
      }));

    /** A change to a piece of work: its repositories while it's open, nothing once it isn't. */
    const workChanged = (item: Work) =>
      this.revise(id, (view) => {
        const repos = new Map(view.repos);

        if (openWork.includes(item.state)) repos.set(item.id, item.repos);
        else repos.delete(item.id);

        return { ...view, repos };
      });

    /** The open work listed, except what a change has already said. */
    const listedWork = (items: ReadonlyArray<Work>) =>
      this.revise(id, (view) => ({
        ...view,
        repos: new Map([
          ...items.map((item) => [item.id, item.repos] as const),
          ...view.repos,
        ]),
      }));

    return Effect.gen(function* () {
      const sessions = yield* SessionsService.Service;
      const works = yield* WorkService.Service;

      const found = yield* Effect.result(sessions.get({ session: id }));

      if (Result.isFailure(found)) {
        status("missing");

        return yield* Effect.never;
      }

      const session = found.success;
      const early: Array<TranscriptMessage> = [];
      let listed = false;

      const following =
        session.state === "ended"
          ? undefined
          : yield* sessions
              .follow({
                session: id,
                ...(readStreaming() && { live: true }),
              })
              .pipe(
                Stream.runForEach((message) =>
                  Effect.sync(() =>
                    listed ? apply(message) : early.push(message),
                  ),
                ),
                Effect.forkScoped({ startImmediately: true }),
              );

      // The session's own state, as it changes, for the composer's working
      // lane, and its coordinator's other sessions', for the agents it started
      const earlyKin: Array<Session> = [];
      let kinListed = false;
      let machine = session.machine;

      const waiting = session.queued === true;

      const watching = yield* sessions.changes().pipe(
        Stream.filter(
          (each) =>
            each.id === id ||
            // A waiting start can launch under another coordinator, when its own retired
            (waiting && each.replaces === id) ||
            each.owner.coordinator === session.owner.coordinator,
        ),
        Stream.runForEach((each) =>
          Effect.sync(() => {
            if (waiting && each.replaces === id) launched(each);

            if (each.id === id && session.state !== "ended") changed(each);

            if (each.id === id && each.machine !== machine) {
              machine = each.machine;
              relocated();
            }

            if (kinListed) kin(each);
            else earlyKin.push(each);
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      const work =
        session.owner.work === undefined
          ? undefined
          : Option.getOrUndefined(
              yield* Effect.option(works.get({ work: session.owner.work })),
            );

      // The open work's repositories, which an agent's card is badged by as the left column's row is
      yield* works.changes().pipe(
        Stream.runForEach((item) => Effect.sync(() => workChanged(item))),
        Effect.forkScoped({ startImmediately: true }),
      );

      listedWork(yield* works.list({ states: openWork }));

      const page = yield* sessions
        .transcript({ session: id, limit: pageSize })
        .pipe(Effect.tapError(() => Effect.sync(() => unreachable(session))));

      loaded(session, work, page);

      for (const message of early) apply(message);

      listed = true;
      early.length = 0;

      // The coordinator's sessions, which the agents this one started are among; what changed while they loaded goes over them
      const all = yield* sessions.list({
        coordinator: session.owner.coordinator,
      });

      family(all);

      // What a waiting start became is asked for by its own id: it's under another coordinator when its own retired
      const next = (
        waitingStart(id) ? yield* sessions.list({ replaces: id }) : all
      ).find((each) => each.replaces === id);

      // It may have launched before the changes were followed
      if (waiting && next !== undefined) launched(next);

      for (const each of earlyKin) kin(each);

      kinListed = true;
      earlyKin.length = 0;

      if (following === undefined) {
        successor(next);

        return yield* Effect.never;
      }

      // A waiting start's transcript ends as it launches, just before the
      // session it became is told of, so the changes are what's waited on
      yield* Fiber.join(waiting ? watching : following);
    }).pipe(Effect.scoped);
  }

  private loadOlder() {
    const { remote, following, view } = this;
    const older = view.transcript.older;

    if (remote === undefined || following === undefined || older === undefined)
      return;

    if (this.loadingOlder) return;

    this.loadingOlder = true;

    const id = following;

    void remote.runFork(
      Effect.gen(function* () {
        const sessions = yield* SessionsService.Service;

        return yield* sessions.transcript({
          session: id,
          before: older,
          limit: pageSize,
        });
      }).pipe(
        Effect.match({
          onFailure: () => undefined,
          onSuccess: (page) => page,
        }),
        Effect.tap((page) =>
          Effect.sync(() => {
            if (this.following !== id) return;

            this.loadingOlder = false;

            if (page === undefined) return;

            const reading = this.readingPlace();

            this.revise(id, (current) => ({
              ...current,
              transcript: prependPage(current.transcript, page),
            }));

            if (reading === undefined) return;

            const { last, place } = reading;

            void this.updateComplete.then(() => {
              const scroller = this.scroller.value;

              if (this.following !== id || scroller === undefined) return;

              const key = this.items[indexHolding(this.items, last)]?.key;

              if (key === undefined || this.pinned) return;

              this.hold = {
                ...place,
                key,
                until: performance.now() + olderHoldFor,
              };
              this.holdPlace(scroller);
            });
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (this.following === id) this.loadingOlder = false;
          }),
        ),
      ),
    );
  }

  private setOutbox(entries: ReadonlyArray<Entry>) {
    this.outbox = entries;
    this.prune();
    const kept = encode(entries);

    storage.set(outboxKey, kept.length === 0 ? undefined : [...kept]);
  }

  private say(text: string) {
    // A repeat of the same text, or one on a loud page, still reads as an announcement
    this.announced += 1;
    this.announce = this.announced % 2 === 0 ? `${text}\u00a0` : text;
  }

  private confirmation: GwPopover | undefined;

  private readonly keepPopover = (element: Element | undefined) => {
    this.confirmation = element instanceof GwPopover ? element : undefined;
  };

  /** Asks first, in a popover at the button that was pressed; the action runs only when its confirm button closed the popover. */
  private confirm(anchor: Element | undefined, asking: Asking) {
    this.confirming = asking;
    this.confirmation?.show(anchor);
  }

  private readonly answered = () => {
    if (this.confirmation?.returnValue === "confirm") this.confirming?.run();

    this.confirming = undefined;
  };

  /** Asks the coordinator to save its state and start a fresh session; the header shows it pending until the new session takes over. */
  private startFresh(coordinator: Coordinator) {
    const { remote } = this;

    if (remote === undefined) return;

    this.say(`Asking ${coordinator.name} to start fresh`);
    void remote.runFork(
      Effect.gen(function* () {
        const coordinators = yield* Coordinators.Service;

        yield* coordinators.checkpoint({
          coordinator: coordinator.id,
          reason: "by-hand",
        });
      }).pipe(
        Effect.matchCause({
          onSuccess: () => undefined,
          onFailure: () =>
            this.say(`Couldn't ask ${coordinator.name} to start fresh`),
        }),
      ),
    );
  }

  /** Compacts the open coordinator's session, in OpenCode, keeping it. */
  private compact(coordinator: Coordinator) {
    const { remote } = this;
    const session = coordinator.session;

    if (remote === undefined || session === undefined) return;

    this.say(`Compacting ${coordinator.name}`);
    void remote.runFork(
      Effect.gen(function* () {
        const sessions = yield* SessionsService.Service;

        yield* sessions.compact({ session });
      }).pipe(
        Effect.matchCause({
          onSuccess: () => this.say(`Compacted ${coordinator.name}`),
          onFailure: () =>
            toast(`Couldn't compact ${coordinator.name}`, {
              tone: "danger",
              key: "session",
            }),
        }),
      ),
    );
  }

  private catalogSource(): Source | undefined {
    const { coordinator, remote } = this;

    if (coordinator === undefined || remote === undefined) return undefined;

    return {
      remote,
      coordinator: coordinator.id,
      name: coordinator.name,
      session: coordinator.session,
      running:
        this.view.session?.id === coordinator.session &&
        this.view.session?.state === "running",
    };
  }

  private readonly onCatalog = () => {
    const source = this.catalogSource();

    if (source === undefined) return;

    this.catalogs.want(source);
    this.requestUpdate();
  };

  private readonly onItems = () => {
    const { remote } = this;

    if (remote !== undefined)
      this.fromUpkeep.read(remote, serverOf(this.serverConsumer.value));
  };

  /** One of Upkeep's own actions, typed or picked in the composer. */
  private readonly onUpkeep = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;

    const coordinator = this.coordinator;

    if (coordinator === undefined) return;

    const { action, title }: ComposerUpkeep = event.detail;
    const anchor = this.composer.value ?? null;

    switch (action) {
      case "compact":
        this.askCompact(coordinator, anchor);

        return;
      case "fresh":
        this.askStartFresh(coordinator, anchor);

        return;
      case "rename":
        void this.renameSession(coordinator, title);

        return;
      case "export":
        this.exportOpen(coordinator);
    }
  };

  /** Renames the coordinator's session, asking for the title when none came. */
  private async renameSession(coordinator: Coordinator, title: string) {
    const { remote } = this;
    const id = coordinator.session;

    if (remote === undefined || id === undefined) return;

    const session = {
      id,
      title:
        this.view.family?.get(id)?.title ??
        (this.view.session?.id === id
          ? this.view.session.title
          : `Coordinator: ${coordinator.name}`),
    };

    if (title === "") await Actions.rename(this.renamer.value, remote, session);
    else if (await Actions.retitle(remote, session, title))
      toast(`Renamed to ${title}`, { tone: "success", key: "session" });
  }

  /** Saves the transcript of the session on screen. */
  private exportOpen(coordinator: Coordinator) {
    const { remote } = this;
    const id = this.following ?? coordinator.session;

    if (remote === undefined || id === undefined) return;

    const title =
      this.view.session?.id === id ? this.view.session.title : coordinator.name;

    this.say(`Exporting ${title}`);
    void remote.runFork(
      exportSession(id, title, coordinator.name).pipe(
        Effect.matchCause({
          onSuccess: () => this.say(`Exported ${title}`),
          onFailure: () =>
            toast(`Couldn't export ${title}`, {
              tone: "danger",
              key: "session",
            }),
        }),
      ),
    );
  }

  /** What he wrote lands in the outbox as a pending bubble, and goes out behind anything already waiting. */
  private readonly onSend = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;

    const coordinator = this.coordinator;

    if (coordinator === undefined) return;

    const detail: ComposerSend = event.detail;
    const mine = this.view.session?.id === coordinator.session;

    // The composer has already emptied its box: cancelling the event gives the text back
    try {
      const key = messageId(Date.now(), uuid());

      if (detail.attachments.length > 0)
        this.attached.set(key, detail.attachments);

      this.pinned = true;
      this.setOutbox(
        enqueue(this.outbox, {
          key,
          scope: coordinator.id,
          text: detail.text,
          at: Date.now(),
          users: mine ? usersOf(this.view.transcript) : [],
          files: detail.attachments.map((each) => ({
            name: each.name,
            bytes: each.bytes,
            ...(each.preview !== undefined && { preview: each.preview }),
          })),
          steer: detail.steer,
          skills: detail.skills,
          command: detail.command,
          items: detail.items,
        }),
      );
    } catch {
      event.preventDefault();

      return;
    }

    this.say(
      detail.steer
        ? `Steering ${coordinator.name}`
        : `Sending to ${coordinator.name}`,
    );
    this.pump(coordinator.id);
  };

  /** Stops the turn the open coordinator's session is on, leaving it open and idle. */
  private readonly onStop = () => {
    const { remote } = this;
    const session = this.coordinator?.session;

    if (
      remote === undefined ||
      session === undefined ||
      this.stopping !== undefined
    )
      return;

    this.stopping = session;

    const name = this.coordinator?.name ?? "The session";

    void remote.runFork(
      Effect.gen(function* () {
        const sessions = yield* SessionsService.Service;

        yield* sessions.interrupt({ session });
      }).pipe(
        Effect.matchCause({
          onSuccess: () => this.say(`Stopped ${name}`),
          onFailure: () => this.say(`Couldn't stop ${name}`),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (this.stopping === session) this.stopping = undefined;
          }),
        ),
      ),
    );
  };

  /** Lets go of the files held for messages no longer in the outbox, and of the previews made for them. */
  private prune() {
    for (const [key, files] of this.attached)
      if (!this.outbox.some((each) => each.key === key)) {
        for (const each of files)
          if (each.preview !== undefined) URL.revokeObjectURL(each.preview);

        this.attached.delete(key);
      }
  }

  /** Sends the oldest message waiting for a coordinator, then the next once it has gone. */
  private pump(scope: string) {
    const { remote } = this;
    const entry = nextEntry(this.outbox, scope);

    const coordinator = this.coordinators
      .values()
      .find((each) => each.id === scope);

    if (entry === undefined) return;

    if (remote === undefined || coordinator === undefined) {
      this.setOutbox(
        mark(this.outbox, entry.key, "failed", "Not connected to the server."),
      );

      return;
    }

    this.setOutbox(mark(this.outbox, entry.key, "sending"));

    const { key, text, command } = entry;
    const skills = entry.skills?.map((each) => each.id);
    // A command or a skill is checked against a session, so it can't start one
    const needsSession = command !== undefined || skills !== undefined;
    const steer = entry.steer === true;
    const files = this.attached.get(key) ?? [];
    const server = serverOf(this.serverConsumer.value);
    const session = coordinator.session;
    const { running, typed } = this;

    // The messages a session on show has, to tell which a command then makes
    const shownIn = (to: SessionId) =>
      this.view.session?.id === to && this.view.status === "live"
        ? new Set(this.view.transcript.messages.map((each) => each.id))
        : undefined;

    // Ahead of the message, which names them by id; a retry sends them again
    const uploading = Effect.tryPromise({
      try: async (signal): Promise<{ files?: ReadonlyArray<string> }> => {
        if (files.length === 0) return {};

        if (server === undefined)
          throw new Refused(0, "Not connected to the server.");

        const ids = await upload(server, files, {
          signal,
          progress: (bytes) => {
            this.uploading.set(key, bytes);
            this.requestUpdate();
          },
        });

        return { files: ids };
      },
      catch: (error) =>
        error instanceof Refused
          ? error
          : new Refused(0, "The files didn't send."),
    });

    const put = (
      to: SessionId,
      attached: { readonly files?: ReadonlyArray<string> },
    ) =>
      Effect.gen(function* () {
        const sessions = yield* SessionsService.Service;

        const carried = {
          key,
          session: to,
          ...attached,
          ...(skills !== undefined && { skills }),
          ...(steer && { steer: true }),
        };

        if (command === undefined) {
          yield* sessions.say({ ...carried, text });

          return { how: "said" as const };
        }

        const had = shownIn(to);

        if (had !== undefined) running.set(key, { session: to, command, had });

        const done = yield* sessions
          .command({ ...carried, ...command })
          .pipe(Effect.ensuring(Effect.sync(() => running.delete(key))));

        if (done.message !== undefined) typed.set(done.message, command);

        return { how: "ran" as const, message: done.message };
      });

    // Whatever waits behind goes to this session, not another new one
    const taken = (now: Coordinator) => {
      if (this.remote === remote) this.adopt(now);
    };

    // A message starts a session by being its first words; a command or a
    // message with skills starts one, then is put to it
    const start = (attached: { readonly files?: ReadonlyArray<string> }) =>
      Effect.gen(function* () {
        const coordinators = yield* Coordinators.Service;

        const fresh = yield* coordinators.freshSession({
          coordinator: coordinator.id,
          ...(!needsSession && text !== "" && { handover: text }),
          reason: "by-hand",
          ...(!needsSession && attached),
        });

        const now = yield* Effect.option(
          coordinators.get({ coordinator: coordinator.id }),
        );

        if (Option.isSome(now)) taken(now.value);

        if (!needsSession) return { how: "started" as const };

        return yield* put(fresh.id, attached);
      });

    const deliver = (attached: { readonly files?: ReadonlyArray<string> }) =>
      sayOrStart(session, (to) => put(to, attached), start(attached));

    const sent = uploading.pipe(
      // The files have their own limit on standing still; this one is for the answer
      Effect.flatMap((attached) =>
        deliver(attached).pipe(Effect.timeoutOption(sendTimeout)),
      ),
      Effect.matchCause({
        onSuccess: (delivered) => {
          if (this.remote !== remote) return;

          if (Option.isNone(delivered)) {
            this.setOutbox(
              mark(
                this.outbox,
                key,
                "failed",
                `${coordinator.name} didn't answer in time.`,
              ),
            );
            this.say(`The message to ${coordinator.name} did not send`);

            return;
          }

          // A started session shows the message as its first; nothing to wait for
          this.setOutbox(
            Match.value(delivered.value).pipe(
              Match.discriminatorsExhaustive("how")({
                started: () => remove(this.outbox, key),
                ran: (ran) => commanded(this.outbox, key, ran.message),
                said: () => mark(this.outbox, key, "sent"),
              }),
            ),
          );
          this.say(`Sent to ${coordinator.name}`);

          window.setTimeout(() => this.requestUpdate(), sentGrace + 100);
        },
        onFailure: (cause) => {
          if (this.remote !== remote) return;

          this.setOutbox(
            mark(
              this.outbox,
              key,
              "failed",
              refusal(
                coordinator.name,
                Option.getOrUndefined(Cause.findErrorOption(cause)),
              ),
            ),
          );
          this.say(`The message to ${coordinator.name} did not send`);
        },
      }),
      Effect.ensuring(
        Effect.sync(() => {
          this.uploading.delete(key);

          if (this.remote !== remote) return;

          this.pump(scope);
        }),
      ),
    );

    void remote.runFork(sent);
  }

  /** Takes a coordinator as read just after starting its session, ahead of the change that says so. */
  private adopt(coordinator: Coordinator) {
    this.coordinators = new Map(this.coordinators).set(
      coordinator.id,
      coordinator,
    );
    this.retarget();
  }

  private retry(key: string) {
    const entry = this.outbox.find((each) => each.key === key);

    if (entry === undefined) return;

    this.setOutbox(retried(this.outbox, key));
    this.pump(entry.scope);
  }

  /** Takes a message back into the box, ahead of whatever is written there now. */
  private edit(key: string) {
    const entry = this.outbox.find((each) => each.key === key);

    if (entry === undefined) return;

    const known = readDraft(entry.scope);
    const files = this.attached.get(key) ?? [];

    writeDraft(
      entry.scope,
      [withoutItems(entry.text, entry.items ?? []), known]
        .filter((part) => part !== "")
        .join("\n\n"),
    );

    // The composer takes the files over, so their previews are not let go with the entry
    this.attached.delete(key);
    this.setOutbox(remove(this.outbox, key));
    // What was waiting behind it carries on rather than stalling
    this.pump(entry.scope);
    void this.updateComplete.then(() => {
      this.composer.value?.restore(files, entry.skills, entry.items);
      this.composer.value?.focus();
    });
  }

  /** Drops a message that hasn't gone out. */
  private cancel(key: string) {
    this.setOutbox(remove(this.outbox, key));
  }

  private focused = false;

  private readonly onScroll = () => {
    const scroller = this.scroller.value;

    if (scroller === undefined) return;

    const near =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <
      bottomGap;

    // Rows measured under a view that follows the bottom grow the list while
    // the position stays where the view put it: that isn't him scrolling away
    if (!near && this.pinned && Math.abs(scroller.scrollTop - this.top) < 1) {
      scroller.scrollTop = scroller.scrollHeight;
      this.top = scroller.scrollTop;

      return;
    }

    this.top = scroller.scrollTop;
    this.pinned = near;

    // Reactive, so the jump button shows only while he's away from the bottom
    this.away = !this.pinned;

    if (scroller.scrollTop < 240) this.loadOlder();
  };

  /** Back to the newest message, and following it again. */
  private jump() {
    const last = this.items.length - 1;

    this.hold = undefined;
    this.pinned = true;
    this.away = false;

    if (last >= 0)
      this.virtualizer.getVirtualizer().scrollToIndex(last, { align: "end" });

    void this.updateComplete.then(() => {
      const scroller = this.scroller.value;

      if (scroller !== undefined) scroller.scrollTop = scroller.scrollHeight;
    });
  }

  /** The coordinator whose messages show as pending bubbles: the selected one, in its own chat and in a worker's shown beside it. */
  private get bubbles(): CoordinatorId | undefined {
    return this.selectedConsumer.value?.coordinator;
  }

  /** The coordinator's own session as the one that adopts its un-parented workers: only in its own chat. */
  private get adopter(): SessionId | undefined {
    const own = this.coordinator?.session;

    return own !== undefined && own === this.following ? own : undefined;
  }

  override willUpdate() {
    const source = this.catalogSource();

    if (source !== undefined) this.catalogs.follow(source);

    const { transcript, session, family } = this.view;

    // The session before a launched waiting start is its empty placeholder, not one to go back to
    const replaces =
      session?.replaces !== undefined && waitingStart(session.replaces)
        ? undefined
        : session?.replaces;

    const scope = this.bubbles;

    const own =
      scope !== undefined &&
      session?.id === this.coordinators.get(scope)?.session
        ? scope
        : undefined;

    // Messages the transcript now shows no longer need a bubble of their own
    if (this.outbox.some((each) => each.status === "sent")) {
      const settled = settle(
        this.outbox,
        own ?? "",
        own === undefined ? [] : usersOf(transcript),
        Date.now(),
        own === undefined ? [] : transcript.messages.map((each) => each.id),
      );

      if (settled.length !== this.outbox.length) this.setOutbox(settled);
    }

    // The agents the session started itself, and which of them are new since it was shown
    const started = this.started(
      this.following,
      this.parents(family, this.adopter),
      family,
    );

    if (family !== undefined) {
      const known = (this.knownAgents ??= new Set(
        started.map((each) => each.id),
      ));

      for (const each of started)
        if (!known.has(each.id)) {
          known.add(each.id);
          this.freshAgents.add(each.id);
        }
    }

    const agents = `${transcript.older ?? ""}|${started.map((each) => `${each.id}@${each.at}`).join(",")}`;

    if (
      this.itemsOf?.messages !== transcript.messages ||
      this.itemsOf.replaces !== replaces ||
      this.itemsOf.pending !== this.outbox ||
      this.itemsOf.scope !== scope ||
      this.itemsOf.own !== own ||
      this.itemsOf.agents !== agents
    ) {
      this.itemsOf = {
        messages: transcript.messages,
        replaces,
        pending: this.outbox,
        scope,
        own,
        agents,
      };

      const { messages: shown, ahead } = this.asTyped(
        transcript.messages,
        session?.id,
      );

      const entries = this.entries(shown);

      const messages = entries.flatMap((entry) =>
        entry.kind === "turn" ? entry.turn.messages : [entry.message],
      );

      // Each agent's card goes after the message that started it, or, for one
      // no message names, after the last that had begun when it started
      const placed = placeAgents(
        messages.map((message) => DateTime.toEpochMillis(message.at)),
        started,
        transcript.older !== undefined,
        startsOf(messages),
      );

      const agentsRow = (ids: ReadonlyArray<SessionId>): ReadonlyArray<Item> =>
        ids[0] === undefined ? [] : [{ key: `agents:${ids[0]}`, agents: ids }];

      // The index of the next entry's first message
      let next = 0;

      const items: ReadonlyArray<Item> = [
        ...(replaces === undefined
          ? []
          : [{ key: "divider", divider: replaces }]),
        ...agentsRow(placed.get(-1) ?? []),
        ...entries.flatMap((entry): ReadonlyArray<Item> => {
          const from = next;

          next += entry.kind === "turn" ? entry.turn.messages.length : 1;

          return entry.kind === "message"
            ? [
                { key: entry.message.id, message: entry.message },
                ...agentsRow(placed.get(from) ?? []),
              ]
            : partsOf(
                entry.turn,
                (index) => placed.get(from + index) ?? [],
              ).flatMap(({ turn, after }) => [
                { key: turn.key, turn, reply: entry.turn },
                ...agentsRow(after),
              ]);
        }),
        // Beside a worker's chat only what hasn't gone is shown: what was sent lands in the coordinator's own transcript
        ...(scope === undefined
          ? []
          : pendingOf(this.outbox, scope).filter(
              (entry) =>
                !ahead.has(entry.key) &&
                (own !== undefined || entry.status !== "sent"),
            )
        ).map((entry) => ({ key: `pending:${entry.key}`, pending: entry })),
      ];

      if (this.toggled.size > 0)
        for (const [key, open] of carried(
          this.toggled,
          groupsIn(this.items),
          groupsIn(items),
        ))
          if (open === undefined) this.toggled.delete(key);
          else this.toggled.set(key, open);

      this.items = items;

      this.virtualizer.setOptions({
        count: items.length,
        getItemKey: (index) => items[index]?.key ?? index,
      });
    }
  }

  override updated(changed: PropertyValues) {
    this.drawBar();

    if (this.movingConsumer.value !== this.menuMoving) {
      this.menuMoving = this.movingConsumer.value;
      this.agentsView.menu.refill();
    }

    if (changed.has("coordinators") && this.coordinators.size > 0) {
      setLauncherShortcuts(
        false,
        this.coordinators.values(),
        this.homeConsumer.value,
      );
      void this.deliverShare();
    }

    void enrich(this.renderRoot);

    const composer = this.composer.value;

    // The composer mounts once the coordinators have loaded, not on first render
    if (!this.focused && composer !== undefined) {
      this.focused = true;

      if (document.activeElement === document.body) composer.focus();
    }

    const scroller = this.scroller.value;

    if (scroller === undefined) return;

    if (this.restore !== undefined && this.view.status !== "loading") {
      const { restore } = this;

      this.pinned = restore.pinned;

      const placed =
        restore.place === undefined ? undefined : this.scrollFor(restore.place);

      scroller.scrollTop = restore.pinned
        ? scroller.scrollHeight
        : (placed ?? restore.top);
      this.top = scroller.scrollTop;
      this.restore = undefined;

      this.hold =
        restore.pinned || restore.place === undefined
          ? undefined
          : { ...restore.place, until: performance.now() + holdFor };
    } else if (this.pinned) {
      scroller.scrollTop = scroller.scrollHeight;
      this.top = scroller.scrollTop;
    } else {
      this.holdPlace(scroller);
    }

    this.dataset["session"] = this.following ?? "";
    this.dataset["status"] = this.view.status;
    this.dataset["connection"] = this.connection;
    this.dataset["coordinator"] =
      this.selectedConsumer.value?.coordinator ?? "";
    this.dataset["worker"] = this.selectedConsumer.value?.session ?? "";
  }

  /** A message's HTML, made again only when its content changed. */
  private markup(message: TranscriptMessage): Rendered {
    const print = textPrint(message);
    const known = this.rendered.get(message.id);

    if (known?.print === print) return known;

    const next: Rendered = {
      print,
      html: renderMarkdown(withLinks(saidText(message), imagesOf(message))),
      renders: (known?.renders ?? 0) + 1,
    };

    this.rendered.delete(message.id);
    this.rendered.set(message.id, next);

    for (const [old] of this.rendered) {
      if (this.rendered.size <= 600) break;

      this.rendered.delete(old);
    }

    return next;
  }

  /** Copies what he'd read, and shows the check for a moment. */
  private copy(key: string, text: string) {
    void this.copying.copy(text).then((worked) => {
      if (worked) this.copied = key;
      else
        toast("Couldn't copy the message", { tone: "danger", key: "session" });
    });
  }

  private copyButton(key: string, text: string) {
    const done = this.copied === key;

    return html`<gw-button
      class="copy"
      size="xs"
      appearance="plain"
      variant="neutral"
      labels="hide"
      icon=${done ? phCheck : phCopy}
      ?data-copied=${done}
      data-copy
      @click=${() => this.copy(key, text)}
      >${done ? "Copied" : "Copy message"}</gw-button
    >`;
  }

  /** A press on an `[Image N]` link in a message's text opens its picture, and one on a GitHub link its page here. */
  private openLinked(event: Event, images: ReadonlyArray<ImagePart>) {
    const link = event
      .composedPath()
      .find((target) => target instanceof HTMLAnchorElement);

    const index =
      link instanceof HTMLAnchorElement
        ? indexOf(link.getAttribute("href") ?? "")
        : undefined;

    if (index === undefined) {
      followGithubLink(event, this.openConsumer.value);

      return;
    }

    event.preventDefault();
    this.openImage(images, index);
  }

  private openImage(images: ReadonlyArray<ImagePart>, index: number) {
    const image = images[index];

    if (image !== undefined)
      void this.viewer.value?.show({
        src: sourceOf(image),
        name: image.name,
      });
  }

  /** A listed picture's address, fetched the first time it's drawn. */
  private picture(file: FilePart) {
    const server = serverOf(this.serverConsumer.value);

    if (this.pictures.has(file.id) || server === undefined)
      return this.pictures.get(file.id);

    this.pictures.set(file.id, undefined);

    void stored(server, file).then(
      (contents) => {
        this.pictures.set(file.id, URL.createObjectURL(contents));
        this.requestUpdate();
      },
      (error) => {
        // Refused, it stays a button naming it; one that never arrived is
        // asked for again at the next draw
        if (!(error instanceof Refused && error.status !== 0))
          this.pictures.delete(file.id);
      },
    );

    return undefined;
  }

  private async download(file: FilePart) {
    const server = serverOf(this.serverConsumer.value);

    if (server === undefined) return;

    this.unfetched.delete(file.id);

    try {
      await save(file, await stored(server, file));
    } catch {
      this.unfetched.add(file.id);
    }

    this.requestUpdate();
  }

  /** A file a message carried: a picture as a thumbnail, anything else to save. */
  private fileView(file: FilePart) {
    const picture = pictureTypes.has(file.mime)
      ? this.picture(file)
      : undefined;

    return picture === undefined
      ? html`<gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          icon=${phFile}
          data-download
          title=${`Save ${file.name}`}
          @click=${() => void this.download(file)}
          >${file.name} ·
          ${this.unfetched.has(file.id) ? "couldn't get it" : file.size}</gw-button
        >`
      : html`<button
          type="button"
          class="thumb"
          aria-label=${`Open ${file.name} full size`}
          @click=${() =>
            void this.viewer.value?.show({ src: picture, name: file.name })}
        >
          <img src=${picture} alt=${file.name} />
        </button>`;
  }

  /** What was said in one message: its Markdown, folded when it's long, and a link to Decisions when it asked him something. */
  private said(message: TranscriptMessage) {
    const { html: body, renders } = this.markup(message);
    const held = askedHeld(message.parts);
    const open = this.openConsumer.value;
    const long = isLong(saidText(message));
    const folded = long && !this.unfolded.has(message.id);
    const images = imagesOf(message);
    const files = filesOf(message);
    const skills = message.skills ?? [];

    return html`<div
      class="said"
      data-said=${message.id}
      ?data-clamped=${folded}
    >
      ${
        saidText(message) === "" && skills.length > 0
          ? nothing
          : html`<div
              class="body"
              data-message=${message.id}
              data-renders=${renders}
              @click=${(event: Event) => this.openLinked(event, images)}
            >
              ${unsafeHTML(body)}
            </div>`
      }
      ${
        images.length === 0
          ? nothing
          : html`<ul class="images" data-images>
              ${images.map(
                (image, index) =>
                  html`<li>
                    <button
                      type="button"
                      class="thumb"
                      data-image=${index}
                      aria-label=${`Open ${image.name} full size`}
                      @click=${() => this.openImage(images, index)}
                    >
                      <img src=${sourceOf(image)} alt=${image.name} />
                    </button>
                  </li>`,
              )}
            </ul>`
      }
      ${
        files.length === 0 && skills.length === 0
          ? nothing
          : html`<ul class="images" data-attached>
              ${skills.map(
                (skill) =>
                  html`<li data-skill=${skill.id}>
                    <gw-chip icon=${phPuzzlePiece}
                      >${skill.name} · skill</gw-chip
                    >
                  </li>`,
              )}
              ${files.map((file) => html`<li>${this.fileView(file)}</li>`)}
            </ul>`
      }
      ${
        long
          ? html`<gw-button
              class="more"
              size="small"
              appearance="outlined"
              variant="neutral"
              icon=${folded ? phCaretDown : phCaretUp}
              data-more
              @click=${() => {
                if (folded) this.unfolded.add(message.id);
                else this.unfolded.delete(message.id);

                this.requestUpdate();
              }}
              >${folded ? "Show more" : "Show less"}</gw-button
            >`
          : nothing
      }
      ${
        message.command === undefined
          ? nothing
          : sentRow(message.id, message.text, this.workView(false))
      }
      ${
        held === undefined
          ? nothing
          : html`<gw-button
              size="small"
              appearance="outlined"
              variant="neutral"
              data-held=${held}
              @click=${() =>
                open?.open({ area: "decisions", params: { held } })}
              >Open in Decisions</gw-button
            >`
      }
    </div>`;
  }

  /**
   * The messages with what was typed for those this page's commands made, as
   * the server's word may come after the message. `ahead` is the keys of the
   * commands still being sent whose message is already there.
   */
  private asTyped(
    messages: ReadonlyArray<TranscriptMessage>,
    session: SessionId | undefined,
  ) {
    const typed = new Map(this.typed);
    const ahead = new Set<string>();

    for (const [key, sending] of this.running) {
      if (sending.session !== session) continue;

      // An earlier command's message can come after this one was sent
      const had = new Set([...sending.had, ...typed.keys()]);
      const made = madeSince(messages, had, sending.command);

      if (made === undefined) continue;

      typed.set(made, sending.command);
      ahead.add(key);
    }

    return {
      ahead,
      messages:
        typed.size === 0
          ? messages
          : messages.map((message) => {
              const command = typed.get(message.id);

              return command === undefined || message.command !== undefined
                ? message
                : Object.assign({}, message, { command });
            }),
    };
  }

  /** A person's message. */
  private message(message: TranscriptMessage) {
    return html`<article
      class="message"
      data-id=${message.id}
      data-role=${message.role}
    >
      <header>
        <span>You</span>
        <span class="time">${time.format(DateTime.toDateUtc(message.at))}</span>
        ${this.copyButton(message.id, textWithSkills(message))}
      </header>
      ${this.said(message)}
    </article>`;
  }

  /** Where the agent's chat is kept: the page's address with the coordinator and the agent's session, so a new tab or a copied link opens it. */
  private agentHref(id: SessionId) {
    const url = new URL(location.href);

    const coordinator =
      this.coordinator?.id ?? this.view.session?.owner.coordinator;

    if (coordinator !== undefined)
      url.searchParams.set("coordinator", coordinator);

    url.searchParams.set("session", id);

    return url.toString();
  }

  /** What he opened or shut, kept by key so a row that scrolls away and back is as he left it. */
  private remember(key: string, open: boolean, fallback: boolean) {
    // A setting change, or a turn settling, opens or shuts rows itself, which isn't his choice
    if (open === (this.toggled.get(key) ?? fallback)) return;

    if (open === fallback) this.toggled.delete(key);
    else this.toggled.set(key, open);

    // The header's toggle says whether anything is still folded
    this.requestUpdate();

    // `pinned` is left as it is: at the bottom the view follows the row
    // as it glides, and anywhere else nothing moves it
  }

  /** How much of the open session's work shows: the setting, unless the header's toggle says otherwise. */
  private get shown(): Display {
    if (this.folding === undefined) return this.display;

    if (this.folding.open) return "expanded";

    return this.display === "expanded" ? "collapsed" : this.display;
  }

  /** What the work rows need from the chat: how much to show, whether it's going on now, and what he has opened. */
  private workView(live: boolean): WorkView {
    return {
      display: this.shown,
      live,
      open: (key, fallback) => this.toggled.get(key) ?? fallback,
      toggled: (key, open, fallback) => this.remember(key, open, fallback),
    };
  }

  /** The loaded transcript's groups of work, each with whether its turn is still at it. */
  private groups() {
    return this.items.flatMap((item) => {
      if (!("turn" in item)) return [];

      const live = this.live(item.reply.key);

      return item.turn.blocks.flatMap((block) =>
        block.kind === "work" ? [{ group: block, live }] : [],
      );
    });
  }

  /** Forgets what he opened or shut in the loaded transcript. */
  private clearFolds() {
    for (const { group } of this.groups())
      for (const key of foldKeys(group)) this.toggled.delete(key);
  }

  /**
   * Opens every row of the session's work, or goes back to the setting. With
   * the setting on Expanded that would shut nothing, so Collapse all folds
   * them as Collapsed does.
   */
  private foldAll(open: boolean) {
    const session = this.following;

    if (session === undefined) return;

    // The row he's reading stays put as those above it grow or shrink
    const place = this.pinned ? undefined : this.placeAt();

    this.hold = place && { ...place, until: performance.now() + holdFor };
    this.clearFolds();
    this.folding =
      open === (this.display === "expanded") ? undefined : { session, open };
    // What he'd opened by hand may be all that changed
    this.requestUpdate();
  }

  /** Expand all while anything in the loaded transcript is folded, Collapse all once it's all open. */
  private foldToggle() {
    const groups = this.groups();

    const open =
      groups.length === 0
        ? this.shown === "expanded"
        : groups.every(({ group, live }) =>
            allOpen(group, this.workView(live)),
          );

    return {
      open,
      label: open ? "Collapse all" : "Expand all",
      icon: open ? phArrowsInLineVertical : phArrowsOutLineVertical,
    };
  }

  /** The header's button for it; a narrow window has it in the menu instead. */
  private foldButton() {
    if (this.narrow || this.following === undefined) return nothing;

    const { open, label, icon } = this.foldToggle();

    return html`<gw-button
      size="small"
      appearance="plain"
      variant="neutral"
      labels="hide"
      toggle
      ?pressed=${open}
      label=${label}
      icon=${icon}
      data-fold-all
      @click=${() => this.foldAll(!open)}
      >${label}</gw-button
    >`;
  }

  /** The agents the session started where one of them did: a card each, or a fold when there are many. */
  private agentRow(key: string, ids: ReadonlyArray<SessionId>) {
    const { family, session, repos } = this.view;

    const owner = session?.owner.coordinator;

    const coordinator =
      (owner === undefined ? undefined : this.coordinators.get(owner)) ??
      this.coordinator;

    if (family === undefined || coordinator === undefined) return nothing;

    const now = Date.now();
    const asking = this.asking(this.held);
    const parents = this.parents(family, this.adopter);

    const cards = ids.flatMap((id) => {
      const agent = family.get(id);

      return agent === undefined
        ? []
        : [
            cardOf(
              agent,
              coordinator,
              this.repositories,
              (agent.owner.work === undefined
                ? undefined
                : repos.get(agent.owner.work)) ?? [],
              asking.get(id) ?? 0,
              askingUnder(id, parents, family, asking),
              now,
            ),
          ];
    });

    return agentsRow(key, cards, this.agentsView);
  }

  /** One row of an assistant turn: what it said, with its work in rows between, under a header on the first. */
  private turn({ turn, reply }: TurnRow, live: boolean) {
    const view = this.workView(live);
    const text = spoken(reply);

    return html`<article
      class="message"
      data-id=${turn.key}
      data-role="assistant"
      data-turn
    >
      ${
        // Notes alone, such as one that came in while idle, are just their row
        turn.key !== reply.key || onlyNotes(reply)
          ? nothing
          : html`<header>
              <span>Assistant</span>
              <span class="time"
                >${time.format(DateTime.toDateUtc(reply.at))}</span
              >
              ${text === "" ? nothing : this.copyButton(reply.key, text)}
            </header>`
      }
      ${repeat(
        turn.blocks,
        (block) =>
          block.kind === "work"
            ? `work:${block.key}`
            : `${block.kind}:${block.message.id}`,
        (block) => {
          if (block.kind === "work") return workGroup(block, view);

          if (block.kind === "say") return this.said(block.message);

          return html`<gw-alert tone="danger" data-turn-error
            >This reply failed: ${block.error}</gw-alert
          >`;
        },
      )}
    </article>`;
  }

  /** A message he sent that the transcript doesn't show yet, with where it is on its way. */
  private pendingBubble(entry: Entry) {
    const to = this.coordinators
      .values()
      .find((each) => each.id === entry.scope);

    const status = Match.value(entry.status).pipe(
      Match.when("queued", () => "Waiting to send"),
      Match.when("sending", () =>
        sendingLabel(
          this.uploading.get(entry.key),
          entry.files?.reduce((sum, file) => sum + file.bytes, 0) ?? 0,
        ),
      ),
      Match.when("sent", () => "Sent"),
      Match.when("failed", () => "Not sent"),
      Match.exhaustive,
    );

    const edit = html`<gw-button
      size="small"
      appearance="outlined"
      variant="neutral"
      icon=${phPencilSimple}
      data-edit
      @click=${() => this.edit(entry.key)}
      >Edit</gw-button
    >`;

    // What he can do with it: try again or take it back, or take it back or drop it while it waits
    const actions = Match.value(entry.status).pipe(
      Match.when(
        "failed",
        () =>
          html`<div class="failure">
            <p data-note role="alert">${entry.error ?? "It didn't send."}</p>
            <div class="actions">
              <gw-button
                size="small"
                appearance="filled"
                variant="neutral"
                icon=${phArrowClockwise}
                data-retry
                @click=${() => this.retry(entry.key)}
                >Retry</gw-button
              >
              ${edit}
            </div>
          </div>`,
      ),
      Match.when(
        "queued",
        () =>
          html`<div class="failure">
            <div class="actions">
              ${edit}
              <gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                icon=${phX}
                data-cancel
                @click=${() => this.cancel(entry.key)}
                >Cancel</gw-button
              >
            </div>
          </div>`,
      ),
      Match.orElse(() => nothing),
    );

    return html`<article
      class="pending"
      data-id=${entry.key}
      data-status=${entry.status}
      data-pending
    >
      <header>
        <span
          >${
            this.view.session?.id === to?.session
              ? "You"
              : `You to ${to?.name ?? "the coordinator"}`
          }</span
        >
        <span class="status" data-status-text>${status}</span>
      </header>
      <p class="text">${entry.text}</p>
      ${
        entry.files === undefined && entry.skills === undefined
          ? nothing
          : html`<ul class="files" data-files>
              ${entry.skills?.map(
                (skill) =>
                  html`<li data-skill=${skill.id}>
                    <gw-chip icon=${phPuzzlePiece}
                      >${skill.name} · skill</gw-chip
                    >
                  </li>`,
              )}
              ${entry.files?.map(
                (file) =>
                  html`<li data-file=${file.name}>
                    ${
                      file.preview === undefined
                        ? nothing
                        : html`<img src=${file.preview} alt="" data-thumb />`
                    }
                    <span>${file.name} · ${sizeLabel(file.bytes)}</span>
                  </li>`,
              )}
            </ul>`
      }
      ${
        entry.command !== undefined &&
        (entry.status === "sending" || entry.status === "sent")
          ? sendingRow()
          : nothing
      }
      ${actions}
    </article>`;
  }

  private row(item: Item) {
    if ("message" in item) return this.message(item.message);

    if ("turn" in item) return this.turn(item, this.live(item.reply.key));

    if ("pending" in item) return this.pendingBubble(item.pending);

    if ("agents" in item) return this.agentRow(item.key, item.agents);
    const selected = this.selectedConsumer.value;

    return html`<div class="divider" data-divider=${item.divider}>
      <span>Continues from</span>
      <button
        type="button"
        class="link"
        @click=${() => selected?.selectSession(item.divider)}
      >
        the session before it
      </button>
    </div>`;
  }

  /** Start fresh and Compact, for a coordinator that has a live session; each asks first. */
  private sessionActions(coordinator: Coordinator) {
    const { session } = this.view;

    if (
      coordinator.session === undefined ||
      (session?.id === coordinator.session && session.state === "ended")
    )
      return nothing;

    const pending = coordinator.checkpoint?.pending !== undefined;
    const fresh = pending ? "Starting fresh…" : "Start fresh";

    return html`${
      this.narrow
        ? nothing
        : html`<gw-button
              size="small"
              appearance="outlined"
              variant="neutral"
              label=${fresh}
              icon=${phArrowClockwise}
              data-start-fresh
              ?loading=${pending}
              @click=${(event: Event) =>
                this.askStartFresh(coordinator, event.currentTarget)}
              >${fresh}</gw-button
            >
            <gw-button
              size="small"
              appearance="outlined"
              variant="neutral"
              label="Compact"
              icon=${phArrowsInLineVertical}
              data-compact
              @click=${(event: Event) =>
                this.askCompact(coordinator, event.currentTarget)}
              >Compact</gw-button
            >`
    } `;
  }

  /** What a header button or the composer asks before it acts. */
  private confirmView() {
    return html`<gw-popover
      confirm
      heading=${this.confirming?.heading ?? ""}
      ${ref(this.keepPopover)}
      @close=${this.answered}
    >
      <p>${this.confirming?.text}</p>
      <gw-button
        slot="actions"
        size="small"
        variant="primary"
        value="confirm"
        data-confirm
        >${this.confirming?.label ?? "Confirm"}</gw-button
      >
    </gw-popover>`;
  }

  private askStartFresh(coordinator: Coordinator, anchor: EventTarget | null) {
    this.confirm(anchor instanceof Element ? anchor : undefined, {
      heading: `Start fresh with ${coordinator.name}?`,
      text: `${coordinator.name} saves its state once its current turn ends, then a new session takes over. Running workers carry on; its idle sessions are archived.`,
      label: "Start fresh",
      run: () => this.startFresh(coordinator),
    });
  }

  private askCompact(coordinator: Coordinator, anchor: EventTarget | null) {
    this.confirm(anchor instanceof Element ? anchor : undefined, {
      heading: `Compact ${coordinator.name}'s session?`,
      text: `OpenCode summarises the conversation so far and carries on in the same session. ${coordinator.name} gets its brief again.`,
      label: "Compact",
      run: () => this.compact(coordinator),
    });
  }

  /** What a narrow window's menu offers in place of the buttons: Expand all, About, and for a coordinator with a live session Start fresh and Compact. */
  private moreItems(coordinator: Coordinator, live: boolean) {
    const pending = coordinator.checkpoint?.pending !== undefined;
    const fold = this.following === undefined ? undefined : this.foldToggle();

    return [
      ...(fold === undefined
        ? []
        : [{ value: "fold-all", label: fold.label, icon: fold.icon }]),
      { value: "about", label: "About", icon: phInfo },
      ...(live
        ? [
            {
              value: "start-fresh",
              label: pending ? "Starting fresh…" : "Start fresh",
              icon: phArrowClockwise,
              disabled: pending,
            },
            {
              value: "compact",
              label: "Compact",
              icon: phArrowsInLineVertical,
            },
          ]
        : []),
    ];
  }

  /** An item of the narrow window's menu: the chat does what its button would. */
  private readonly onMore = (event: CustomEvent<MoreSelected>) => {
    const coordinator = this.coordinator;
    const { value, anchor } = event.detail;

    if (coordinator === undefined) return;

    if (value === "fold-all") this.foldAll(!this.foldToggle().open);
    else if (value === "about") this.aboutRef.value?.showAt(anchor);
    else if (value === "start-fresh")
      this.askStartFresh(coordinator, anchor ?? null);
    else if (value === "compact") this.askCompact(coordinator, anchor ?? null);
  };

  /**
   * The chat's controls, drawn into the page's header beside the jump button
   * (so the page has one row): the open coordinator's About, Start fresh,
   * Compact and menu, or a worker's Back, title, About and menu. The name
   * the jump button shows is the coordinator's; a coordinator's own is here
   * for assistive technology only.
   */
  private toolbar(coordinator: Coordinator | undefined) {
    const { session, work } = this.view;
    const selected = this.selectedConsumer.value;

    if (coordinator === undefined) return html`<h2 class="name">Chat</h2>`;

    const live =
      coordinator.session !== undefined &&
      !(session?.id === coordinator.session && session.state === "ended");

    if (selected?.session === undefined)
      return html`<h2 class="name">${coordinator.name}</h2>
        ${this.foldButton()}
        <upkeep-about
          .coordinator=${coordinator}
          .profile=${session?.profile}
          .inMenu=${this.narrow}
          ${ref(this.aboutRef)}
        ></upkeep-about>
        ${this.sessionActions(coordinator)}
        <upkeep-session-menu
          .session=${session}
          .coordinator=${coordinator}
          .more=${this.narrow ? this.moreItems(coordinator, live) : []}
          @more=${this.onMore}
        ></upkeep-session-menu>`;

    return html`<gw-button
        size="small"
        appearance="plain"
        variant="neutral"
        labels="hide"
        label=${`Back to ${coordinator.name}`}
        title=${`Back to ${coordinator.name}`}
        icon=${phCaretLeft}
        data-back
        @click=${() => selected.select(coordinator.id)}
        >Back to ${coordinator.name}</gw-button
      >
      <h2 class="title">
        ${session === undefined ? "Worker" : capitalised(session.title)}
      </h2>
      ${this.foldButton()}
      <upkeep-about
        .coordinator=${coordinator}
        .session=${session}
        .work=${work}
        .inMenu=${this.narrow}
        ${ref(this.aboutRef)}
      ></upkeep-about>
      <upkeep-session-menu
        .session=${session}
        .coordinator=${coordinator}
        .more=${this.narrow ? this.moreItems(coordinator, false) : []}
        @more=${this.onMore}
      ></upkeep-session-menu>`;
  }

  /** Draws the chat's controls into the page's header, if it has drawn one. */
  private drawBar() {
    const { bar } = this;

    if (bar === undefined) return;

    const coordinator = this.coordinator;

    if (coordinator === undefined) delete bar.dataset["view"];
    else
      bar.dataset["view"] =
        this.selectedConsumer.value?.session === undefined
          ? "coordinator"
          : "worker";

    render(this.toolbar(coordinator), bar, { host: this });
  }

  /** Whose a worker's chat is, under the header: its role, its coordinator and its work. */
  private subtitle(coordinator: Coordinator | undefined) {
    const { session, work } = this.view;

    if (
      coordinator === undefined ||
      this.selectedConsumer.value?.session === undefined
    )
      return nothing;

    return html`<p class="subtitle">
      <gw-chip size="xs">${session?.role ?? "worker"}</gw-chip>
      <span data-coordinator>${coordinator.name}</span>
      ${
        work === undefined
          ? nothing
          : html` · <span data-work>${work.title}</span>`
      }
      · read only, write to ${coordinator.name} below
    </p>`;
  }

  /**
   * What the session's move says: the open move that holds it (moving and
   * landed are information, a waiting one a warning with Cancel move), or
   * danger for one that failed within the hour.
   */
  private moveBanner() {
    const id = this.following;
    const moving = this.movingConsumer.value;

    if (id === undefined || moving === undefined) return nothing;

    const move = latest(moving.moves, id, Date.now());

    if (move === undefined) return nothing;

    const to = machineLabel(namesOf(moving.machines), move.to);

    if (move.state === "failed")
      return html`<gw-alert
        class="move"
        tone="danger"
        data-banner="move"
        data-move="failed"
        >Moving to ${to}
        failed${move.message === null ? "" : `: ${move.message}`}</gw-alert
      >`;

    const waiting = move.state === "waiting";

    return html`<gw-alert
      class="move"
      tone=${waiting ? "warning" : "info"}
      data-banner="move"
      data-move=${move.state}
      >${move.message ?? (move.state === "landed" ? `Landed on ${to}` : `Moving to ${to}`)}
      ${
        waiting
          ? keyed(
              move.id,
              html`<gw-action-button
                slot="actions"
                size="small"
                appearance="outlined"
                variant="neutral"
                data-cancel-move=${move.id}
                .action=${() => this.cancelMove(move.id, move.title)}
                >Cancel move</gw-action-button
              >`,
            )
          : nothing
      }</gw-alert
    >`;
  }

  private async cancelMove(move: MoveId, title: string) {
    const { remote } = this;

    if (remote === undefined)
      throw new Error("Couldn't cancel the move: the server didn't answer");

    let failed: string | undefined;

    await Actions.cancelMove(
      remote,
      move,
      capitalised(title),
      // The banner leaving says it worked
      (message, tone) => {
        if (tone !== "success") failed = message;
      },
    );

    if (failed === undefined) return;

    if (this.renderRoot.querySelector(`[data-cancel-move="${move}"]`) === null)
      toast(failed, { tone: "danger", key: "session" });

    throw new Error(failed);
  }

  private queuedBanner(session: Session) {
    return html`<gw-alert class="move" tone="info" data-banner="queued"
      >Waiting for a machine with room. It starts automatically once one is
      free.<gw-button
        slot="actions"
        size="small"
        appearance="outlined"
        variant="neutral"
        data-cancel-start
        @click=${() => this.cancelStart(session)}
        >Cancel start</gw-button
      ></gw-alert
    >`;
  }

  /** Drops a waiting start and goes back to the coordinator, as its menu's Cancel start does. */
  private cancelStart(session: Session) {
    const { remote } = this;
    const selected = this.selectedConsumer.value;

    if (remote === undefined) return;

    if (selected?.session === session.id) selected.select(selected.coordinator);

    void Actions.archiveSessions(remote, [
      { id: session.id, title: capitalised(session.title) },
    ]);
  }

  /**
   * Opens the session this one became, under its own coordinator: a waiting
   * start launches under another when its own retired.
   */
  private goTo(session: Session) {
    const selected = this.selectedConsumer.value;

    if (selected === undefined) return;

    const { coordinator } = session.owner;

    // A retired coordinator can't be written to, so what's half written to it goes along
    if (
      coordinator !== selected.coordinator &&
      this.coordinators.get(selected.coordinator)?.state === "retired"
    )
      this.composer.value?.carry(coordinator);

    selected.selectSession(session.id, coordinator);
  }

  private banner(coordinator: Coordinator | undefined) {
    return html`${this.moveBanner()}${this.statusBanner(coordinator)}`;
  }

  private statusBanner(coordinator: Coordinator | undefined) {
    const { status, successor } = this.view;
    const selected = this.selectedConsumer.value;

    if (this.connection === "unpaired")
      return html`<p class="banner" role="status" data-banner="unpaired">
        ${noteFor(this.connection)}
      </p>`;

    if (status === "ended" || status === "missing")
      return html`<p class="banner" role="status" data-banner="ended">
        ${status === "missing" ? "This session isn't there any more." : "This session has ended."}
        ${
          successor === undefined
            ? nothing
            : html`<gw-button
                size="small"
                appearance="outlined"
                variant="neutral"
                data-successor=${successor.id}
                @click=${() =>
                  successor.id === coordinator?.session
                    ? selected?.select(coordinator.id)
                    : this.goTo(successor)}
                >Go to its successor</gw-button
              >`
        }
      </p>`;

    if (this.view.session?.queued === true && status === "live")
      return this.queuedBanner(this.view.session);

    if (status === "unreachable")
      return html`<p class="banner" role="status" data-banner="unreachable">
        ${unreachableNote(
          this.movingConsumer.value?.machines.find(
            (each) => each.id === this.view.session?.machine,
          ),
          namesOf(this.movingConsumer.value?.machines ?? []),
          (at) => clock.format(at),
        )}
      </p>`;

    if (this.connection === "reconnecting")
      return html`<p class="banner" role="status" data-banner="reconnecting">
        Reconnecting to the server.
      </p>`;

    return nothing;
  }

  /** Whether the reply is the newest one in a session still at work, so a call with no result is still running. */
  private live(reply: string) {
    const state = this.view.session?.state;

    if (state === undefined || state === "idle" || state === "ended")
      return false;

    const newest = this.items.findLast((each) => "reply" in each);

    return (
      newest !== undefined && "reply" in newest && newest.reply.key === reply
    );
  }

  private list() {
    const virtualizer = this.virtualizer.getVirtualizer();
    const { status } = this.view;

    const loadingFirst =
      status === "loading" &&
      this.items.length === 0 &&
      this.connection !== "refused" &&
      this.connection !== "unpaired";

    return html`<div class="frame">
      <div
        class="scroll"
        data-scroller
        ${ref(this.scroller)}
        @scroll=${this.onScroll}
        @wheel=${this.releaseHold}
        @touchstart=${this.releaseHold}
        @pointerdown=${this.releaseHold}
        @keydown=${this.releaseHold}
      >
        ${
          this.items.length === 0 && status !== "loading"
            ? html`<p class="empty">${emptyNote(status)}</p>`
            : nothing
        }
        ${
          loadingFirst
            ? html`<div
                class="skeleton"
                role="status"
                aria-busy="true"
                aria-label="Loading messages"
                data-skeleton
              >
                <gw-skeleton class="you"></gw-skeleton>
                <gw-skeleton-lines lines="3"></gw-skeleton-lines>
                <gw-skeleton></gw-skeleton>
                <gw-skeleton-lines lines="4"></gw-skeleton-lines>
              </div>`
            : nothing
        }
        <div class="sizer" style="height: ${virtualizer.getTotalSize()}px">
          ${repeat(
            virtualizer.getVirtualItems(),
            (virtual) => virtual.key,
            (virtual) => {
              const item = this.items[virtual.index];

              return item === undefined
                ? nothing
                : html`<div
                    class="row"
                    data-index=${virtual.index}
                    data-key=${item.key}
                    style="transform: translateY(${virtual.start}px)"
                    ${ref((element) => {
                      if (element instanceof HTMLElement)
                        virtualizer.measureElement(element);
                    })}
                  >
                    <div class="column">${this.row(item)}</div>
                  </div>`;
            },
          )}
        </div>
      </div>
      ${
        this.away && this.items.length > 0
          ? html`<gw-button
              class="jump"
              size="small"
              appearance="filled"
              variant="neutral"
              icon=${phArrowDown}
              data-jump
              @click=${() => this.jump()}
              >Jump to latest</gw-button
            >`
          : nothing
      }
    </div>`;
  }

  private form(coordinator: Coordinator | undefined) {
    if (coordinator === undefined) return nothing;

    const { session, status } = this.view;

    // Stop is for the coordinator's own session, not a worker's shown beside it
    const own = session?.id === coordinator.session && status === "live";

    const starts =
      coordinator.session === undefined ||
      (session?.id === coordinator.session && status === "ended");

    // The card shows only Stop, so assistive technology is told the rest
    const sessionState =
      own && session !== undefined
        ? stateWords(session.state, session.until)
        : starts
          ? "Not running"
          : "";

    const model =
      starts || coordinator.session === undefined
        ? undefined
        : (this.view.family?.get(coordinator.session) ??
          (session?.id === coordinator.session ? session : undefined));

    return html`<upkeep-composer
      .name=${coordinator.name}
      .scope=${coordinator.id}
      ?starts=${starts}
      .blocked=${
        coordinator.state === "retired"
          ? `${coordinator.name} has been retired, so it can't be written to.`
          : undefined
      }
      .sessionState=${sessionState}
      .working=${own && session?.state === "running"}
      .stopping=${this.stopping !== undefined && this.stopping === coordinator.session}
      .queued=${
        pendingOf(this.outbox, coordinator.id).filter(
          (each) => each.status === "queued",
        ).length
      }
      .announce=${this.announce}
      .catalog=${this.catalogs.of(coordinator.id)?.catalog}
      .catalogFailure=${this.catalogs.of(coordinator.id)?.failure}
      .upkeep=${this.fromUpkeep.listing}
      @composer-catalog=${this.onCatalog}
      @composer-items=${this.onItems}
      @composer-upkeep=${this.onUpkeep}
      @composer-send=${this.onSend}
      @composer-stop=${this.onStop}
      ${ref(this.composer)}
    >
      <upkeep-session-model
        slot="model"
        .session=${model}
      ></upkeep-session-model>
    </upkeep-composer>`;
  }

  override render() {
    const coordinator = this.coordinator;
    const open = this.openConsumer.value;

    // Permissions from this session and its agents are at the foot of the
    // transcript. While the Needs-you column isn't showing (collapsed, or a
    // sheet) every open one is, so none is ever out of sight
    const away =
      open !== undefined &&
      (open.drawers.includes("right") || open.collapsed.includes("right"));

    return html`${this.subtitle(coordinator)} ${this.banner(coordinator)}
      ${this.list()}
      <upkeep-permissions
        foot
        ?pinned=${away}
        .names=${this.names(this.coordinators)}
        .within=${away ? undefined : this.chain(this.parents(this.view.family, this.adopter), this.following)}
      ></upkeep-permissions>
      ${this.form(coordinator)} ${this.confirmView()}
      <upkeep-rename-dialog ${ref(this.renamer)}></upkeep-rename-dialog>
      <upkeep-move-dialog ${ref(this.mover)}></upkeep-move-dialog>
      <upkeep-focus-dialog ${ref(this.focuser)}></upkeep-focus-dialog>
      <upkeep-image-viewer ${ref(this.viewer)}></upkeep-image-viewer>
      <upkeep-share-dialog ${ref(this.shareDialog)}></upkeep-share-dialog>`;
  }
}

customElements.define("upkeep-chat", Chat);
