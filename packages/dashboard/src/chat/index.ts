/**
 * The chat, `<upkeep-chat>`: the page. It shows the selected coordinator's
 * current session, or, when a worker is picked in the left column, that
 * worker's transcript, and the composer under it writes to the chat on show:
 * the coordinator, or the agent, unless it can't be written to. It mounts once
 * and stays: picking another coordinator, opening a sheet or resizing only
 * changes what it shows.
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
import "./about.ts";
import "./composer.ts";
import "./menu.ts";
import "./model.ts";
import type { SessionModel } from "./model.ts";
import { modelName } from "../models/switch.ts";
import { modelOf } from "../models/picked.ts";
import "./share.ts";
import "../permission/list.ts";
import { ContextConsumer } from "@lit/context";
import { fadeIn } from "@timmo001/groundwork-ui/motion.ts";
import { formattedText } from "@timmo001/groundwork-ui/styles.ts";
import { Copies, messageHeader, messageRowStyles } from "./message-row.ts";
import { jumpPill, jumpStyles } from "./jump.ts";
import { pendingMessage, pendingStyles } from "./pending.ts";
import {
  catchingView,
  emptyView,
  loadingView,
  olderFailedView,
  olderView,
  stateStyles,
} from "./states.ts";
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
import { pictureTypes, type RequestFile, videoTypes } from "@upkeep/api/files";
import { type CoordinatorId, SessionId, type WorkId } from "@upkeep/api/ids";
import type { Machine } from "@upkeep/api/machines/Schema";
import type { MoveId } from "@upkeep/api/moves/Schema";
import { unauthorized } from "@upkeep/api/remote";
import type { Repository } from "@upkeep/api/repositories";
import type { NotDelivered } from "@upkeep/api/requests/Schema";
import {
  type FilePart,
  type Catalog,
  type CommandFailed,
  type ImagePart,
  type LinkFailed,
  type NoRunner,
  type Session,
  type SessionEnded,
  type SessionNotFound,
  type SkillsRefused,
  type TakesNoMessages,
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
  Schedule,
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
  type Names,
  namesOf,
  unreachableNote,
} from "../sessions/moves.ts";
import type { Remote } from "../shell/remote.ts";
import { storedToken, tokenKey } from "../shell/token.ts";
import {
  shareCoordinators,
  readSharedFiles,
  shareShortcutId,
  takePendingShares,
} from "../shell/share.ts";
import { homeContext } from "../shell/home.ts";
import { uuid } from "../shell/uuid.ts";
import { answeringBy, askingBy, waitingFor } from "../sessions/nav.ts";
import { fetchRepositories } from "../sessions/repositories.ts";
import {
  noteFor,
  reconnecting,
  woken,
  type Connection,
} from "../sessions/watch.ts";
import { capitalised } from "../sessions/title.ts";
import { openWork } from "../sessions/tree.ts";
import {
  androidApp,
  releaseShared,
  openOutside,
  setLauncherShortcuts,
} from "../android-app.ts";
import { followGithubLink } from "../shell/github-link.ts";
import { Refused, serverOf } from "../shell/plain-http.ts";
import {
  phArrowClockwise,
  phArrowSquareOut,
  phArrowsInLineVertical,
  phArrowsOutLineVertical,
  phCaretDown,
  phCaretLeft,
  phCaretUp,
  phInfo,
  phLink,
  phPuzzlePiece,
} from "../icons.ts";
import type { About } from "./about.ts";
import type { MoreSelected } from "./menu.ts";
import type { ShareDialog } from "./share.ts";
import {
  agentsRow,
  agentStyles,
  waitingCards,
  type AgentsView,
} from "./agent-card.ts";
import { AgentLine, lineStyles } from "./agent-line.ts";
import { type Attached, sizeLabel } from "./attachments.ts";
import { fileStrip, fileStripStyles, type StripFile } from "./file-strip.ts";
import { save, stored, upload } from "./files.ts";
import { videoAddress, videoList, videoStyles } from "./video.ts";
import { StoredPictures } from "./stored-pictures.ts";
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
import {
  filesOf,
  imagesOf,
  indexOf,
  leftOutOf,
  sourceOf,
  withLinks,
} from "./images.ts";
import type { GwImageViewer } from "@timmo001/groundwork-ui/gw-image-viewer.ts";
import {
  foldToggled,
  messageHtml,
  fillKept,
  messageStyles,
  pressedPicture,
  ScrollStops,
} from "./message-html.ts";
import {
  pictureViewer,
  pictureViewerStyles,
  type Shown,
} from "./picture-viewer.ts";
import {
  abandoned,
  commanded,
  enqueue,
  type Entry,
  mark,
  messageId,
  next as nextEntry,
  remove,
  retried,
  sendTimeout,
  sentGrace,
  sentText,
  settle,
  shareOutbox,
  typedIn,
  pending as pendingOf,
} from "./outbox.ts";
import { Catalogs, type Source } from "./catalogs.ts";
import { endedAs, endedLine, heldWhole } from "./ended.ts";
import { insteadNote, type NoWay, noWayTo } from "./recipient.ts";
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
  fromPage,
  settledUpTo,
  saidText,
  textPrint,
  textWithSkills,
  type Page,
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
import { toldFold, toldStyles } from "./told.ts";
import {
  allOpen,
  foldKeys,
  workGroup,
  sendingRow,
  sentRow,
  workStyles,
  type Opened,
  type WorkView,
} from "./work.ts";
import { Wholes } from "./whole.ts";
import { keepChat, readChat } from "./device.ts";
import { forgetChats } from "../shell/kept-chats.ts";
import { toolOf, type Tool } from "./parts.ts";

type Status = "none" | "loading" | "live" | "ended" | "missing" | "unreachable";

/** What the chat knows of the session it shows. */
interface View {
  readonly status: Status;
  readonly session: Session | undefined;
  readonly work: Work | undefined;
  readonly transcript: Transcript;
  /** The rest of the newest page is still being read, so its place is held above. */
  readonly filling: boolean;
  /** The older messages couldn't be read, so that's said above, with a way to try again. */
  readonly olderFailed: boolean;
  /** What's shown was held from before, and nothing has said yet whether it's up to date. */
  readonly catchingUp: boolean;
  /** What the session was when its newest messages were read after it ended, as `endedAs` says. */
  readonly endedAs?: string | undefined;
  /** The session that took over from an ended one, when there is one. */
  readonly successor: Session | undefined;
  /** Every session of the same coordinator, by id, once read: the agents it started are found among them. */
  readonly family: ReadonlyMap<SessionId, Session> | undefined;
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

/** Completes once the page has drawn what was just set, or after a moment when it isn't drawing. */
const drawn = Effect.callback<void>((resume) => {
  let settle: number | undefined;

  const done = () => {
    stop();
    resume(Effect.void);
  };

  const frame = window.requestAnimationFrame(() => {
    settle = window.setTimeout(done);
  });

  const fallback = window.setTimeout(done, 100);

  const stop = () => {
    window.cancelAnimationFrame(frame);
    window.clearTimeout(settle);
    window.clearTimeout(fallback);
  };

  return Effect.sync(stop);
});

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
  | { readonly key: string; readonly pending: Entry }
  | { readonly key: string; readonly filling: true }
  | { readonly key: string; readonly olderFailed: true };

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
  filling: false,
  olderFailed: false,
  catchingUp: false,
  successor: undefined,
  family: undefined,
};

const loading: View = { ...none, status: "loading" };

const pageSize = 40;

/** How many of a chat's newest messages are asked for first, and drawn before the rest of the page. */
const firstSize = 15;

/** Sessions kept in memory to switch back to. */
const keptSessions = 8;

/** A page of older messages, asked for again a moment after it fails: undefined when it still can't be read. */
const readOlder = (
  id: SessionId,
  before: NonNullable<Transcript["older"]>,
  limit: number,
) =>
  Effect.gen(function* () {
    const sessions = yield* SessionsService.Service;

    return yield* sessions.transcript({
      session: id,
      before,
      limit,
      brief: true,
    });
  }).pipe(
    // A server that breaks on it answers with a defect, which is tried again too
    Effect.catchDefect(Effect.fail),
    Effect.retry({ times: 2, schedule: Schedule.spaced("2 seconds") }),
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );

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

/** How often what the chat says of a machine that's away is drawn again. */
const lineEvery = 5_000;

/** A moment to the second, for when a machine went away. */
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** What the list says where messages would be, by whether the session was read: an unreachable one wasn't, so it isn't shown as empty, and it names the machine that's away. */
const emptyNote = (
  status: Status,
  machine: Machine | undefined,
  names: Names,
) =>
  Match.value(status).pipe(
    Match.when("none", () => "Nothing to show yet."),
    Match.when("unreachable", () =>
      machine?.connected === true
        ? "Its messages couldn't be loaded. Trying again."
        : `Its messages can't be loaded while ${machine === undefined ? "its computer" : machineLabel(names, machine.id)} is away. They show here by themselves once it's back.`,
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
  | CommandFailed
  | TakesNoMessages;

const outboxKey = "upkeep.chat.outbox";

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
              TakesNoMessages: (refused) =>
                refused.run === undefined
                  ? `${name} is a subagent, so it takes no messages.`
                  : `${name} is a run's own agent, so it takes no messages.`,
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

/**
 * Who the composer writes to. `agent` is the one whose chat is on show; with a
 * `noWay` it can't be written to, and what's typed there goes to `coordinator`.
 */
interface Box {
  readonly coordinator: Coordinator;
  readonly agent:
    | {
        readonly id: SessionId;
        readonly name: string;
        readonly session: Session | undefined;
        readonly noWay: NoWay | undefined;
      }
    | undefined;
  /** The scope of the box's draft and history, which is its chat's. */
  readonly scope: string;
  /** The scope Send's messages wait under: who they go to. */
  readonly to: string;
  readonly name: string;
  readonly session: SessionId | undefined;
}

/** What the box offers of an agent it isn't writing to: nothing, so a `/` is only words. */
const noCatalog: Catalog = {
  commands: [],
  skills: [],
  agents: [],
  references: [],
  actions: [],
};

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
    repos: { state: true },
    outbox: { state: true },
    announce: { state: true },
    connection: { state: true },
    display: { state: true },
    away: { state: true },
    stopping: { state: true },
    confirming: { state: true },
    narrow: { state: true },
    bar: { state: true },
    held: { state: true },
    repositories: { state: true },
    folding: { state: true },
  };

  static override readonly styles = [
    formattedText(".body"),
    css`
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

      .subtitle {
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

      /* When there isn't room the permission cards give way and scroll, so the
         message box is always whole: the thread takes only what's left over */
      upkeep-permissions[foot] {
        display: flex;
        flex-direction: column;
        flex: 0 1 auto;
        min-height: 0;
      }

      .frame {
        position: relative;
        flex: 1 1 0;
        min-height: 0;
        display: flex;
        flex-direction: column;
        container-type: inline-size;
      }

      .scroll {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        /* A scrollbar that takes room is matched on the other side, and the rows
         give up that much of their padding, so messages stay over the box */
        scrollbar-gutter: stable both-edges;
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
        padding: var(--gw-space-2, 0.5rem)
          max(0px, var(--gw-space-3, 0.75rem) - (100cqw - 100%) / 2);
        box-sizing: border-box;
      }

      ${stateStyles}

      /* The rows keep this far off the sides, so the placeholder does too */
    .skeleton {
        width: calc(
          100% - 2 * max(0px, var(--gw-space-3, 0.75rem) - (100cqw - 100%) / 2)
        );
      }

      ${messageRowStyles}
      ${jumpStyles}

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

      ${fileStripStyles}

      /* Code here is flat and as tall as it is long */
      .body pre {
        max-height: none;
        padding: var(--gw-space-2, 0.5rem);
        font-family: var(--gw-font-mono, monospace);
        font-size: var(--gw-font-size-s, 0.875rem);
        background: var(--gw-color-surface-default, rgb(128 128 128 / 0.12));
        border: 0;
      }

      .body pre code {
        font-size: inherit;
      }

      /* A very long word, marked by markdown.ts, wraps in a column of its own width */
      .body [data-long] {
        display: inline-block;
        inline-size: min(20rem, 70vw);
        overflow-wrap: anywhere;
        vertical-align: top;
      }

      ${messageStyles}

      ${videoStyles}

      ${pictureViewerStyles}

    ${workStyles}
    ${toldStyles}

    ${agentStyles}
    ${lineStyles}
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

      ${pendingStyles}
    `,
  ];

  declare private coordinators: ReadonlyMap<CoordinatorId, Coordinator>;
  declare private view: View;
  declare private outbox: ReadonlyArray<Entry>;
  declare private announce: string;
  declare private connection: Connection;
  declare private display: Display;
  declare private away: boolean;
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
  private readonly copies = new Copies(
    this,
    { copy: "Copy message", copied: "Copied" },
    () =>
      toast("Couldn't copy the message", { tone: "danger", key: "session" }),
  );
  private stopDisplay: (() => void) | undefined;
  private stopStreaming: (() => void) | undefined;
  private remote: Remote | undefined;
  private coordinatorFiber: Fiber.Fiber<void> | undefined;
  private sessionFiber: Fiber.Fiber<void> | undefined;
  private reposFiber: Fiber.Fiber<void> | undefined;
  /** The repositories of each open piece of work, which badge its agents' cards. */
  declare private repos: ReadonlyMap<WorkId, ReadonlyArray<string>>;
  /** The session being followed: the selected worker, or the coordinator's own. */
  private following: SessionId | undefined;
  /** The session asked for, as the chat left behind knew it, to name it while it loads. */
  private seen: Session | undefined;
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
        filling: boolean;
        olderFailed: boolean;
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
  private readonly pictures = new StoredPictures(() => this.requestUpdate());
  private readonly wholes = new Wholes(() => this.requestUpdate());
  /** The listed files that couldn't be fetched when asked for. */
  private readonly unfetched = new Set<string>();
  /** The files the server kept for the replies drawn, by id. */
  private readonly keptFiles = new Map<string, RequestFile>();

  private readonly scroller = createRef<HTMLElement>();
  private readonly composer = createRef<Composer>();
  private readonly viewer = createRef<GwImageViewer>();
  private readonly shareDialog = createRef<ShareDialog>();
  private readonly renamer = createRef<RenameDialog>();
  private readonly switcher = createRef<SessionModel>();
  private readonly catalogs = new Catalogs(() => this.requestUpdate());
  private readonly fromUpkeep = new FromUpkeep(() => this.requestUpdate());
  private readonly redraw = () => this.requestUpdate();
  private readonly videoAddress = videoAddress(() =>
    serverOf(this.serverConsumer.value),
  );

  private stopShares: (() => void) | undefined;
  /** Shares waiting for the coordinators to load, or for the one before. */
  private readonly shared: Array<ShellShare> = [];
  private delivering = false;

  /** The agents the session has had, so one that turns up later is told apart and fades in. */
  private knownAgents: Set<SessionId> | undefined;
  private readonly freshAgents = new Set<SessionId>();

  private readonly runningLine = new AgentLine(this);
  private scrollStops: ScrollStops | undefined;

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

  private readonly answeringOf = memoised((held: OpenHeld) =>
    answeringBy(held.items),
  );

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
    menu: new RowMenu((row) => this.agentEntries(row)),
    drawn: (id, card) => {
      if (card instanceof HTMLElement && this.freshAgents.delete(id))
        fadeIn(card);
    },
  };

  /** The machines the agents' menu was last filled from, to fill an open one again when they're read. */
  private menuMoving: Moving | undefined;

  private lineTimer: number | undefined;
  private readonly mover = createRef<MoveDialog>();
  private readonly focuser = createRef<FocusDialog>();

  /** The menu of an agent's card: Open and its link, then what its row in the left column offers; an ended agent has only the first and its ID. */
  private agentEntries(card: Element) {
    const id = card.getAttribute("data-agent");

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
      model: modelName(modelOf(session), session.machine),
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
        switcher: this.switcher.value,
        // The model picker opens beside the card's ⋮, and gives it the focus back
        anchor: card.querySelector("[data-menu-trigger]") ?? undefined,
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

  /** The outbox as it's kept, this tab's part of it. */
  private readonly unsent = shareOutbox(outboxKey, {
    left: (entries) => this.setOutbox([...entries, ...this.outbox]),
    lost: (keys) =>
      this.setOutbox(this.outbox.filter((each) => !keys.has(each.key))),
  });

  constructor() {
    super();
    this.repos = new Map();
    this.coordinators = new Map();
    this.view = none;
    this.outbox = this.unsent.entries;
    this.announce = "";
    this.connection = "unpaired";
    this.display = readDisplay();
    this.away = false;
    this.copies.show(undefined);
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
      this.shared.push(share);
      void this.deliverShare();
    });
    this.display = readDisplay();
    this.stopDisplay = watchDisplay(() => {
      this.display = readDisplay();
      this.folding = undefined;
    });
    this.stopStreaming = watchStreaming(this.restream);
    document.addEventListener("visibilitychange", this.returned);
    this.scrollStops?.connect();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.scrollStops?.disconnect();
    this.stopShares?.();
    this.stopShares = undefined;
    this.stopDisplay?.();
    this.stopDisplay = undefined;
    this.stopStreaming?.();
    document.removeEventListener("visibilitychange", this.returned);
    this.stopStreaming = undefined;
    this.buttons.removeEventListener("change", this.onButtons);
    window.clearTimeout(this.lineTimer);

    // The header outlives the chat's controls drawn in it
    if (this.bar !== undefined) render(nothing, this.bar);
    this.stop();

    this.pictures.clear();
  }

  /**
   * A share from another app lands unsent in the box of the coordinator it
   * was sent to, or, when it names none, of the one picked for it. They're
   * taken one at a time, so one arriving behind the picker waits its turn.
   */
  private async deliverShare() {
    // Held until there are coordinators to choose from
    if (this.delivering || this.coordinators.size === 0) return;

    this.delivering = true;

    try {
      for (let share; (share = this.shared.shift()) !== undefined;)
        await this.landShare(share);
    } finally {
      this.delivering = false;
    }
  }

  private async landShare(share: ShellShare) {
    const text = shareText(share);
    const files = share.files ?? [];

    if (text === "" && files.length === 0) return;

    await this.updateComplete;

    const coordinators = shareCoordinators(
      this.coordinators.values(),
      this.homeConsumer.value,
    );

    const picked =
      coordinators.find((each) => shareShortcutId(each) === share.shortcutId) ??
      (await this.shareDialog.value?.ask({ text, files }, coordinators));

    if (picked === undefined) {
      releaseShared(files);

      return;
    }

    // To the chat, which closes any sheet or drawer over it. A sheet holding
    // typed text asks first, and the share waits in the coordinator's box
    const open = this.openConsumer.value;

    open?.leaveThen(() => {
      open.open("chat");
      this.selectedConsumer.value?.select(picked.id);
    });

    const known = readDraft(picked.id);

    if (text !== "")
      writeDraft(picked.id, known === "" ? text : `${known}\n\n${text}`);

    await this.updateComplete;
    // The box sets the last coordinator's files aside and takes this one's
    await this.composer.value?.updateComplete;

    if (files.length > 0) {
      const read = await readSharedFiles(
        files,
        this.composer.value?.heldFiles(picked.id) ?? [],
        releaseShared,
      );

      this.composer.value?.addFiles(read.files, read.problems, picked.id);
    }

    // Another chat may have been opened while the files were read
    if (this.composer.value?.scope === picked.id) this.composer.value.focus();
  }

  private stop() {
    for (const fiber of [
      this.coordinatorFiber,
      this.sessionFiber,
      this.reposFiber,
    ])
      if (fiber !== undefined) void Effect.runFork(Fiber.interrupt(fiber));

    this.coordinatorFiber = undefined;
    this.sessionFiber = undefined;
    this.reposFiber = undefined;
    this.repos = new Map();
  }

  /**
   * Follows the open work's repositories, which an agent's card is badged by
   * as the left column's row is. Once for the connection, since switching
   * chats changes nothing in it.
   */
  private followRepos() {
    const { remote } = this;

    if (remote === undefined || this.reposFiber !== undefined) return;

    /** A change to a piece of work: its repositories while it's open, nothing once it isn't. */
    const changed = (item: Work) => {
      const repos = new Map(this.repos);

      if (openWork.includes(item.state)) repos.set(item.id, item.repos);
      else repos.delete(item.id);

      this.repos = repos;
    };

    const follow = Effect.gen({ self: this }, function* () {
      const works = yield* WorkService.Service;
      const early: Array<Work> = [];
      let listed = false;

      const following = yield* works.changes().pipe(
        Stream.runForEach((item) =>
          Effect.sync(() => (listed ? changed(item) : early.push(item))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );

      const open = yield* works.list({ states: openWork });

      this.repos = new Map(open.map((item) => [item.id, item.repos] as const));

      for (const item of early) changed(item);

      listed = true;
      early.length = 0;

      yield* Fiber.join(following);
    }).pipe(Effect.scoped);

    this.reposFiber = remote.runFork(reconnecting(follow, () => undefined));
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
      const refused = Option.isSome(unauthorized(cause));

      this.connection = refused ? "refused" : "reconnecting";

      // A token the server no longer takes mustn't leave its chats behind
      if (refused) {
        this.kept.clear();
        void forgetChats();
      }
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

  /**
   * The page is shown again: follow afresh from what's held, as what was
   * followed may have died unnoticed. Hidden, which a reload does too: keep
   * what's on screen.
   */
  private readonly returned = () => {
    if (document.visibilityState === "visible") this.restream();
    else this.storeChat();
  };

  /** Shows the session the page now asks for, keeping where he was in the one it leaves. */
  private retarget() {
    const wanted = this.wanted();

    if (wanted === this.following && this.remote !== undefined) return;

    const remote = this.remote;

    this.storeChat();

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
    this.seen =
      wanted === undefined ? undefined : this.view.family?.get(wanted);
    this.following = wanted;
    this.loadingOlder = false;
    this.knownAgents = undefined;
    this.wholes.clear();
    this.freshAgents.clear();
    this.runningLine.reset();

    if (wanted === undefined) {
      this.view = this.coordinators.size === 0 ? loading : none;
      this.restore = { top: 0, pinned: true };

      return;
    }

    const kept = this.kept.get(wanted);

    this.view =
      kept === undefined ? loading : { ...kept.view, catchingUp: true };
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

  /**
   * Keeps the newest message in view as the thread's own height changes, as
   * when the running line comes or goes under it.
   */
  private readonly resizing = new ResizeObserver(() => {
    const scroller = this.scroller.value;

    if (scroller === undefined || !this.pinned) return;

    scroller.scrollTop = scroller.scrollHeight;
    this.top = scroller.scrollTop;
  });

  private sized: Element | undefined;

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
        "filling" in item ||
        "olderFailed" in item ||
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

  /** Keeps the chat on screen on the device, so a reload starts with it. */
  private storeChat() {
    const { following: id, view, connection } = this;

    if (
      id === undefined ||
      connection === "refused" ||
      view.status === "loading" ||
      view.status === "none"
    )
      return;

    void Effect.runFork(keepChat(id, view.transcript));
  }

  private keep(
    id: SessionId,
    view: View,
    top: number,
    pinned: boolean,
    place: Place | undefined,
  ) {
    // One still being filled is kept as it is, and filled from there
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
      this.revise(id, (view) => ({
        ...view,
        session,
        status: "unreachable",
        filling: false,
        catchingUp: false,
      }));
      this.movingConsumer.value?.refresh();
    };

    const loaded = (
      session: Session,
      page: {
        readonly messages: ReadonlyArray<TranscriptMessage>;
        readonly next?: string | undefined;
      },
      filling: boolean,
    ) =>
      this.revise(id, (view) => {
        const transcript = mergeLatest(view.transcript, page);

        return {
          ...view,
          session,
          filling,
          // Still said unless older messages came with this page
          olderFailed:
            view.olderFailed &&
            transcript.messages[0]?.id === view.transcript.messages[0]?.id,
          catchingUp: false,
          transcript,
          endedAs: endedAs(session),
          status: session.state === "ended" ? "ended" : "live",
        };
      });

    /** Whether the chat already shows this session's messages. */
    const shown = () =>
      this.following === id && this.view.transcript.messages.length > 0;

    const onScreen = () =>
      this.following === id ? this.view.transcript.messages : [];

    /** Whether what's on screen was read after the session ended, as it still is. */
    const whole = (session: Session) =>
      this.following === id && heldWhole(this.view.endedAs, session);

    /** An ended one held whole is shown as it is, with nothing read again. */
    const settled = (session: Session) =>
      this.revise(id, (view) => ({
        ...view,
        session,
        status: "ended",
        catchingUp: false,
      }));

    /** What the chat held was too far behind to follow from, so a fresh page takes its place. */
    const replaced = (page: Page) =>
      this.revise(id, (view) => ({
        ...view,
        catchingUp: false,
        transcript: fromPage(page),
      }));

    const restored = (transcript: Transcript) =>
      this.revise(id, (view) => ({ ...view, transcript }));

    const catching = (catchingUp: boolean) =>
      this.revise(id, (view) =>
        view.catchingUp === catchingUp ? view : { ...view, catchingUp },
      );

    /** The rest of the first page is coming: its place is held, and scrolling up doesn't ask for it too. */
    const filling = () => {
      if (this.following === id) this.loadingOlder = true;

      this.revise(id, (view) => ({
        ...view,
        filling: true,
        olderFailed: false,
      }));
    };

    /** Where a held chat's older messages are still to be read from: it was left before they came, or they couldn't be read. */
    const unread = () => {
      if (this.following !== id) return undefined;

      const { transcript, filling, olderFailed } = this.view;

      return filling || olderFailed || transcript.messages.length < pageSize
        ? transcript.older
        : undefined;
    };

    const prepend = (page: Page | undefined) => {
      if (this.following === id && this.view.filling)
        this.prependOlder(id, page);
    };

    /** The older messages of the first page, or that they couldn't be read. */
    const landed = (page: Page | undefined) =>
      page === undefined ? this.olderUnread(id) : prepend(page);

    /** Older messages that couldn't be read are asked for again. */
    const askAgain = () => {
      if (this.following === id && this.view.olderFailed) this.loadOlder(true);
    };

    /** The newest page read again, which leaves any older ones still on their way. */
    const reread = (session: Session, page: Page) =>
      loaded(session, page, this.view.filling);

    /** The session's own work, read after its messages. */
    const worked = (work: Work | undefined) =>
      this.revise(id, (view) => ({ ...view, work }));

    /** An unreachable one stays so: its messages weren't read, so it isn't empty. */
    const changed = (session: Session) => {
      const before = this.following === id ? this.view.session?.state : "idle";

      this.revise(id, (view) => ({
        ...view,
        session,
        status:
          session.state === "ended" && view.status !== "unreachable"
            ? "ended"
            : view.status,
      }));

      // It has settled, so what's on screen is worth keeping
      if (
        before !== undefined &&
        before !== session.state &&
        (session.state === "idle" || session.state === "ended")
      )
        this.storeChat();
    };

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

    const badges = () => this.followRepos();

    const coordinatorSession = (coordinator: CoordinatorId) =>
      this.coordinators.get(coordinator)?.session;

    /** Where the sessions listed have to reach back to: the oldest message shown, or the session's start. */
    const oldest = (session: Session) =>
      (this.following === id
        ? this.view.transcript.messages[0]?.at
        : undefined) ?? session.startedAt;

    return Effect.gen(function* () {
      const sessions = yield* SessionsService.Service;
      const works = yield* WorkService.Service;

      // One not on screen may be kept on the device, which reads in a moment
      if (!shown()) {
        const stored = yield* readChat(id);

        if (stored !== undefined && !shown()) restored(stored);
      }

      // A chat already on screen only needs what landed since
      const held = shown();

      if (held) catching(true);

      // The newest message there was once following began: holding it is being up to date
      let awaited: string | undefined;
      // One on screen unfinished from before hasn't its text until the follow brings it
      const brought = new Set<string>();

      /** The chat is up to date once it holds `newest`. */
      const upTo = (newest: string | undefined) => {
        awaited = newest;

        if (
          newest !== undefined &&
          !onScreen().some(
            (each) =>
              each.id === newest &&
              (each.unfinished !== true || brought.has(newest)),
          )
        )
          return;

        catching(false);
      };

      const arrived = (message: TranscriptMessage) => {
        apply(message);
        brought.add(message.id);

        if (message.id === awaited) catching(false);
      };

      /**
       * Brings what the chat doesn't hold: everything after `from`, as it
       * lands, or a fresh page first when that's too far back to follow from.
       */
      const follow = (from: string | undefined) =>
        Effect.gen(function* () {
          let after = from;

          for (;;) {
            const missed = yield* sessions
              .follow({
                session: id,
                brief: true,
                ...(readStreaming() && { live: true }),
                ...(after !== undefined && { after }),
              })
              .pipe(
                Stream.runForEach((message) =>
                  Effect.sync(() => arrived(message)),
                ),
                Effect.as(false),
                Effect.catchTag("AfterNotFound", () => Effect.succeed(true)),
              );

            if (!missed) return;

            const page = yield* sessions.transcript({
              session: id,
              limit: pageSize,
              brief: true,
            });

            replaced(page);
            after = settledUpTo(fromPage(page).messages);
          }
        }).pipe(Effect.forkScoped({ startImmediately: true }));

      // The newest messages are asked for at the press, beside the session itself
      const newest = held
        ? undefined
        : yield* sessions
            .transcript({ session: id, limit: firstSize, brief: true })
            .pipe(Effect.forkScoped({ startImmediately: true }));

      const found = yield* Effect.result(sessions.get({ session: id }));

      if (Result.isFailure(found)) {
        status("missing");
        catching(false);

        return yield* Effect.never;
      }

      const session = found.success;
      // One that has ended writes nothing more, so it's read once
      const ended = session.state === "ended";

      // The connection back, or the page shown again, asks again for older messages that couldn't be read
      yield* woken.pipe(
        Effect.andThen(Effect.sync(askAgain)),
        Effect.forever,
        Effect.forkScoped,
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

      let following: Fiber.Fiber<void, unknown> | undefined;
      // Only the newest are asked for at first, so the rest of the page follows
      let rest: string | undefined;

      const failed = Effect.tapError(() =>
        Effect.sync(() => unreachable(session)),
      );

      if (newest === undefined && !ended) {
        changed(session);

        rest = unread();

        if (rest !== undefined) filling();

        following = yield* follow(settledUpTo(onScreen()));

        // Says the machine answers, which a follow with nothing new doesn't
        const latest = yield* failed(
          sessions.transcript({ session: id, limit: 1, brief: true }),
        );

        status("live");
        upTo(latest.messages[0]?.id);
      } else if (newest === undefined && whole(session)) {
        // Nothing has been written since it was read: only older ones may be missing
        rest = unread();

        settled(session);

        if (rest !== undefined) filling();
      } else {
        const page = yield* failed(
          newest === undefined
            ? sessions.transcript({
                session: id,
                limit: pageSize,
                brief: true,
              })
            : Fiber.join(newest),
        );

        rest = newest === undefined ? undefined : page.next;

        if (rest !== undefined) filling();

        loaded(session, page, rest !== undefined);

        if (!ended) {
          const after = settledUpTo(fromPage(page).messages);

          following = yield* follow(after);

          // With nothing to follow from, what landed between is read again
          if (after === undefined)
            yield* sessions
              .transcript({ session: id, limit: firstSize, brief: true })
              .pipe(
                Effect.tap((again) =>
                  Effect.sync(() => reread(session, again)),
                ),
                Effect.ignore,
                Effect.forkScoped,
              );
        }
      }

      // Everything else is asked for once the messages are on screen
      yield* drawn;

      const older =
        rest === undefined
          ? Effect.void
          : readOlder(id, rest, pageSize - firstSize).pipe(
              Effect.tap((found) => Effect.sync(() => landed(found))),
              Effect.asVoid,
              // A reconnect can stop this midway, which mustn't leave the place held
              Effect.onInterrupt(() => Effect.sync(() => prepend(undefined))),
            );

      const ownWork =
        session.owner.work === undefined
          ? Effect.void
          : Effect.option(works.get({ work: session.owner.work })).pipe(
              Effect.tap((found) =>
                Effect.sync(() => worked(Option.getOrUndefined(found))),
              ),
            );

      yield* Effect.sync(badges);

      let next: Session | undefined;

      // The coordinator's sessions, which the agents this one started are among; what changed while they loaded goes over them
      const kindred = Effect.gen(function* () {
        // Only those still going, and those that lasted into what's shown
        const all = yield* sessions.list({
          coordinator: session.owner.coordinator,
          since: oldest(session),
        });

        // The coordinator's own may have ended before that, and the box asks whether it has
        const own = coordinatorSession(session.owner.coordinator);

        const ownSession =
          own === undefined || own === id || all.some((each) => each.id === own)
            ? Option.none<Session>()
            : yield* Effect.option(sessions.get({ session: own }));

        family([...all, ...Option.toArray(ownSession)]);

        // What a waiting start became is asked for by its own id: it's under another coordinator when its own retired
        next = (
          waitingStart(id) ? yield* sessions.list({ replaces: id }) : all
        ).find((each) => each.replaces === id);

        // It may have launched before the changes were followed
        if (waiting && next !== undefined) launched(next);

        for (const each of earlyKin) kin(each);

        kinListed = true;
        earlyKin.length = 0;
      });

      // Which sessions to list goes by the oldest message, so the older are read first
      yield* Effect.all([Effect.andThen(older, kindred), ownWork], {
        concurrency: "unbounded",
        discard: true,
      });

      if (following === undefined) {
        successor(next);

        return yield* Effect.never;
      }

      // A waiting start's transcript ends as it launches, just before the
      // session it became is told of, so the changes are what's waited on
      yield* Fiber.join(waiting ? watching : following);
    }).pipe(Effect.scoped);
  }

  private loadOlder(again = false) {
    const { remote, following, view } = this;
    const older = view.transcript.older;

    if (remote === undefined || following === undefined || older === undefined)
      return;

    // Once it couldn't be read, only Try again or a reconnect asks again
    if (this.loadingOlder || (view.olderFailed && !again)) return;

    this.loadingOlder = true;

    const id = following;

    if (again)
      this.revise(id, (current) => ({
        ...current,
        filling: true,
        olderFailed: false,
      }));

    void remote.runFork(
      readOlder(id, older, pageSize).pipe(
        Effect.tap((page) =>
          page === undefined
            ? Effect.sync(() => this.olderUnread(id))
            : Effect.sync(() => this.prependOlder(id, page)).pipe(
                Effect.andThen(this.olderKin(id)),
              ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (this.following === id) this.loadingOlder = false;
          }),
        ),
      ),
    );
  }

  /** The older messages couldn't be read: that's said where they would be. */
  private olderUnread(id: SessionId) {
    if (this.following !== id) return;

    this.loadingOlder = false;

    this.revise(id, (current) => ({
      ...current,
      filling: false,
      olderFailed: true,
    }));
  }

  /** Lists the sessions again, back to the oldest message shown: older messages can name agents that ended before the last listing reached. */
  private olderKin(id: SessionId) {
    return Effect.gen({ self: this }, function* () {
      const { session, transcript, family } = this.view;
      const since = transcript.messages[0]?.at;

      if (
        this.following !== id ||
        session === undefined ||
        family === undefined ||
        since === undefined
      )
        return;

      const sessions = yield* SessionsService.Service;

      const all = yield* sessions.list({
        coordinator: session.owner.coordinator,
        since,
      });

      this.revise(id, (view) => {
        const known = view.family ?? new Map<SessionId, Session>();
        const found = all.filter((each) => !known.has(each.id));

        // They're older ones, not agents started since the chat was opened
        for (const each of found) this.knownAgents?.add(each.id);

        return {
          ...view,
          family: new Map([
            ...known,
            ...found.map((each) => [each.id, each] as const),
          ]),
        };
      });
    }).pipe(Effect.ignore);
  }

  /** Puts an older page, when one was read, in front of what's shown, keeping what's being read where it is. */
  private prependOlder(id: SessionId, page: Page | undefined) {
    if (this.following !== id) return;

    this.loadingOlder = false;

    const reading = this.readingPlace();

    this.revise(id, (current) => ({
      ...current,
      filling: false,
      olderFailed: current.olderFailed && page === undefined,
      transcript:
        page === undefined
          ? current.transcript
          : prependPage(current.transcript, page),
    }));

    if (page === undefined || reading === undefined) return;

    const { last, place } = reading;

    void this.updateComplete.then(() => {
      const scroller = this.scroller.value;

      if (this.following !== id || scroller === undefined) return;

      const key = this.items[indexHolding(this.items, last)]?.key;

      if (key === undefined || this.pinned) return;

      this.hold = { ...place, key, until: performance.now() + olderHoldFor };
      this.holdPlace(scroller);
    });
  }

  private setOutbox(entries: ReadonlyArray<Entry>) {
    this.outbox = entries;
    this.prune();
    this.unsent.write(entries);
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

  /** Who the composer writes to, for the chat on show. */
  private box(): Box | undefined {
    const { coordinator } = this;

    if (coordinator === undefined) return undefined;

    const own: Box = {
      coordinator,
      agent: undefined,
      scope: coordinator.id,
      to: coordinator.id,
      name: coordinator.name,
      session: coordinator.session,
    };

    const id = this.selectedConsumer.value?.session;

    if (id === undefined || id === coordinator.session) return own;

    const session = [this.view.session, this.seen].find(
      (each) => each?.id === id,
    );

    // A coordinator's earlier session is still the coordinator's chat
    if (session?.role === "coordinator") return own;

    const name =
      session === undefined ? "the agent" : capitalised(session.title);

    const { machine } = this.sessionMachine();

    const noWay = noWayTo(
      session,
      this.following === id && this.view.status === "missing",
      (machine === undefined
        ? this.view.status === "unreachable"
        : !machine.connected) && !this.inMove(),
    );

    const agent = { id, name, session, noWay };

    return noWay === undefined
      ? { coordinator, agent, scope: id, to: id, name, session: id }
      : { ...own, agent, scope: id };
  }

  /** The agent the composer writes to, when the chat on show is one that can be. */
  private written(box: Box) {
    return box.agent?.noWay === undefined ? box.agent : undefined;
  }

  private catalogSource(): Source | undefined {
    const box = this.box();
    const { remote } = this;

    if (box === undefined || remote === undefined) return undefined;

    const agent = this.written(box);

    if (box.agent !== undefined && agent === undefined) return undefined;

    return {
      remote,
      of:
        agent === undefined
          ? { coordinator: box.coordinator.id }
          : { session: agent.id },
      key: box.to,
      name: box.name,
      session: box.session,
      running:
        this.view.session?.id === box.session &&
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
      this.fromUpkeep.read(
        remote,
        serverOf(this.serverConsumer.value),
        // A worker's chat counts as its coordinator's
        this.view.session?.owner.coordinator ?? this.coordinator?.id,
      );
  };

  /** One of Upkeep's own actions, typed or picked in the composer. */
  private readonly onUpkeep = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;

    const coordinator = this.coordinator;

    // Upkeep's actions are the coordinator's, and an agent's box lists none
    if (coordinator === undefined || this.box()?.agent !== undefined) return;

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

    const box = this.box();

    if (box === undefined) return;

    const detail: ComposerSend = event.detail;
    const agent = this.written(box);

    // Whether the chat on show is the one it goes to
    const mine =
      (box.agent === undefined || agent !== undefined) &&
      this.view.session?.id === box.session;

    // The composer has already emptied its box: cancelling the event gives the text back
    try {
      const key = messageId(Date.now(), uuid());

      if (detail.attachments.length > 0)
        this.attached.set(key, detail.attachments);

      this.pinned = true;
      this.setOutbox(
        enqueue(this.outbox, {
          key,
          scope: box.to,
          agent: box.agent && {
            session: box.agent.id,
            name: box.agent.name,
          },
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

    this.say(detail.steer ? `Steering ${box.name}` : `Sending to ${box.name}`);
    this.pump(box.to);
  };

  /** Stops the turn that the session written to is on, leaving it open and idle. */
  private readonly onStop = () => {
    const { remote } = this;
    const box = this.box();

    const session =
      box?.agent === undefined ? box?.session : this.written(box)?.id;

    if (
      remote === undefined ||
      session === undefined ||
      this.stopping !== undefined
    )
      return;

    this.stopping = session;

    const name = box?.name ?? "The session";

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

  /** Sends the oldest message waiting for a recipient, then the next once it has gone. */
  private pump(scope: string) {
    const { remote } = this;
    const entry = nextEntry(this.outbox, scope);

    if (entry === undefined) return;

    const agent = entry.agent?.session === scope ? entry.agent : undefined;

    const coordinator =
      agent === undefined
        ? this.coordinators.values().find((each) => each.id === scope)
        : undefined;

    const name = agent?.name ?? coordinator?.name;

    if (remote === undefined || name === undefined) {
      this.setOutbox(
        mark(this.outbox, entry.key, "failed", "Not connected to the server."),
      );

      return;
    }

    this.setOutbox(mark(this.outbox, entry.key, "sending"));

    const { key, command } = entry;
    const text = sentText(entry);
    const skills = entry.skills?.map((each) => each.id);
    // A command or a skill is checked against a session, so it can't start one
    const needsSession = command !== undefined || skills !== undefined;
    const steer = entry.steer === true;
    const files = this.attached.get(key) ?? [];
    const server = serverOf(this.serverConsumer.value);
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

    // A started session shows the message as its first; only a coordinator
    // is ever started one
    const start = (
      to: Coordinator,
      attached: { readonly files?: ReadonlyArray<string> },
    ) =>
      Effect.gen(function* () {
        const coordinators = yield* Coordinators.Service;

        const fresh = yield* coordinators.freshSession({
          coordinator: to.id,
          ...(!needsSession && text !== "" && { handover: text }),
          reason: "by-hand",
          ...(!needsSession && attached),
        });

        const now = yield* Effect.option(
          coordinators.get({ coordinator: to.id }),
        );

        if (Option.isSome(now)) taken(now.value);

        if (!needsSession) return { how: "started" as const };

        return yield* put(fresh.id, attached);
      });

    // What's for an agent goes to its session or fails: it never goes elsewhere
    const deliver = (attached: { readonly files?: ReadonlyArray<string> }) =>
      coordinator === undefined
        ? put(SessionId.make(scope), attached)
        : sayOrStart(
            coordinator.session,
            (to) => put(to, attached),
            start(coordinator, attached),
          );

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
                `${name} didn't answer in time.`,
              ),
            );
            this.say(`The message to ${name} did not send`);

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
          this.say(`Sent to ${name}`);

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
                name,
                Option.getOrUndefined(Cause.findErrorOption(cause)),
              ),
            ),
          );
          this.say(`The message to ${name} did not send`);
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

    const chat = typedIn(entry);
    const known = readDraft(chat);
    const files = this.attached.get(key) ?? [];

    writeDraft(
      chat,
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

  /** The scope of the chat whose pending bubbles show: the box's. */
  private get bubbles(): string | undefined {
    return this.box()?.scope;
  }

  /** The coordinator's own session as the one that adopts its un-parented workers: only in its own chat. */
  private get adopter(): SessionId | undefined {
    const own = this.coordinator?.session;

    return own !== undefined && own === this.following ? own : undefined;
  }

  override willUpdate() {
    const source = this.catalogSource();

    if (source !== undefined) this.catalogs.follow(source);

    const { transcript, session, family, filling, olderFailed } = this.view;

    // The session before a launched waiting start is its empty placeholder, not one to go back to
    const replaces =
      session?.replaces !== undefined && waitingStart(session.replaces)
        ? undefined
        : session?.replaces;

    const scope = this.bubbles;
    const box = this.box();
    const agentChat = box?.agent !== undefined;

    // The scope whose sent messages this transcript can show
    const own =
      box !== undefined &&
      session?.id === (box.agent?.id ?? box.coordinator.session)
        ? box.scope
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

    const agents = `${transcript.older ?? ""}|${family === undefined}|${started.map((each) => `${each.id}@${each.at}`).join(",")}`;

    if (
      this.itemsOf?.messages !== transcript.messages ||
      this.itemsOf.replaces !== replaces ||
      this.itemsOf.pending !== this.outbox ||
      this.itemsOf.scope !== scope ||
      this.itemsOf.own !== own ||
      this.itemsOf.agents !== agents ||
      this.itemsOf.filling !== filling ||
      this.itemsOf.olderFailed !== olderFailed
    ) {
      this.itemsOf = {
        messages: transcript.messages,
        replaces,
        pending: this.outbox,
        scope,
        own,
        agents,
        filling,
        olderFailed,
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
      // no message names, after the last that had begun when it started. Until
      // the sessions are listed, a message that started some keeps their place
      const placed =
        family === undefined
          ? new Map(
              messages.flatMap((message, index) =>
                message.children === undefined
                  ? []
                  : [[index, message.children] as const],
              ),
            )
          : placeAgents(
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
        ...(filling ? [{ key: "filling", filling: true as const }] : []),
        ...(olderFailed && !filling && transcript.older !== undefined
          ? [{ key: "older-failed", olderFailed: true as const }]
          : []),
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
        // A coordinator's sent ones show only over its own transcript; an
        // agent's chat also keeps what went to the coordinator instead
        ...(scope === undefined
          ? []
          : this.outbox.filter(
              (entry) =>
                typedIn(entry) === scope &&
                !ahead.has(entry.key) &&
                (agentChat || own !== undefined || entry.status !== "sent"),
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

    // What it says of a machine that's away changes with the time alone
    window.clearTimeout(this.lineTimer);
    this.lineTimer =
      this.view.status === "unreachable"
        ? window.setTimeout(() => this.requestUpdate(), lineEvery)
        : undefined;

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

    if (
      this.scrollStops === undefined &&
      this.renderRoot instanceof ShadowRoot
    ) {
      this.scrollStops = new ScrollStops(this.renderRoot);
      this.scrollStops.connect();
    }

    this.scrollStops?.watch();
    fillKept(this.renderRoot, {
      file: (id) => this.keptFiles.get(id),
      address: (file) => this.picture(file),
      player: { address: this.videoAddress, loaded: this.redraw },
    });

    const composer = this.composer.value;

    // The composer mounts once the coordinators have loaded, not on first render
    if (!this.focused && composer !== undefined) {
      this.focused = true;

      if (document.activeElement === document.body) composer.focus();
    }

    const scroller = this.scroller.value;

    if (scroller === undefined) return;

    if (scroller !== this.sized) {
      this.resizing.disconnect();
      this.resizing.observe(scroller);
      this.sized = scroller;
    }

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
      html: renderMarkdown(
        withLinks(saidText(message), [
          ...imagesOf(message),
          ...leftOutOf(message),
        ]),
        message.media,
      ),
      renders: (known?.renders ?? 0) + 1,
    };

    for (const { file } of message.media ?? [])
      if (file !== undefined) this.keptFiles.set(file.id, file);

    this.rendered.delete(message.id);
    this.rendered.set(message.id, next);

    for (const [old] of this.rendered) {
      if (this.rendered.size <= 600) break;

      this.rendered.delete(old);
    }

    return next;
  }

  /** A press on a picture or `[Image N]` link in a message's text opens it, and one on a GitHub link its page here. */
  private openLinked(event: Event, images: ReadonlyArray<ImagePart>) {
    const picture = pressedPicture(event);

    if (picture !== undefined) {
      this.showPictures(picture.pictures, picture.at);

      return;
    }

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

  private readonly showPictures = (
    pictures: ReadonlyArray<Shown>,
    at: number,
  ) => {
    this.viewer.value?.show(pictures, at);
  };

  private openImage(images: ReadonlyArray<ImagePart>, index: number) {
    if (images[index] === undefined) return;

    this.showPictures(
      images.map((image) => ({ src: sourceOf(image), name: image.name })),
      index,
    );
  }

  /** A listed picture's address, fetched the first time it's drawn. */
  private picture(file: Pick<FilePart, "id" | "mime">) {
    const server = serverOf(this.serverConsumer.value);

    return this.pictures.address(
      file.id,
      server && (() => stored(server, file)),
    );
  }

  private async download(file: Pick<FilePart, "id" | "name" | "mime">) {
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

  /** A file a message carried, as the strip draws it. */
  private sentFile(file: FilePart): StripFile {
    return {
      name: file.name,
      size: this.unfetched.has(file.id) ? "couldn't get it" : file.size,
      // One that can't be had is its name, to save
      picture: pictureTypes.has(file.mime) ? this.picture(file) : undefined,
      save: () => void this.download(file),
    };
  }

  private strip(
    files: ReadonlyArray<StripFile>,
    label: string,
    skills: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  ) {
    return fileStrip({
      files,
      label,
      openLabel: (name) => `Open ${name} full size`,
      saveLabel: (name) => `Save ${name}`,
      open: (_src, _name, pictures, at) => this.showPictures(pictures, at),
      redraw: () => this.requestUpdate(),
      chips: skills.map(
        (skill) =>
          html`<li data-skill=${skill.id}>
            <gw-chip icon=${phPuzzlePiece}>${skill.name} · skill</gw-chip>
          </li>`,
      ),
    });
  }

  /** What was said in one message: its Markdown, folded when it's long, and a link to Decisions when it asked him something. */
  private said(message: TranscriptMessage) {
    const { html: body, renders } = this.markup(message);
    const held = askedHeld(message.parts);
    const open = this.openConsumer.value;
    const long = isLong(saidText(message));
    const folded = long && !this.unfolded.has(message.id);

    // A held picture left out is read once its message is drawn
    const left = leftOutOf(message);

    const read =
      left.length === 0
        ? undefined
        : this.readWhole(
            message.id,
            `${message.id}#pictures`,
            JSON.stringify(left),
          );

    const whole = left.length === 0 ? message : read?.message;
    const images = whole === undefined ? [] : imagesOf(whole);

    const coming =
      whole === undefined
        ? left.map((image, index) => ({
            name: image.name,
            picture: "",
            image: index,
            ...(read?.failed !== undefined && { size: read.failed }),
          }))
        : [];

    const files = filesOf(message);
    const videos = files.filter((file) => videoTypes.has(file.mime));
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
                @toggle=${(event: Event) =>
                  foldToggled(event, message.id, (key, open, fallback) =>
                    this.remember(key, open, fallback),
                  )}
                @click=${(event: Event) => this.openLinked(event, images)}
              >
                ${messageHtml(body, message.id, this.agentsView.open)}
              </div>`
        }
        ${
          videos.length === 0
            ? nothing
            : videoList({
                videos,
                address: this.videoAddress,
                loaded: this.redraw,
              })
        }
        ${
          images.length === 0 &&
          coming.length === 0 &&
          files.length === videos.length &&
          skills.length === 0
            ? nothing
            : this.strip(
                [
                  ...coming,
                  ...images.map((image, index) => ({
                    name: image.name,
                    picture: sourceOf(image),
                    image: index,
                  })),
                  ...files
                    .filter((file) => !videoTypes.has(file.mime))
                    .map((file) => this.sentFile(file)),
                ],
                "Attached",
                skills,
              )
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
      </div>
      ${toldFold(message, this.agentsView)}`;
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
      data-row="mine"
    >
      ${messageHeader({
        author: "You",
        at: DateTime.formatIso(message.at),
        time: time.format(DateTime.toDateUtc(message.at)),
        copy: this.copies.button(message.id, textWithSkills(message)),
      })}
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
      openPicture: this.showPictures,
      whole: (tool) => this.wholeTool(tool),
    };
  }

  /** What has been read whole for `key`, from the message `message` that was cut. */
  private readWhole(message: string, key: string, sign: string) {
    const { remote, following: session } = this;

    return remote === undefined || session === undefined
      ? undefined
      : this.wholes.read({ remote, session, message, key, sign });
  }

  /** A cut call as it reads whole, read from the message that holds it. */
  private wholeTool(tool: Tool): Opened {
    const call = (message: TranscriptMessage | undefined) =>
      Array.isArray(message?.parts)
        ? message.parts.find(
            (part) => Predicate.isObject(part) && part["id"] === tool.key,
          )
        : undefined;

    const holder = this.view.transcript.messages.find(
      (message) => call(message) !== undefined,
    );

    if (holder === undefined) return { tool };

    const read = this.readWhole(
      holder.id,
      tool.key,
      JSON.stringify(call(holder)),
    );

    if (read?.failed !== undefined)
      return { failed: read.failed, retry: () => this.wholes.retry(tool.key) };

    const found = call(read?.message);

    return {
      tool:
        found === undefined ? undefined : Option.getOrUndefined(toolOf(found)),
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

  /** The cards of these agents, for where one of them started in the transcript and for the running line. */
  private cardsOf(ids: ReadonlyArray<SessionId>) {
    const { family, session } = this.view;
    const { repos } = this;

    const owner = session?.owner.coordinator;

    const coordinator =
      (owner === undefined ? undefined : this.coordinators.get(owner)) ??
      this.coordinator;

    if (family === undefined || coordinator === undefined) return [];

    const now = Date.now();
    const asking = this.asking(this.held);
    const parents = this.parents(family, this.adopter);

    return ids.flatMap((id) => {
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
              this.answererOf(id),
            ),
          ];
    });
  }

  /** The name of the coordinator answering a session's permission, when one is. */
  private answererOf(session: SessionId) {
    const id = this.answeringOf(this.held).get(session);

    return id === undefined
      ? undefined
      : (this.coordinators.get(id)?.name ?? id);
  }

  /** The agents the session started where one of them did: a card each, or a fold when there are many. */
  private agentRow(key: string, ids: ReadonlyArray<SessionId>) {
    if (this.view.family === undefined) return waitingCards(ids.length);

    const cards = this.cardsOf(ids);

    return cards.length === 0
      ? nothing
      : agentsRow(key, cards, this.agentsView);
  }

  /** The line of the agents the session started that are running; `within` are the sessions whose permissions show in this chat, or every one's. */
  private line(within: ReadonlySet<SessionId> | undefined) {
    const { family } = this.view;

    const running = this.started(
      this.following,
      this.parents(family, this.adopter),
      family,
    ).filter((each) => family?.get(each.id)?.state !== "ended");

    const at = new Map(running.map((each) => [each.id, each.at]));
    const asking = this.asking(this.held);

    return this.runningLine.view(
      this.cardsOf(running.map((each) => each.id)).map((card) => ({
        card,
        at: at.get(card.id) ?? 0,
      })),
      this.agentsView,
      [...asking.keys()].some((id) => within?.has(id) ?? true),
    );
  }

  /** One row of an assistant turn: what it said, with its work in rows between, under a header on the first. */
  private turn({ turn, reply }: TurnRow, live: boolean) {
    const view = this.workView(live);
    const text = spoken(reply);

    return html`<article
      class="message"
      data-id=${turn.key}
      data-role="assistant"
      data-row="reply"
      data-turn
    >
      ${
        // Notes alone, such as one that came in while idle, are just their row
        turn.key !== reply.key || onlyNotes(reply)
          ? nothing
          : messageHeader({
              author: "Assistant",
              at: DateTime.formatIso(reply.at),
              time: time.format(DateTime.toDateUtc(reply.at)),
              copy: this.copies.button(reply.key, text),
            })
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
    const agent =
      entry.agent?.session === entry.scope ? entry.agent : undefined;

    const coordinator = this.coordinators
      .values()
      .find((each) => each.id === entry.scope);

    return html`<article
      class="pending"
      data-id=${entry.key}
      data-status=${entry.status}
      data-row="mine"
      data-pending
    >
      ${pendingMessage({
        author:
          this.view.session?.id === (agent?.session ?? coordinator?.session)
            ? "You"
            : `You to ${agent?.name ?? coordinator?.name ?? "the coordinator"}`,
        status: entry.status,
        text: entry.text,
        files: [
          entry.files === undefined && entry.skills === undefined
            ? nothing
            : this.strip(
                (entry.files ?? []).map((file) => ({
                  name: file.name,
                  size: sizeLabel(file.bytes),
                  picture: file.preview,
                  waiting: file.name,
                })),
                "Attached",
                entry.skills ?? [],
              ),
          entry.command !== undefined &&
          (entry.status === "sending" || entry.status === "sent")
            ? sendingRow()
            : nothing,
        ],
        sent: this.uploading.get(entry.key),
        total: entry.files?.reduce((sum, file) => sum + file.bytes, 0) ?? 0,
        error: entry.error,
        retry: () => this.retry(entry.key),
        edit: () => this.edit(entry.key),
        cancel: () => this.cancel(entry.key),
      })}
    </article>`;
  }

  private row(item: Item) {
    if ("message" in item) return this.message(item.message);

    if ("turn" in item) return this.turn(item, this.live(item.reply.key));

    if ("pending" in item) return this.pendingBubble(item.pending);

    if ("filling" in item) return olderView();

    if ("olderFailed" in item)
      return olderFailedView(() => this.loadOlder(true));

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
          .own=${session}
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

    const move = this.latestMove(moving, id);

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
    const until = session.until ?? "Waiting for a machine with room";

    // A start that needs its machine is whole sentences, with when it starts
    return html`<gw-alert class="move" tone="info" data-banner="queued"
      >${
        until.endsWith(".")
          ? until
          : `${until}. It starts automatically once one is free.`
      }<gw-button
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

    // An agent's box follows it to the session it became. A retired
    // coordinator can't be written to, so what's half written to it goes along
    if (selected.session !== undefined && this.box()?.agent !== undefined)
      this.composer.value?.carry(session.id);
    else if (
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

    if (
      status === "ended" ||
      status === "missing" ||
      // One that ended while its computer is away reads as unreachable
      this.view.session?.state === "ended"
    )
      return html`<p class="banner" role="status" data-banner="ended">
        ${
          status === "missing"
            ? "This session isn't there any more."
            : endedLine(this.view.session, new Date())
        }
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

    // Once a move holds it, the move's banner says where it is
    if (status === "unreachable" && !this.inMove())
      return html`<p class="banner" role="status" data-banner="unreachable">
        ${this.unreachableLine()}
      </p>`;

    if (this.connection === "reconnecting")
      return html`<p class="banner" role="status" data-banner="reconnecting">
        Reconnecting to the server.
      </p>`;

    return nothing;
  }

  /** Whether the move banner is saying where an open move has the session followed. */
  private inMove() {
    const id = this.following;
    const moving = this.movingConsumer.value;

    if (id === undefined || moving === undefined) return false;

    const move = this.latestMove(moving, id);

    // The only ended one it gives is a failed one
    return move !== undefined && move.state !== "failed";
  }

  private latestMove(moving: Moving, id: SessionId) {
    return latest(
      moving.moves,
      id,
      Date.now(),
      moving.machines,
      this.view.status === "unreachable",
    );
  }

  private sessionMachine() {
    const { session } = this.view;
    const machines = this.movingConsumer.value?.machines ?? [];

    return {
      machine: machines.find((each) => each.id === session?.machine),
      names: namesOf(machines),
    };
  }

  private unreachableLine() {
    const { session } = this.view;
    const moving = this.movingConsumer.value;
    const { machine, names } = this.sessionMachine();

    return unreachableNote(
      machine,
      names,
      (at) => clock.format(at),
      Date.now(),
      session === undefined || session.queued === true
        ? undefined
        : {
            session,
            moves: moving?.moves ?? [],
            serverStarted:
              moving?.since === undefined
                ? undefined
                : DateTime.toEpochMillis(moving.since),
            minute: (at) => time.format(at),
          },
    );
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

    // An unreachable session that loaded nothing says so under whatever rows there are
    const empty =
      status === "unreachable"
        ? this.view.transcript.messages.length === 0
        : status !== "loading" && this.items.length === 0;

    const { machine, names } = this.sessionMachine();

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
        ${loadingFirst ? loadingView("Loading messages") : nothing}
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
        ${empty ? emptyView({ line: emptyNote(status, machine, names) }) : nothing}
      </div>
      ${
        this.away && this.items.length > 0
          ? jumpPill(() => this.jump())
          : nothing
      }
      ${this.view.catchingUp ? catchingView() : nothing} ${this.copies.status()}
    </div>`;
  }

  private form() {
    const box = this.box();

    if (box === undefined) return nothing;

    const { coordinator, agent } = box;
    const written = this.written(box);
    // An agent that can't be written to leaves the box writing to the coordinator
    const instead = agent !== undefined && written === undefined;
    const { session, status } = this.view;

    // Stop is for the session written to, not one shown beside it
    const own = !instead && session?.id === box.session && status === "live";

    const starts =
      written === undefined &&
      (coordinator.session === undefined ||
        (session?.id === coordinator.session && session?.state === "ended") ||
        (instead &&
          this.view.family?.get(coordinator.session)?.state === "ended"));

    // The card shows only Stop, so assistive technology is told the rest
    const answerer =
      session?.state === "waiting" ? this.answererOf(session.id) : undefined;

    const sessionState =
      own && session !== undefined
        ? answerer === undefined
          ? stateWords(session.state, session.until)
          : capitalised(waitingFor(answerer))
        : starts
          ? "Not running"
          : "";

    const model =
      instead || starts || box.session === undefined
        ? undefined
        : (this.view.family?.get(box.session) ??
          (session?.id === box.session ? session : undefined));

    const { machine, names } = this.sessionMachine();
    const catalog = this.catalogs.of(box.to);

    const blocked =
      written === undefined && coordinator.state === "retired"
        ? `${coordinator.name} has been retired, so it can't be written to.`
        : undefined;

    return html`<upkeep-composer
      .name=${box.name}
      .scope=${box.scope}
      ?starts=${starts}
      .blocked=${blocked}
      .note=${
        blocked === undefined && agent?.noWay !== undefined
          ? insteadNote(
              agent.noWay,
              coordinator.name,
              machine === undefined
                ? "Its computer"
                : machineLabel(names, machine.id),
            )
          : undefined
      }
      .sessionState=${sessionState}
      .working=${own && session?.state === "running"}
      .stopping=${this.stopping !== undefined && this.stopping === box.session}
      .queued=${
        pendingOf(this.outbox, box.to).filter(
          (each) => each.status === "queued",
        ).length
      }
      .announce=${this.announce}
      .catalog=${instead ? noCatalog : catalog?.catalog}
      .catalogFailure=${instead ? undefined : catalog?.failure}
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

    const within = this.chain(
      this.parents(this.view.family, this.adopter),
      this.following,
    );

    return html`${this.subtitle(coordinator)} ${this.banner(coordinator)}
      ${this.list()}
      <upkeep-permissions
        foot
        ?pinned=${away}
        ?everywhere=${away}
        .names=${this.names(this.coordinators)}
        .within=${within}
      ></upkeep-permissions>
      ${this.line(away ? undefined : within)} ${this.form()}
      ${this.confirmView()}
      <upkeep-rename-dialog ${ref(this.renamer)}></upkeep-rename-dialog>
      <upkeep-session-model menu ${ref(this.switcher)}></upkeep-session-model>
      <upkeep-move-dialog ${ref(this.mover)}></upkeep-move-dialog>
      <upkeep-focus-dialog ${ref(this.focuser)}></upkeep-focus-dialog>
      ${pictureViewer(this.viewer)}
      <upkeep-share-dialog ${ref(this.shareDialog)}></upkeep-share-dialog>`;
  }
}

customElements.define("upkeep-chat", Chat);
