/**
 * What the chat's and the column's browser suites share, on top of the
 * dashboard harness: the same built page, token and server, with actions that
 * select a coordinator or a worker, type, send and scroll in the page, and a
 * snapshot of what the chat and the left column drew. The harness's own page
 * can only resize and open sheets and reads nothing of an area, so this takes
 * its options (`page.platform().options`), keeps its `act` and `observe` for
 * what they know, and adds these on top. It declares the test as `dashboardTest`
 * does, with `checkEverywhere` first at every step.
 *
 * Counting changes to the DOM: an observer on each element's shadow root adds
 * one to `data-tear-edits` on the message or the column row whose content
 * changed, once per batch of changes, so a suite can show that a streamed
 * chunk or a live change touched one row only. Selecting goes through
 * `click()` on the element rather than a pointer press, which the harness
 * counts as an input after which streams stop reaching the page.
 */
import { test, type Choice, type World } from "@anomaly/tear/mbt";
import { browser, type Page } from "@anomaly/tear-browser";
import {
  links as systemLinks,
  serverHost,
  services,
  type ServerOptions,
} from "@upkeep/system-test/harness";
import { Schema } from "effect";
import {
  type Action,
  checkEverywhere,
  chooseInRowMenu,
  decodeSnap,
  openRowMenu,
  page as base,
  type PageAction,
  type Snap,
} from "../system-harness.ts";

export type ChatAction =
  | { kind: "coordinator"; id: string }
  | { kind: "worker"; id: string }
  | { kind: "type"; text: string }
  | { kind: "newline" }
  | { kind: "escape" }
  | { kind: "clear" }
  | { kind: "send" }
  | { kind: "say"; text: string; to: string | null }
  | { kind: "scroll"; to: "top" | "middle" | "bottom" }
  | { kind: "held-link" }
  | { kind: "github-link" }
  | { kind: "link-trip" }
  | { kind: "divider" }
  | { kind: "successor" }
  | { kind: "agent"; id: string }
  | {
      kind: "agent-menu";
      id: string;
      via: "right" | "key" | "hold";
      open: boolean;
      /** The card in the running line, opened first, rather than the transcript's. */
      line?: true;
    }
  | { kind: "trip"; id: string }
  | { kind: "fold" }
  /**
   * The running line: pressed open or shut, driven by the keys, or opened and
   * then shut by a press outside or by Escape from the box. Each holds the
   * transcript's place and says so by throwing. `full` fills the box with
   * words and files at a phone's size, to see it stays whole.
   */
  | { kind: "line"; how: "press" | "keyboard" | "outside" | "escape" | "full" }
  | { kind: "foot-answer"; held: string; answer: string }
  | { kind: "attach"; name: string; content: string; image: boolean }
  | { kind: "paste"; name: string }
  | { kind: "stop"; via: "button" | "escape" }
  | { kind: "model"; pick: "starred" | "plain" }
  | { kind: "steer"; via: "right-click" | "hold" }
  | { kind: "header-button"; which: "start-fresh" | "compact" }
  | { kind: "stream"; on: boolean }
  | { kind: "skew" }
  | { kind: "row-menu"; id: string; via: "context" | "key" | "more" }
  | { kind: "row-stop"; id: string }
  | { kind: "row-archive"; id: string }
  | { kind: "fold-key"; id: string }
  | { kind: "sheet-pick"; id: string }
  | { kind: "more-press" }
  /** Adds a coordinator from the column's ⋮, pressing Add twice. */
  | { kind: "add-coordinator"; name: string; repo: string }
  | {
      kind: "share";
      to: string;
      link: string;
      byShortcut: boolean;
      /** Two shares with a file each, close together. */
      file?: boolean;
    }
  | { kind: "bulk-archive"; ids: ReadonlyArray<string> }
  /** Selects a message's first paragraph, to be looked at again as it updates. */
  | { kind: "select-words"; message: string }
  /** Presses one of a message's attached pictures and reads what the viewer can step through. */
  | { kind: "open-picture"; at: number };

const MessageRow = Schema.Struct({
  id: Schema.String,
  role: Schema.String,
  text: Schema.String,
  /** How many times this message's content changed in place since the page was watched. */
  edits: Schema.Number,
});

/** An agent's card in the transcript: its state word is its chip's first word, as the left column's row has it. */
const AgentCard = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** Where the card's link points: the agent's own chat, so a new tab or a copied link opens it. */
  href: Schema.String,
  state: Schema.String,
  chip: Schema.String,
  /** The chip saying an agent under it waits on a permission, empty when none does. */
  below: Schema.String,
  doing: Schema.String,
});

/** The agents started in one place: folded into one row with a count, or each as a card. */
const AgentsRow = Schema.Struct({
  folded: Schema.NullOr(Schema.Number),
  /** What a fold says beside its count: how many run, wait on a permission or have ended. */
  summary: Schema.String,
  open: Schema.Boolean,
  /** The key of the row drawn just above it: the message that started its agents when one says so. */
  after: Schema.String,
  cards: Schema.Array(AgentCard),
});

/** The permissions at the foot of the transcript, with what each offers. */
const FootPermission = Schema.Struct({
  id: Schema.String,
  answers: Schema.Array(Schema.String),
  text: Schema.String,
});

const SessionRow = Schema.Struct({
  id: Schema.String,
  /** The state the row's chip names, its first word: `permission` while it waits on one. */
  state: Schema.String,
  /** The whole chip, with the tool it names while it runs one, and the context used at the end of the row. */
  chip: Schema.String,
  count: Schema.String,
  /** The session whose row this one is drawn inside. */
  nestedUnder: Schema.NullOr(Schema.String),
  /** What the row says: its repository's name when it has a badge, then its topic. */
  label: Schema.String,
  unowned: Schema.Boolean,
  mark: Schema.Boolean,
});

const Section = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  unread: Schema.Number,
  /** The row's whole count: unread, the coordinator session's context use, or both as "3 · 53%". */
  count: Schema.String,
  /** The state chip its own session gives it. */
  chip: Schema.String,
  current: Schema.Boolean,
  sessions: Schema.Array(SessionRow),
});

const Shown = Schema.Struct({
  sheet: Schema.NullOr(Schema.String),
  chat: Schema.String,
  length: Schema.Number,
});

const ChatView = Schema.Struct({
  session: Schema.String,
  /** The coordinator whose chat is selected, and the worker picked under it, if one is. */
  coordinator: Schema.String,
  worker: Schema.String,
  status: Schema.String,
  view: Schema.String,
  title: Schema.String,
  workerOf: Schema.String,
  work: Schema.String,
  banner: Schema.NullOr(Schema.String),
  /** What the banner of a session that ended or isn't there says. */
  ending: Schema.String,
  successor: Schema.NullOr(Schema.String),
  /** How many buttons take him back to the coordinator: the worker header's chevron, and nothing else. */
  backs: Schema.Number,
  /** Whether the worker header's back chevron (`[data-back]`) is the one at the start of its title row. */
  backFirst: Schema.Boolean,
  divider: Schema.NullOr(Schema.String),
  noSession: Schema.Boolean,
  /** The words the list says where messages would be, when it has any. */
  emptyNote: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  /** The pending bubbles' statuses, oldest first: queued, sending, sent or failed. */
  pending: Schema.Array(Schema.String),
  draft: Schema.NullOr(Schema.String),
  /** What the last `type` put in the selected coordinator's composer, or null when it was never typed or has been sent since. */
  typed: Schema.NullOr(Schema.String),
  /** What the composer's Clear button reads, Clear or Undo, or null when it shows neither. */
  clear: Schema.NullOr(Schema.String),
  /** Whether a message was sent to the selected coordinator from this page, as far as the suite saw. */
  sent: Schema.Boolean,
  /** The composer says it writes to the coordinator, not the agent on show. */
  instead: Schema.Boolean,
  /** What Send is called, which names who it writes to. */
  sendsTo: Schema.String,
  /** Whether the composer has the page's focus. */
  focused: Schema.Boolean,
  /** The composer card: the box's height and line height, its hint and whether it has a toolbar and Send. */
  card: Schema.Struct({
    box: Schema.Number,
    line: Schema.Number,
    toolbar: Schema.Boolean,
    hint: Schema.String,
    send: Schema.Boolean,
    /** Whether Send can be pressed. */
    sendable: Schema.Boolean,
    /** What the composer tells assistive technology of the session. */
    state: Schema.String,
    /** Whether it has a way to voice, which only the app's can. */
    voice: Schema.Boolean,
  }),
  /** The files held for the next message, by name, and what the composer last said of one it refused. */
  files: Schema.Array(Schema.String),
  problem: Schema.NullOr(Schema.String),
  /** Stop and the Send menu's chevron, which a session at work has. */
  stop: Schema.Boolean,
  /** The composer's model button: whether it's there, and what it says. */
  model: Schema.Struct({ shown: Schema.Boolean, label: Schema.String }),
  /** The coordinator header's Start fresh and Compact buttons, and the heading of the confirmation the last press opened (null before one). */
  header: Schema.Struct({
    startFresh: Schema.Boolean,
    compact: Schema.Boolean,
    /** Whether everything in the header sits on one line, at the page's width. */
    oneRow: Schema.Boolean,
    asked: Schema.NullOr(Schema.String),
    /** Whether the window is too narrow for the header's buttons, and where Expand all is: its button in the header, or its item in the ⋮ menu. */
    narrow: Schema.Boolean,
    foldButton: Schema.Boolean,
    foldItem: Schema.Boolean,
  }),
  /** Whether the page's setting for streaming replies is on. */
  streaming: Schema.Boolean,
  menu: Schema.Boolean,
  /** The names of the files on the last message sent from this page, while it was being sent; null when none was sent. */
  sentFiles: Schema.NullOr(Schema.Array(Schema.String)),
  /** The names on the pending bubbles' files, oldest first. */
  bubbleFiles: Schema.Array(Schema.String),
  /** The kind of the last action the page was given. */
  last: Schema.String,
  /** Whether anything has been typed since the page loaded. */
  typedAny: Schema.Boolean,
  scrollTop: Schema.Number,
  scrollHeight: Schema.Number,
  clientHeight: Schema.Number,
  messages: Schema.Array(MessageRow),
  heldLinks: Schema.Array(Schema.String),
  githubLinks: Schema.Number,
  /** The pictures a person's messages carry: for each message that has any, how many thumbnails it draws and the labels of the `[Image N]` links in its text. */
  pictures: Schema.Array(
    Schema.Struct({
      message: Schema.String,
      thumbs: Schema.Number,
      links: Schema.Array(Schema.String),
    }),
  ),
  /** The agent cards drawn, one entry per place they were started. */
  agents: Schema.Array(AgentsRow),
  /** The running line above the message box, null while there's none. */
  line: Schema.NullOr(
    Schema.Struct({
      open: Schema.Boolean,
      /** Open with the pointer or focus in it, while its rows hold their places. */
      used: Schema.Boolean,
      /** The count and the first agent's name; empty when the line is one agent's card. */
      heading: Schema.String,
      permission: Schema.String,
      cards: Schema.Array(AgentCard),
    }),
  ),
  /** Where the transcript is read: whether it's away from the end and how far, its first row in view and where, and whether the line covers any of it. */
  place: Schema.Struct({
    away: Schema.Boolean,
    gap: Schema.Number,
    first: Schema.String,
    covered: Schema.Boolean,
  }),
  /** What `select-words` selected and what's selected now; null after any other page action. */
  kept: Schema.NullOr(
    Schema.Struct({
      message: Schema.String,
      words: Schema.String,
      selected: Schema.String,
    }),
  ),
  /** What the last `open-picture` found: the message's picture names and the one pressed, and the viewer's; null after any other page action. */
  opened: Schema.NullOr(
    Schema.Struct({
      thumbs: Schema.Array(Schema.String),
      pressed: Schema.Number,
      names: Schema.Array(Schema.String),
      at: Schema.Number,
    }),
  ),
  /** The permission band at the foot: whether it shows every prompt (`pinned`) rather than this chat's, and the prompts in it. */
  foot: Schema.Struct({
    pinned: Schema.Boolean,
    items: Schema.Array(FootPermission),
  }),
  /** The tool rows drawn, the work groups they sit in, and the bare `<details>` left in the transcript (there should be none). */
  tools: Schema.Number,
  groups: Schema.Array(Schema.String),
  details: Schema.Number,
  /**
   * Where he had scrolled to in this session when he last left it, if the last action came back to it, and the row he was reading
   * with how far below the top of the list it sat then (`was`) and now (`now`, null while it isn't drawn).
   */
  returned: Schema.NullOr(
    Schema.Struct({
      top: Schema.Number,
      pinned: Schema.Boolean,
      row: Schema.NullOr(
        Schema.Struct({
          key: Schema.String,
          was: Schema.Number,
          now: Schema.NullOr(Schema.Number),
        }),
      ),
    }),
  ),
  /** What the last `share` sent, and the row the picker started on when it asked (null for a sharing shortcut); null before one. */
  share: Schema.NullOr(
    Schema.Struct({
      to: Schema.String,
      link: Schema.String,
      preselected: Schema.NullOr(Schema.String),
    }),
  ),
  /** What the last `trip` found: the chat shown before an agent's card was pressed, after it, after Back and after Forward; null before one. */
  trip: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      before: Schema.String,
      opened: Schema.String,
      back: Schema.String,
      forward: Schema.String,
    }),
  ),
  /** What the last `link-trip` found: the sheet, chat and history's length before a chat link was pressed, after it, after Back, and after three more presses each closed with Escape. */
  linkTrip: Schema.NullOr(
    Schema.Struct({
      before: Shown,
      opened: Shown,
      back: Shown,
      after: Shown,
    }),
  ),
});

const Extra = Schema.Struct({
  chat: ChatView,
  column: Schema.Struct({
    connection: Schema.String,
    /** Whether the column is one Groundwork nav list. */
    navList: Schema.Boolean,
    /** Whether that list draws Groundwork's tree lines, and how many of its rows have them. */
    tree: Schema.Boolean,
    treeLines: Schema.Number,
    coordinators: Schema.Array(Section),
    /** The last row menu a probe opened: how, for which session in what state, its items, and whether it opened. */
    menu: Schema.NullOr(
      Schema.Struct({
        via: Schema.String,
        id: Schema.String,
        state: Schema.String,
        items: Schema.Array(Schema.String),
        open: Schema.Boolean,
      }),
    ),
    /** Whether the page's clock was moved on seven hours, so idle agents are old enough to fold. */
    skewed: Schema.Boolean,
    /** The Idle rows drawn, by the coordinator they sit under, with the count they say. */
    folds: Schema.Array(
      Schema.Struct({ id: Schema.String, count: Schema.Number }),
    ),
    /** How many times Stop was pressed in a row menu. */
    stops: Schema.Number,
    /** The last Enter or Space on an Idle row's label: the coordinator it sat under, and whether the row was open before and after. */
    foldKey: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        before: Schema.Boolean,
        after: Schema.Boolean,
      }),
    ),
    /** The last bulk archive's dialog: its heading and the titles it listed, and how many rows were ticked when Archive was pressed. */
    bulk: Schema.NullOr(
      Schema.Struct({
        heading: Schema.String,
        titles: Schema.Array(Schema.String),
        ticked: Schema.Number,
      }),
    ),
    /** The last coordinator added from the column: what was typed, then what the dialog says and keeps, and the coordinator the page has open. */
    adding: Schema.NullOr(
      Schema.Struct({
        name: Schema.String,
        repo: Schema.String,
        open: Schema.Boolean,
        busy: Schema.Boolean,
        errors: Schema.Array(Schema.String),
        values: Schema.Array(Schema.String),
        selected: Schema.NullOr(Schema.String),
      }),
    ),
    /** The sheets pinned at the column's foot: the keys of the rows always shown and of those under Show more, Decisions' chip, the one each list marks current, whether Show more is open and whether the last press on it left it so, and the foot's edges while it is drawn (null when the column is shut), with the last press on a row and the sheet open straight after it. */
    sheets: Schema.Struct({
      keys: Schema.Array(Schema.String),
      chip: Schema.String,
      current: Schema.String,
      more: Schema.Struct({
        keys: Schema.Array(Schema.String),
        current: Schema.String,
        open: Schema.Boolean,
        pressed: Schema.Boolean,
      }),
      foot: Schema.NullOr(
        Schema.Struct({ top: Schema.Number, bottom: Schema.Number }),
      ),
      picked: Schema.NullOr(
        Schema.Struct({
          id: Schema.String,
          sheet: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  }),
});

const decodeExtra = Schema.decodeUnknownSync(Extra);

export type Full = Snap & typeof Extra.Type;

const extraKinds: ReadonlyArray<string> = [
  "coordinator",
  "worker",
  "type",
  "newline",
  "escape",
  "clear",
  "send",
  "say",
  "scroll",
  "held-link",
  "github-link",
  "link-trip",
  "divider",
  "successor",
  "agent",
  "agent-menu",
  "trip",
  "fold",
  "line",
  "foot-answer",
  "attach",
  "paste",
  "stop",
  "model",
  "steer",
  "header-button",
  "stream",
  "skew",
  "row-menu",
  "row-stop",
  "row-archive",
  "fold-key",
  "sheet-pick",
  "more-press",
  "add-coordinator",
  "bulk-archive",
  "share",
  "select-words",
  "open-picture",
];

const isChatAction = (action: PageAction | ChatAction): action is ChatAction =>
  extraKinds.includes(action.kind);

/** Notes the action about to be taken, and that it isn't a selection (which sets `tearSelected` itself). */
const noting = (page: Page, kind: string) =>
  page.evaluate((last) => {
    document.documentElement.dataset["tearSelected"] = "0";
    document.documentElement.dataset["tearLast"] = last;
    delete document.documentElement.dataset["tearTrip"];
    delete document.documentElement.dataset["tearLinkTrip"];
    delete document.documentElement.dataset["tearKept"];
    delete document.documentElement.dataset["tearOpened"];

    // Typing stops the page's streams, so what a chat's opening reads may never show after it
    if (last === "say" || last === "type")
      document.documentElement.dataset["tearTyped"] = "1";
  }, kind);

/** Clicks the nav-list row for a key, after noting where the chat is scrolled to in the session it leaves. */
const select = async (page: Page, key: string) => {
  await page.evaluate((target) => {
    const app = document.querySelector("upkeep-app")?.shadowRoot;
    const chat = app?.querySelector("upkeep-chat");
    const scroller = chat?.shadowRoot?.querySelector("[data-scroller]");
    const session = chat?.getAttribute("data-session");

    if (
      chat != null &&
      scroller instanceof HTMLElement &&
      session != null &&
      session !== ""
    ) {
      const pinned =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;

      chat.setAttribute(
        `data-tear-left-${session}`,
        `${scroller.scrollTop},${pinned}`,
      );

      const edge = scroller.getBoundingClientRect().top;

      const first = [...scroller.querySelectorAll(".row")]
        .filter((each) => each instanceof HTMLElement)
        .find((row) => row.getBoundingClientRect().bottom > edge + 1);

      if (first?.dataset["key"] !== undefined)
        chat.setAttribute(
          `data-tear-row-${session}`,
          JSON.stringify({
            key: first.dataset["key"],
            top: first.getBoundingClientRect().top - edge,
          }),
        );
    }

    document.documentElement.dataset["tearSelected"] = "1";

    const column = app?.querySelector("upkeep-sessions")?.shadowRoot;

    const element = [...(column?.querySelectorAll("gw-nav-list.agents") ?? [])]
      .map((list) =>
        list.shadowRoot?.querySelector(`button.link[data-key="${target}"]`),
      )
      .find((found) => found != null);

    if (element instanceof HTMLElement) element.click();

    // An agent opens a popover first; its Open transcript selects it
    if (target.startsWith("session:") && element instanceof HTMLElement) {
      const open = column?.querySelector("[data-open-transcript]");

      if (open instanceof HTMLElement) open.click();
    }
  }, key);
};

/** The line's state and the transcript's place under it. */
const lineNow = async (page: Page) => {
  // Its motion, waited for outside the page, whose timers Tear holds meanwhile
  await page.waitForTimeout(500);

  return page.evaluate(() => {
    const root = document
      .querySelector("upkeep-app")
      ?.shadowRoot?.querySelector("upkeep-chat")?.shadowRoot;

    const scroller = root?.querySelector("[data-scroller]");
    const line = root?.querySelector(".running");
    const expansion = line?.querySelector("gw-expansion");
    let focused = document.activeElement;

    while (focused?.shadowRoot?.activeElement != null)
      focused = focused.shadowRoot.activeElement;

    if (scroller == null) return undefined;

    const edge = scroller.getBoundingClientRect().top;

    const first = [...scroller.querySelectorAll(".row")].find(
      (row) => row.getBoundingClientRect().bottom > edge + 1,
    );

    const box = root
      ?.querySelector("upkeep-composer")
      ?.shadowRoot?.querySelector("textarea[data-composer]");

    const composer = root?.querySelector("upkeep-composer");
    const stack = line?.querySelector(".stack")?.getBoundingClientRect();

    /** The line's cards whole inside it, with nothing drawn over them. */
    const seen = [...(line?.querySelectorAll(".agent") ?? [])].filter(
      (card) => {
        const rect = card.getBoundingClientRect();

        const hit = root?.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );

        return (
          stack !== undefined &&
          rect.top >= stack.top - 1 &&
          rect.bottom <= stack.bottom + 1 &&
          hit != null &&
          card.contains(hit)
        );
      },
    ).length;

    return {
      open: expansion?.hasAttribute("open") === true,
      cards: line?.querySelectorAll(".agent").length ?? 0,
      seen,
      /** The permission cards at the chat's foot. */
      asked:
        root
          ?.querySelector("upkeep-permissions")
          ?.shadowRoot?.querySelectorAll("li").length ?? 0,
      /** Where everything round the line is, to hold still as it opens. */
      above: [
        scroller,
        root?.querySelector("upkeep-permissions"),
        line,
        composer,
      ]
        .map((each) => {
          const rect = each?.getBoundingClientRect();

          return `${Math.round(rect?.top ?? 0)}+${Math.round(rect?.height ?? 0)}`;
        })
        .join(" "),
      away: root?.querySelector("[data-jump]") != null,
      gap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      first: `${first?.getAttribute("data-key")}@${Math.round((first?.getBoundingClientRect().top ?? 0) - edge)}`,
      onSummary: focused?.tagName === "SUMMARY",
      onCard: focused?.closest(".running .agent") != null,
      /** How far the message box reaches past the bottom of the window. */
      under:
        (composer?.getBoundingClientRect().bottom ?? 0) - window.innerHeight,
      draft: box instanceof HTMLTextAreaElement ? box.value : "",
    };
  });
};

/**
 * Six lines and four files in the box at a phone's size, with the permission
 * cards under the chat: the box stays whole. Put back as it was after.
 */
const fillBox = async (page: Page) => {
  const box = page.locator("upkeep-chat textarea[data-composer]");
  const viewport = page.viewportSize();

  if (viewport === null || (await box.count()) === 0) return;

  if (!(await box.isEnabled())) return;

  const draft = await box.inputValue();
  const names = ["full-1.txt", "full-2.txt", "full-3.txt", "full-4.txt"];
  const cdp = await page.context().newCDPSession(page);

  // The browser's own size override: Playwright's waits on a frame Tear holds
  // when it replays a failure
  const size = (width: number, height: number) =>
    cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });

  await size(390, 844);
  await box.fill("one\ntwo\nthree\nfour\nfive\nsix");

  for (const name of names)
    await page
      .locator("upkeep-chat input[type=file]")
      .first()
      .setInputFiles({
        name,
        mimeType: "text/plain",
        buffer: Buffer.from("a"),
      });

  const now = await lineNow(page);

  for (const name of names) {
    const remove = page.locator(
      `upkeep-chat gw-button[data-remove][label="Remove ${name}"]`,
    );

    if ((await remove.count()) > 0)
      await remove.first().evaluate((element) => {
        if (element instanceof HTMLElement) element.click();
      });
  }

  await box.fill(draft);
  await size(viewport.width, viewport.height);
  await cdp.detach();

  if (now !== undefined && now.under > 1)
    throw new Error("the-message-box-is-whole-on-a-phone");
};

/** Opens or shuts the running line, and holds that the transcript keeps its place. */
const doLine = async (
  page: Page,
  how: Extract<ChatAction, { kind: "line" }>["how"],
) => {
  if (how === "full") return fillBox(page);

  const summary = page.locator("upkeep-chat .running summary");

  if ((await summary.count()) === 0 || !(await summary.isVisible())) return;

  // Pressed from inside the page: Tear holds its frames, which a pointer's press waits on
  const press = () =>
    summary.evaluate((element) => {
      if (element instanceof HTMLElement) element.click();
    });

  const settled = async (open: boolean, name: string) => {
    const now = await lineNow(page);

    if (now === undefined) return undefined;

    if (now.open !== open) throw new Error(name);

    if (open && before?.open === false && now.above !== before.above)
      throw new Error("opening-the-line-moves-nothing-round-it");

    if (open && now.seen < Math.min(3, now.cards))
      throw new Error("the-open-line-shows-its-cards-over-the-chat");

    if (before !== undefined && before.away && now.first !== before.first)
      throw new Error("the-line-keeps-the-place-being-read");

    if (before !== undefined && before.under <= 1 && now.under > 1)
      throw new Error("the-open-line-leaves-the-message-box-on-screen");

    // Only from the very end: short of it, the chat may not have moved there yet
    if (before !== undefined && before.gap <= 1 && now.gap > 1)
      throw new Error("the-line-never-hides-the-newest-message");

    return now;
  };

  const before = await lineNow(page);

  if (before === undefined) return;

  if (how === "press") {
    await press();
    await settled(
      !before.open,
      "pressing-the-line-opens-it-and-again-closes-it",
    );

    return;
  }

  if (how === "keyboard") {
    await summary.focus();

    if (before.open) {
      await summary.press("Enter");
      await settled(false, "enter-closes-the-line");
    }

    await summary.press("Enter");
    await settled(true, "enter-opens-the-line");
    await page.keyboard.press("Tab");

    if ((await lineNow(page))?.onCard !== true)
      throw new Error("tab-goes-from-the-line-to-its-first-card");

    await page.keyboard.press("Escape");

    if ((await settled(false, "escape-closes-the-line"))?.onSummary !== true)
      throw new Error("escape-gives-focus-back-to-the-line");

    return;
  }

  if (!before.open) await press();

  await settled(true, "pressing-the-line-opens-it");

  if (how === "outside") {
    // The thread's own corner, where there's no message to press
    const corner = await page
      .locator("upkeep-chat [data-scroller]")
      .boundingBox();

    if (corner === null) return;

    await summary.focus();
    await page.keyboard.press("Tab");
    await page.mouse.click(corner.x + 2, corner.y + 2);

    if (
      (await settled(false, "a-press-outside-closes-the-line"))?.onSummary !==
      true
    )
      throw new Error("a-press-outside-gives-focus-back-to-the-line");

    return;
  }

  const box = page.locator("upkeep-chat textarea[data-composer]");

  if ((await box.count()) === 0 || !(await box.isEnabled())) return;

  await box.focus();
  await box.press("Escape");

  const after = await settled(false, "escape-in-the-box-closes-the-line");

  if (after !== undefined && after.draft !== before.draft)
    throw new Error("escape-that-closes-the-line-leaves-the-draft");
};

const doChat = async (page: Page, action: ChatAction) => {
  if (action.kind === "coordinator" || action.kind === "worker") {
    await noting(page, action.kind);

    return select(
      page,
      action.kind === "coordinator"
        ? `coordinator:${action.id}`
        : `session:${action.id}`,
    );
  }

  if (action.kind === "share") {
    // With nothing to click, this only notes where the chat was scrolled, as leaving it by the column does
    await select(page, "");
    await noting(page, action.kind);

    // Dispatched as the shell does it, to a coordinator's sharing shortcut or with none, which asks
    return page.evaluate(
      async ({ to, link, byShortcut, file }) => {
        const chat = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-chat");

        const dialog = () =>
          chat?.shadowRoot
            ?.querySelector("upkeep-share-dialog")
            ?.shadowRoot?.querySelector("gw-dialog");

        const row = (selector: string) =>
          chat?.shadowRoot
            ?.querySelector("upkeep-share-dialog")
            ?.shadowRoot?.querySelector("gw-option-list")
            ?.shadowRoot?.querySelector(selector);

        const box = () =>
          chat?.shadowRoot?.querySelector("upkeep-composer")?.shadowRoot;

        const chips = (name: string) => [
          ...(box()?.querySelectorAll(`li[data-file="${name}"]`) ?? []),
        ];

        // Tear holds timers while this runs, so give the page turns of the event loop instead
        const until = async (done: () => boolean, turns = 50) => {
          for (let turn = 0; turn < turns && !done(); turn++)
            await new Promise<void>((resolve) => {
              const channel = new MessageChannel();

              channel.port1.onmessage = () => resolve();
              channel.port2.postMessage(null);
            });
        };

        const offer = (url: string, name: string | undefined) =>
          window.dispatchEvent(
            new CustomEvent("gw-share", {
              detail: {
                url,
                ...(byShortcut && { shortcutId: `share:${to}` }),
                ...(name !== undefined && {
                  files: [
                    {
                      id: name,
                      name,
                      type: "text/plain",
                      size: 5,
                      url: "data:text/plain,hello",
                    },
                  ],
                }),
              },
            }),
          );

        // With a file, two close together: the second waits for the first, then joins it
        const shares = file
          ? [
              // Another link altogether, so neither is found within the other
              { url: link.replace("//", "//first."), name: "first.txt" },
              { url: link, name: "second.txt" },
            ]
          : [{ url: link, name: undefined }];

        for (const share of shares) offer(share.url, share.name);

        let preselected: string | null = null;

        for (const share of shares) {
          if (!byShortcut) {
            await until(
              () =>
                dialog()?.hasAttribute("open") === true &&
                row('[aria-selected="true"]') != null,
            );

            preselected =
              row('[aria-selected="true"]')?.getAttribute("data-key") ?? "";

            const pick = row(`[data-key="option:${to}"]`);

            if (pick instanceof HTMLElement) pick.click();
          }

          if (share.name !== undefined)
            await until(() => chips(share.name).length > 0, 10_000);
        }

        if (file) {
          const lines = (box()?.querySelector("textarea")?.value ?? "").split(
            "\n",
          );

          const landed = shares.map((share) => ({
            text: lines.filter((line) => line === share.url).length,
            files: chips(share.name ?? "").length,
          }));

          // Taken back out, so the rest of the run finds the box as it expects
          for (const share of shares)
            for (const chip of chips(share.name ?? "")) {
              const remove = chip.querySelector("[data-remove]");

              if (remove instanceof HTMLElement) remove.click();
            }

          if (landed.some((each) => each.text !== 1 || each.files !== 1))
            throw new Error(
              `two shares close together didn't both land: ${JSON.stringify(landed)}`,
            );
        }

        // What the box then holds is its draft and the link, which the check looks for
        chat?.setAttribute(`data-tear-typed-${to}`, "?");
        document.documentElement.dataset["tearShare"] = JSON.stringify({
          to,
          link,
          preselected,
        });
      },
      {
        to: action.to,
        link: action.link,
        byShortcut: action.byShortcut,
        file: action.file === true,
      },
    );
  }

  await noting(page, action.kind);

  if (action.kind === "select-words")
    return page.evaluate((message) => {
      const first = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat")
        ?.shadowRoot?.querySelector(`.body[data-message="${message}"] > p`);

      const selection = getSelection();

      if (first == null || selection === null) return;

      selection.selectAllChildren(first);
      document.documentElement.dataset["tearKept"] = JSON.stringify({
        message,
        words: selection.toString(),
      });
    }, action.message);

  if (action.kind === "open-picture")
    return page.evaluate((pressed) => {
      const chat = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat")?.shadowRoot;

      const thumbs = [...(chat?.querySelectorAll(".said") ?? [])]
        .map((said) =>
          [...said.querySelectorAll(".files [data-picture]")].filter(
            (thumb) => thumb instanceof HTMLElement,
          ),
        )
        .find((each) => each.length > 1);

      const viewer = chat?.querySelector("gw-image-viewer");

      if (thumbs === undefined || viewer == null) return;

      thumbs[pressed]?.click();
      document.documentElement.dataset["tearOpened"] = JSON.stringify({
        thumbs: thumbs.map(
          (thumb) => thumb.querySelector("img")?.getAttribute("alt") ?? "",
        ),
        pressed,
        names: viewer.images.map((image) =>
          image instanceof Object ? (image.name ?? "") : image,
        ),
        at: viewer.index,
      });
      viewer.close();
    }, action.at);

  if (action.kind === "say" && action.to !== null) {
    await select(page, `coordinator:${action.to}`);

    await noting(page, action.kind);
    await page
      .locator(
        `upkeep-chat[data-coordinator="${action.to}"] textarea[data-composer]`,
      )
      .fill(action.text);
  }

  if (action.kind === "type") {
    await page.locator("upkeep-chat textarea[data-composer]").fill(action.text);

    return page.evaluate((text) => {
      const chat = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat");

      const chatKey =
        chat?.getAttribute("data-worker") ||
        chat?.getAttribute("data-coordinator");

      if (chat != null && chatKey != null)
        chat.setAttribute(`data-tear-typed-${chatKey}`, text);
    }, action.text);
  }

  if (action.kind === "newline" || action.kind === "escape") {
    const box = page.locator("upkeep-chat textarea[data-composer]");
    const before = await box.inputValue();

    await box.press(action.kind === "newline" ? "Shift+Enter" : "Escape");

    // Shift+Enter adds a line and sends nothing; Escape clears what's written
    return page.evaluate(
      ([expected]) => {
        const chat = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-chat");

        const chatKey =
          chat?.getAttribute("data-worker") ||
          chat?.getAttribute("data-coordinator");

        if (chat != null && chatKey != null)
          chat.setAttribute(`data-tear-typed-${chatKey}`, expected ?? "");
      },
      [action.kind === "newline" ? `${before}\n` : ""],
    );
  }

  if (action.kind === "clear")
    return page.evaluate(() => {
      const chat = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat");

      const root =
        chat?.shadowRoot?.querySelector("upkeep-composer")?.shadowRoot;

      const button = root?.querySelector("gw-button[data-clear]");
      const box = root?.querySelector("textarea[data-composer]");

      const coordinator =
        chat?.getAttribute("data-worker") ||
        chat?.getAttribute("data-coordinator");

      if (
        chat == null ||
        coordinator == null ||
        !(box instanceof HTMLTextAreaElement) ||
        !(button instanceof HTMLElement)
      )
        return;

      // Clear takes the box's words; Undo may only bring back what this chat lost
      if (button.getAttribute("label") === "Clear") {
        chat.setAttribute(`data-tear-cleared-${coordinator}`, box.value);
        chat.setAttribute(`data-tear-typed-${coordinator}`, "");
      } else
        chat.setAttribute(
          `data-tear-typed-${coordinator}`,
          chat.getAttribute(`data-tear-cleared-${coordinator}`) ?? "",
        );

      button.click();
    });

  if (action.kind === "send" || action.kind === "say") {
    if (action.kind === "say" && action.to === null)
      await page
        .locator("upkeep-chat textarea[data-composer]")
        .fill(action.text);

    return page.evaluate(() => {
      const chat = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat");

      const form = chat?.shadowRoot
        ?.querySelector("upkeep-composer")
        ?.shadowRoot?.querySelector("form.composer");

      const coordinator =
        chat?.getAttribute("data-worker") ||
        chat?.getAttribute("data-coordinator");

      // Whether the text stays depends on whether it went, which only the server knows;
      // that it was sent stays true whatever he types after, since a failed send keeps its bubble
      if (chat != null && coordinator != null) {
        chat.setAttribute(`data-tear-typed-${coordinator}`, "?");
        chat.setAttribute(`data-tear-sent-${coordinator}`, "");
        chat.setAttribute(
          `data-tear-files-${coordinator}`,
          JSON.stringify(
            [
              ...(chat.shadowRoot
                ?.querySelector("upkeep-composer")
                ?.shadowRoot?.querySelectorAll("[data-file]") ?? []),
            ].map((chip) => chip.getAttribute("data-file") ?? ""),
          ),
        );
      }

      if (form instanceof HTMLFormElement) form.requestSubmit();
    });
  }

  if (action.kind === "attach" || action.kind === "paste") {
    await page.evaluate(
      ([kind, name, content, image]) => {
        const root = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-chat")
          ?.shadowRoot?.querySelector("upkeep-composer")?.shadowRoot;

        // A one-pixel PNG for an image, so a thumbnail has something to draw
        const png = Uint8Array.from(
          atob(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          ),
          (char) => char.charCodeAt(0),
        );

        const file = image
          ? new File([png], name, { type: "image/png" })
          : new File([content ?? ""], name);

        const files = new DataTransfer();

        files.items.add(file);

        if (kind === "paste") {
          const box = root?.querySelector("textarea[data-composer]");

          box?.dispatchEvent(
            new ClipboardEvent("paste", {
              clipboardData: files,
              bubbles: true,
              cancelable: true,
              composed: true,
            }),
          );

          return true;
        }

        const picker = root?.querySelector("input[data-picker]");

        if (!(picker instanceof HTMLInputElement)) return false;

        picker.files = files.files;
        picker.dispatchEvent(new Event("change", { bubbles: true }));

        return true;
      },
      [
        action.kind,
        action.kind === "paste" ? "image.png" : action.name,
        action.kind === "paste" ? "" : action.content,
        action.kind === "paste" ? true : action.image,
      ] as const,
    );

    // The read is asynchronous; the chip is drawn once it's done
    return undefined;
  }

  if (action.kind === "model")
    return page.evaluate((pick) => {
      const picker = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat")
        ?.shadowRoot?.querySelector("upkeep-composer upkeep-session-model")
        ?.shadowRoot?.querySelector("upkeep-model-picker");

      // As the picker's rows say it: the starred model with a variant, or the plain one
      const value =
        pick === "starred" ? "stand-in/starred#low" : "stand-in/plain";

      picker?.dispatchEvent(
        new CustomEvent("model-pick", {
          detail: { value },
          bubbles: true,
          composed: true,
        }),
      );
    }, action.pick);

  if (action.kind === "stream")
    return page.evaluate((on) => {
      const key = "upkeep.chat.stream";
      const value = JSON.stringify(on ? "on" : "off");

      // The setting is written as the Settings switch writes it; the page hears it as it hears another tab's
      localStorage.setItem(key, value);
      window.dispatchEvent(
        new StorageEvent("storage", { key, newValue: value }),
      );
    }, action.on);

  if (action.kind === "stop") {
    if (action.via === "escape")
      return page
        .locator("upkeep-chat textarea[data-composer]")
        .press("Escape");

    return page.evaluate(() => {
      const button = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat")
        ?.shadowRoot?.querySelector("upkeep-composer")
        ?.shadowRoot?.querySelector("[data-stop]");

      if (button instanceof HTMLElement) button.click();
    });
  }

  if (
    action.kind === "row-menu" ||
    action.kind === "row-stop" ||
    action.kind === "row-archive"
  )
    return page.evaluate(
      async ([kind, id, via]) => {
        const root = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-sessions")?.shadowRoot;

        const lists = [...(root?.querySelectorAll("gw-nav-list.agents") ?? [])];

        const menu = root?.querySelector("gw-context-menu");

        // Tear holds timers and frames while an action runs, so wait on the elements' own updates
        const frame = async () => {
          for (const element of [
            document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-sessions"),
            menu,
            ...(menu?.shadowRoot?.querySelectorAll("*") ?? []),
            ...lists,
          ])
            if (element != null && "updateComplete" in element)
              await element.updateComplete;
        };

        // What the page has drawn is what the menu is read against
        await frame();

        const link = lists
          .map((list) =>
            list.shadowRoot?.querySelector(
              `button.link[data-key="session:${id}"]`,
            ),
          )
          .find((found) => found != null);

        if (!(link instanceof HTMLElement) || menu == null) return;

        const state =
          (
            link
              .closest("li")
              ?.querySelector(":scope > .row gw-chip")
              ?.textContent?.trim() ?? ""
          ).split(" ")[0] ?? "";

        const at = link.getBoundingClientRect();

        // Untrusted events, so the page's streams go on (see the harness's header on streams)
        if (via === "key") {
          link.focus();
          link.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "ContextMenu",
              bubbles: true,
              cancelable: true,
              composed: true,
            }),
          );
        } else if (via === "more")
          link.dispatchEvent(
            new MouseEvent("click", {
              bubbles: true,
              cancelable: true,
              composed: true,
              detail: 1,
              clientX: at.right - 4,
              clientY: at.top + at.height / 2,
            }),
          );
        else
          link.dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: at.x + at.width / 2,
              clientY: at.y + at.height / 2,
            }),
          );

        await frame();
        await frame();

        const items = [
          ...(menu.shadowRoot?.querySelectorAll("[role=menuitem]") ?? []),
        ];

        const popover = menu.shadowRoot?.querySelector("[popover]");
        const open = popover?.matches(":popover-open") === true;

        const pressed = (value: string) =>
          items.find((each) => each.getAttribute("value") === value);

        const press =
          new Map([
            ["row-stop", "stop"],
            ["row-archive", "archive"],
          ]).get(kind) ?? "";

        if (press !== "") {
          const item = pressed(press);

          if (item instanceof HTMLElement) item.click();

          if (press === "stop" && item instanceof HTMLElement)
            document.documentElement.dataset["tearStops"] = String(
              Number(document.documentElement.dataset["tearStops"] ?? "0") + 1,
            );

          await frame();
          menu.close();
          await frame();

          return;
        }

        menu.close();
        await frame();

        document.documentElement.dataset["tearMenu"] = JSON.stringify({
          via,
          id,
          state,
          items: items.map((each) => each.getAttribute("value") ?? ""),
          open,
        });
      },
      [
        action.kind,
        action.kind === "row-menu" ||
        action.kind === "row-stop" ||
        action.kind === "row-archive"
          ? action.id
          : "",
        action.kind === "row-menu" ? action.via : "",
      ] as const,
    );

  if (action.kind === "skew")
    return page.evaluate(() => {
      if (document.documentElement.dataset["tearSkew"] === "1") return;

      const real = Date.now.bind(Date);

      Date.now = () => real() + 7 * 60 * 60 * 1000;
      document.documentElement.dataset["tearSkew"] = "1";
      document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-sessions")
        ?.requestUpdate();
    });

  if (action.kind === "fold-key")
    return page.evaluate((id) => {
      const lists = [
        ...(document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-sessions")
          ?.shadowRoot?.querySelectorAll("gw-nav-list.agents") ?? []),
      ];

      const find = () => {
        const link = lists
          .map((list) =>
            list.shadowRoot?.querySelector(
              `button.link[data-key="idle:${id}"]`,
            ),
          )
          .find((found) => found != null);

        return {
          link,
          open:
            link?.parentElement
              ?.querySelector("[part~=toggle]")
              ?.getAttribute("aria-expanded") === "true",
        };
      };

      const { link, open } = find();

      if (!(link instanceof HTMLElement)) return;

      // What Enter and Space do to a button: a click with no position, which an untrusted key event doesn't make
      link.focus();
      link.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          composed: true,
          detail: 0,
        }),
      );

      document.documentElement.dataset["tearFoldKey"] = JSON.stringify({
        id,
        before: open,
        after: find().open,
      });
    }, action.id);

  if (action.kind === "add-coordinator")
    return page.evaluate(
      async ({ name, repo }) => {
        const column = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-sessions")?.shadowRoot;

        const menu = column?.querySelector(
          'gw-menu-button[label="Session actions"]',
        );

        // Microtasks only: tear holds frames until the action returns
        const settle = async () => {
          for (let turn = 0; turn < 20; turn++) await Promise.resolve();
        };

        menu?.shadowRoot?.querySelector("button")?.click();
        await settle();

        const item = [
          ...(menu?.shadowRoot?.querySelectorAll("[role=menuitem]") ?? []),
        ].find((each) => each.getAttribute("value") === "add");

        if (item instanceof HTMLElement) item.click();

        await settle();

        const form = column?.querySelector(
          "upkeep-add-coordinator-dialog",
        )?.shadowRoot;

        if (form?.querySelector("gw-dialog")?.hasAttribute("open") !== true)
          return;

        for (const [field, value] of [
          ["name", name],
          ["what", "Looks after things"],
          ["repos", repo],
        ]) {
          // Its native box is in the light DOM
          const box = form.querySelector(`gw-input[data-field="${field}"]`);

          const native =
            box?.querySelector("input") ?? box?.querySelector("textarea");

          if (native == null || value === undefined) return;

          native.value = value;
          native.dispatchEvent(
            new Event("input", { bubbles: true, composed: true }),
          );
        }

        await settle();

        const add = form.querySelector("[data-add-coordinator]");

        if (!(add instanceof HTMLElement)) return;

        document.documentElement.dataset["tearAddName"] = name;
        document.documentElement.dataset["tearAddRepo"] = repo;
        add.click();
        add.click();
      },
      { name: action.name, repo: action.repo },
    );

  // A folded sheet's row is pressed as a person would: Show more first
  if (action.kind === "sheet-pick" || action.kind === "more-press")
    return page.evaluate(
      async (id) => {
        const column = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-sessions")?.shadowRoot;

        const more = column?.querySelector("gw-expansion.show-more");
        const details = more?.shadowRoot?.querySelector("details");

        const rowIn = (list: string) =>
          column
            ?.querySelector(list)
            ?.shadowRoot?.querySelector(`[part~=link][data-key="${id}"]`);

        const folded = rowIn("gw-nav-list.more-sheets");

        if (
          more != null &&
          details != null &&
          (id === null || (folded != null && !details.open))
        ) {
          const toggled = new Promise((resolve) => {
            more.addEventListener("toggle", resolve, { once: true });
          });

          more.shadowRoot?.querySelector("summary")?.click();
          await toggled;
          document.documentElement.dataset["tearMore"] = String(details.open);
        }

        const link = folded ?? rowIn("gw-nav-list.sheets");

        if (!(link instanceof HTMLElement)) return;

        link.click();
        document.documentElement.dataset["tearSheetPick"] = JSON.stringify({
          id,
          sheet: new URL(location.href).searchParams.get("sheet"),
        });
      },
      action.kind === "sheet-pick" ? action.id : null,
    );

  if (action.kind === "bulk-archive")
    return page.evaluate(async (ids) => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-sessions")?.shadowRoot;

      const frame = async () => {
        for (const element of [
          document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-sessions"),
          root?.querySelector("gw-menu-button"),
          ...(root?.querySelectorAll("gw-nav-list.agents") ?? []),
          root?.querySelector("upkeep-archive-dialog"),
        ])
          if (element != null && "updateComplete" in element)
            await element.updateComplete;
      };

      const more = root?.querySelector(
        'gw-menu-button[label="Session actions"]',
      );

      const trigger = more?.shadowRoot?.querySelector("button");

      if (!(trigger instanceof HTMLElement)) return;

      // Select sessions from the column's ⋮, then tick each row by pressing it
      trigger.click();
      await frame();

      const select = [
        ...(more?.shadowRoot?.querySelectorAll("[role=menuitem]") ?? []),
      ].find((each) => each.getAttribute("value") === "select");

      if (select instanceof HTMLElement) select.click();

      await frame();
      await frame();

      const lists = [...(root?.querySelectorAll("gw-nav-list.agents") ?? [])];

      for (const id of ids) {
        const link = lists
          .map((list) =>
            list.shadowRoot?.querySelector(
              `button.link[data-key="session:${id}"]`,
            ),
          )
          .find((found) => found != null);

        if (link instanceof HTMLElement) link.click();

        await frame();
      }

      const archive = root?.querySelector("[data-archive-selected]");

      const ticked = Number(
        (root?.querySelector(".select .count")?.textContent ?? "")
          .trim()
          .split(" ")[0],
      );

      if (archive instanceof HTMLElement) archive.click();

      await frame();
      await frame();

      const dialog = root?.querySelector("upkeep-archive-dialog")?.shadowRoot;

      document.documentElement.dataset["tearBulk"] = JSON.stringify({
        heading:
          dialog?.querySelector("gw-dialog")?.getAttribute("heading") ?? "",
        titles: [...(dialog?.querySelectorAll("li") ?? [])].map(
          (each) => each.textContent?.trim() ?? "",
        ),
        ticked: Number.isFinite(ticked) ? ticked : -1,
      });

      const confirm = dialog?.querySelector("[data-archive]");

      if (confirm instanceof HTMLElement) confirm.click();

      await frame();
    }, action.ids);

  if (action.kind === "header-button") {
    // Pressed from the page itself, as a sheet the run opened may cover the header
    await page.evaluate((which) => {
      const button = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector(`[data-session-bar] [data-${which}]`);

      if (button instanceof HTMLElement) button.click();
    }, action.which);

    // The question is drawn once the page has re-rendered; it is then cancelled, so nothing is asked of the server
    await page.waitForFunction(() => {
      const popover = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat")
        ?.shadowRoot?.querySelector("gw-popover[confirm]");

      return (popover?.getAttribute("heading") ?? "") !== "";
    });

    await page.evaluate(() => {
      const popover = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat")
        ?.shadowRoot?.querySelector("gw-popover[confirm]");

      document.documentElement.dataset["tearAsked"] =
        popover?.getAttribute("heading") ?? "";
    });

    return page.keyboard.press("Escape");
  }

  if (action.kind === "steer")
    return page.evaluate(async (via) => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat")
        ?.shadowRoot?.querySelector("upkeep-composer")?.shadowRoot;

      const chat = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat");

      const coordinator =
        chat?.getAttribute("data-worker") ||
        chat?.getAttribute("data-coordinator");

      const send = root?.querySelector("[data-send]");
      const menu = root?.querySelector("gw-context-menu");

      if (coordinator != null) {
        chat?.setAttribute(`data-tear-typed-${coordinator}`, "?");
        chat?.setAttribute(`data-tear-sent-${coordinator}`, "");
        chat?.setAttribute(
          `data-tear-files-${coordinator}`,
          JSON.stringify(
            [...(root?.querySelectorAll("[data-file]") ?? [])].map(
              (chip) => chip.getAttribute("data-file") ?? "",
            ),
          ),
        );
      }

      if (!(send instanceof HTMLElement) || menu == null) return;

      // The menu opens as a right-click or a touch hold opens it, and Steer is pressed in its own surface
      const at = send.getBoundingClientRect();

      const point = {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: at.x + at.width / 2,
        clientY: at.y + at.height / 2,
      };

      if (via === "hold") {
        const composer = root?.host;
        const box = root?.querySelector("textarea");
        const draft = box?.value;
        const touch = { ...point, pointerType: "touch", isPrimary: true };

        // Tear holds timers while an action runs, so the long press's is fired by hand
        const wait = window.setTimeout;
        let held = () => {};

        Reflect.set(window, "setTimeout", (fire: () => void) => {
          held = fire;

          return 0;
        });
        send.dispatchEvent(new PointerEvent("pointerdown", touch));
        Reflect.set(window, "setTimeout", wait);
        held();
        send.dispatchEvent(new PointerEvent("pointerup", touch));
        send.click();

        for (const element of [menu, composer])
          if (element != null && "updateComplete" in element)
            await element.updateComplete;

        if (
          menu.shadowRoot?.querySelector(":popover-open") == null ||
          box?.value !== draft
        )
          throw new Error("holding Send opens its menu and sends nothing");
      } else send.dispatchEvent(new MouseEvent("contextmenu", point));

      const item = [
        ...(menu.shadowRoot?.querySelectorAll("[role=menuitem]") ?? []),
      ].find((each) => (each.textContent ?? "").includes("Steer"));

      if (item instanceof HTMLElement) item.click();
    }, action.via);

  if (
    action.kind === "held-link" ||
    action.kind === "github-link" ||
    action.kind === "divider" ||
    action.kind === "successor"
  )
    return page.evaluate(
      (selector) => {
        const link = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-chat")
          ?.shadowRoot?.querySelector(selector);

        if (link instanceof HTMLElement) link.click();
      },
      {
        "held-link": "[data-held]",
        "github-link": '[data-message] a[href^="https://github.com/"]',
        divider: "[data-divider] button",
        successor: "[data-successor]",
      }[action.kind],
    );

  if (action.kind === "link-trip") {
    // Tear holds timers while a step runs, so give the page turns of the event loop until `want` holds
    const read = (
      want?: (seen: {
        sheet: string | null;
        chat: string;
        length: number;
      }) => boolean,
    ) =>
      page.evaluate(
        async (expected) => {
          const current = () => {
            const chat = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-chat");

            return {
              sheet: new URL(location.href).searchParams.get("sheet"),
              chat: `${chat?.getAttribute("data-coordinator") ?? ""}/${chat?.getAttribute("data-worker") ?? ""}`,
              length: history.length,
            };
          };

          for (let turn = 0; turn < 50; turn++) {
            const seen = current();

            if (
              expected === null ||
              (expected === "open" ? seen.sheet !== null : seen.sheet === null)
            )
              return seen;

            await new Promise<void>((resolve) => {
              const channel = new MessageChannel();

              channel.port1.onmessage = () => resolve();
              channel.port2.postMessage(null);
            });
          }

          return current();
        },
        want === undefined
          ? null
          : want({ sheet: "x", chat: "", length: 0 })
            ? "open"
            : "closed",
      );

    const press = () =>
      page.evaluate(() => {
        const link = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-chat")
          ?.shadowRoot?.querySelector(
            '[data-message] a[href^="https://github.com/"]',
          );

        if (link instanceof HTMLElement) link.click();
      });

    const before = await read();

    // From the chat alone, since the link is under an open sheet otherwise
    if (before.sheet !== null) return;

    await press();

    const opened = await read((seen) => seen.sheet !== null);

    await page.evaluate(() => history.back());

    const back = await read((seen) => seen.sheet === null);

    for (let time = 0; time < 3; time += 1) {
      await press();
      await read((seen) => seen.sheet !== null);
      await page.keyboard.press("Escape");
      await read((seen) => seen.sheet === null);
    }

    const after = await read();

    return page.evaluate(
      (trip) => {
        document.documentElement.dataset["tearLinkTrip"] = JSON.stringify(trip);
      },
      { before, opened, back, after },
    );
  }

  // A card's menu opens without opening the agent's chat; its Open does, as a press does
  if (action.kind === "agent-menu") {
    const link = page.locator(
      `upkeep-chat ${action.line === true ? ".running" : ".frame"} [data-open-agent="${action.id}"]`,
    );

    if ((await link.count()) === 0) return;

    const summary = page.locator("upkeep-chat .running summary");

    if (action.line === true && !(await link.isVisible()))
      await summary.evaluate((element) => {
        if (element instanceof HTMLElement) element.click();
      });

    const worker = () =>
      page.evaluate(
        () =>
          document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-chat")
            ?.getAttribute("data-worker") ?? "",
      );

    const before = await worker();

    await openRowMenu(link, action.via);

    if ((await worker()) !== before)
      throw new Error("opening-a-cards-menu-leaves-the-chat");

    if (!action.open)
      return link.evaluate((element) => {
        const menu = element.closest("gw-context-menu");

        if (menu !== null && "close" in menu) menu.close();
      });

    if (!(await chooseInRowMenu(link, "open")))
      throw new Error("a-cards-menu-has-open");

    await page.waitForFunction(
      (id) =>
        document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-chat")
          ?.getAttribute("data-worker") === id,
      action.id,
      { timeout: 3000 },
    );

    return;
  }

  if (action.kind === "agent")
    return page.evaluate((id) => {
      const link = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat")
        ?.shadowRoot?.querySelector(`[data-open-agent="${id}"]`);

      if (link instanceof HTMLElement) link.click();
    }, action.id);

  if (action.kind === "trip") {
    // The chat shown, as the address and the chat itself say it. Tear holds
    // timers while a step runs, so give the page turns of the event loop until
    // the expected worker is drawn
    const shown = (want?: string) =>
      page.evaluate(async (expected) => {
        const current = () => {
          const chat = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-chat");

          return {
            coordinator: chat?.getAttribute("data-coordinator") ?? "",
            worker: chat?.getAttribute("data-worker") ?? "",
          };
        };

        for (let turn = 0; turn < 50; turn++) {
          const seen = current();

          if (expected === null || seen.worker === expected)
            return `${seen.coordinator}/${seen.worker}`;

          await new Promise<void>((resolve) => {
            const channel = new MessageChannel();

            channel.port1.onmessage = () => resolve();
            channel.port2.postMessage(null);
          });
        }

        const seen = current();

        return `${seen.coordinator}/${seen.worker}`;
      }, want ?? null);

    const before = await shown();
    const [, prior = ""] = before.split("/");

    await page.evaluate((id) => {
      const link = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat")
        ?.shadowRoot?.querySelector(`[data-open-agent="${id}"]`);

      if (link instanceof HTMLElement) link.click();
    }, action.id);

    const opened = await shown(action.id);

    await page.evaluate(() => history.back());

    const back = await shown(prior);

    await page.evaluate(() => history.forward());

    const forward = await shown(action.id);

    return page.evaluate(
      (trip) => {
        document.documentElement.dataset["tearTrip"] = JSON.stringify(trip);
      },
      { id: action.id, before, opened, back, forward },
    );
  }

  if (action.kind === "line") return doLine(page, action.how);

  if (action.kind === "fold")
    return page.evaluate(() => {
      const fold = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat")
        ?.shadowRoot?.querySelector("gw-expansion[data-folded]");

      if (fold instanceof HTMLElement && "open" in fold) fold.open = !fold.open;
    });

  if (action.kind === "foot-answer")
    return page.evaluate(
      ({ held, answer }) => {
        const card = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-chat")
          ?.shadowRoot?.querySelector("upkeep-permissions")
          ?.shadowRoot?.querySelector(
            `[data-permissions] > li[data-held="${held}"] upkeep-held-card`,
          )?.shadowRoot;

        const target = card?.querySelector(`[data-answer="${answer}"]`);

        if (target instanceof HTMLElement && !target.hasAttribute("disabled"))
          target.click();
      },
      { held: action.held, answer: action.answer },
    );

  return page.evaluate((to) => {
    const scroller = document
      .querySelector("upkeep-app")
      ?.shadowRoot?.querySelector("upkeep-chat")
      ?.shadowRoot?.querySelector("[data-scroller]");

    if (!(scroller instanceof HTMLElement)) return;

    const max = scroller.scrollHeight - scroller.clientHeight;

    scroller.scrollTop = { bottom: max + 1, top: 0, middle: max / 2 }[to];
  }, action.to);
};

const extra = (page: Page) =>
  page.evaluate(() => {
    const app = document.querySelector("upkeep-app")?.shadowRoot;
    const chat = app?.querySelector("upkeep-chat");
    const column = app?.querySelector("upkeep-sessions");
    const chatRoot = chat?.shadowRoot;
    const columnRoot = column?.shadowRoot;
    // The chat's controls live in the page's one header, not in the chat
    const bar = app?.querySelector("[data-session-bar]");

    const text = (element: Element | null | undefined) =>
      element?.textContent?.replace(/\s+/g, " ").trim() ?? "";

    const attr = (element: Element | null | undefined, name: string) =>
      element?.getAttribute(name) ?? null;

    // One count per batch of changes to a message's or a row's content
    const watch = (host: Element | null | undefined, within: string) => {
      if (host == null || host.shadowRoot == null) return;

      if (host.hasAttribute("data-tear-watching")) return;

      host.setAttribute("data-tear-watching", "");

      new MutationObserver((records) => {
        const hit = new Set<Element>();

        for (const record of records) {
          const name = record.attributeName ?? "";

          if (
            record.type === "attributes" &&
            (name.startsWith("data-tear") || name === "aria-current")
          )
            continue;

          const node = record.target;
          const element = node instanceof Element ? node : node.parentElement;
          const owner = element?.closest(within);

          if (owner != null) hit.add(owner);
        }

        for (const owner of hit)
          owner.setAttribute(
            "data-tear-edits",
            String(Number(owner.getAttribute("data-tear-edits") ?? "0") + 1),
          );
      }).observe(host.shadowRoot, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
    };

    watch(chat, ".body");

    const edits = (element: Element) =>
      Number(element.getAttribute("data-tear-edits") ?? "0");

    const scroller = chatRoot?.querySelector("[data-scroller]");
    const composerRoot = chatRoot?.querySelector("upkeep-composer")?.shadowRoot;
    const composer = composerRoot?.querySelector("textarea[data-composer]");
    const session = chat?.getAttribute("data-session") ?? "";
    const coordinator = chat?.getAttribute("data-coordinator") ?? "";
    const left = chat?.getAttribute(`data-tear-left-${session}`) ?? null;
    const rowLeft = chat?.getAttribute(`data-tear-row-${session}`) ?? null;

    const was: { key: string; top: number } | null =
      rowLeft === null ? null : JSON.parse(rowLeft);

    const nowRow =
      was === null || !(scroller instanceof HTMLElement)
        ? undefined
        : [...scroller.querySelectorAll(".row")]
            .filter((each) => each instanceof HTMLElement)
            .find((row) => row.dataset["key"] === was.key);

    // Drafts and what was sent are each chat's own
    const chatKey = chat?.getAttribute("data-worker") || coordinator;
    const typed = chat?.getAttribute(`data-tear-typed-${chatKey}`) ?? null;
    const selected = document.documentElement.dataset["tearSelected"] === "1";
    const tripJson = document.documentElement.dataset["tearTrip"];
    const linkTripJson = document.documentElement.dataset["tearLinkTrip"];
    const keptJson = document.documentElement.dataset["tearKept"];
    const [leftTop, leftPinned] = (left ?? "").split(",");

    const navLists = [
      ...(columnRoot?.querySelectorAll("gw-nav-list.agents") ?? []),
    ];

    const navRoots = navLists.flatMap((list) => list.shadowRoot ?? []);

    const inNav = (selector: string) =>
      navRoots.flatMap((root) => [...root.querySelectorAll(selector)]);

    const keyOf = (item: Element) =>
      item
        .querySelector(":scope > .row > button.link")
        ?.getAttribute("data-key") ?? "";

    const sections = navRoots
      .flatMap((root) => [...(root.querySelector("ul")?.children ?? [])])
      .flatMap((item) => {
        const key = keyOf(item);

        if (!key.startsWith("coordinator:")) return [];

        const link = item.querySelector(":scope > .row > button.link");
        const count = text(link?.querySelector(".count"));
        // The count is the unread messages, the coordinator's own context use (ending in %), or "3 · 53%" for both
        const unread = count.split(" · ").find((part) => !part.endsWith("%"));

        return [
          {
            id: key.slice("coordinator:".length),
            name: text(link?.querySelector(".label")),
            unread: Number(unread ?? "0"),
            count,
            chip: text(link?.querySelector("gw-chip")),
            current: item.querySelector(":scope > .row.current") !== null,
            sessions: [...item.querySelectorAll("li")].flatMap((row) => {
              const rowKey = keyOf(row);

              if (!rowKey.startsWith("session:")) return [];

              const label = text(row.querySelector(":scope > .row .label"));
              const parent = row.parentElement?.closest("li");

              const parentKey =
                parent === null || parent === undefined ? "" : keyOf(parent);

              return [
                {
                  id: rowKey.slice("session:".length),
                  state:
                    text(row.querySelector(":scope > .row gw-chip")).split(
                      " ",
                    )[0] ?? "",
                  chip: text(row.querySelector(":scope > .row gw-chip")),
                  count: text(row.querySelector(":scope > .row .count")),
                  nestedUnder: parentKey.startsWith("session:")
                    ? parentKey.slice("session:".length)
                    : null,
                  label,
                  unowned: label.endsWith("(unowned)"),
                  mark: label.endsWith("(unowned)"),
                },
              ];
            }),
          },
        ];
      });

    const agentCard = (card: Element) => ({
      id: card.getAttribute("data-agent") ?? "",
      title: text(card.querySelector("[data-open-agent]")),
      href: card.querySelector("[data-open-agent]")?.getAttribute("href") ?? "",
      state: text(card.querySelector("[data-chip]")).split(" ")[0] ?? "",
      chip: text(card.querySelector("[data-chip]")),
      below: text(card.querySelector("[data-below]")),
      doing: text(card.querySelector("[data-doing]")),
    });

    const running = chatRoot?.querySelector(".running");
    const expansion = running?.querySelector("gw-expansion");
    const edge = scroller?.getBoundingClientRect().top ?? 0;

    const firstRow = [...(scroller?.querySelectorAll(".row") ?? [])].find(
      (row) => row.getBoundingClientRect().bottom > edge + 1,
    );

    return {
      chat: {
        session,
        coordinator,
        worker: chat?.getAttribute("data-worker") ?? "",
        status: chat?.getAttribute("data-status") ?? "",
        view: attr(bar, "data-view") ?? "",
        title: text(bar?.querySelector("h2")),
        workerOf: text(chatRoot?.querySelector(".subtitle [data-coordinator]")),
        work: text(chatRoot?.querySelector(".subtitle [data-work]")),
        banner: attr(chatRoot?.querySelector("[data-banner]"), "data-banner"),
        ending: text(chatRoot?.querySelector("[data-banner=ended]")),
        successor: attr(
          chatRoot?.querySelector("[data-successor]"),
          "data-successor",
        ),
        backs: [
          ...(chatRoot?.querySelectorAll("gw-button") ?? []),
          ...(bar?.querySelectorAll("gw-button") ?? []),
        ].filter((button) => button.textContent.trim().startsWith("Back to"))
          .length,
        backFirst: bar?.firstElementChild?.hasAttribute("data-back") ?? false,
        divider: attr(
          chatRoot?.querySelector("[data-divider]"),
          "data-divider",
        ),
        noSession: composerRoot?.querySelector("[data-no-session]") != null,
        emptyNote:
          chatRoot?.querySelector("[data-empty] p")?.textContent.trim() ?? null,
        note:
          chatRoot?.querySelector("[data-note]") == null
            ? null
            : text(chatRoot.querySelector("[data-note]")),
        pending: [...(chatRoot?.querySelectorAll("article.pending") ?? [])].map(
          (entry) => attr(entry, "data-status") ?? "",
        ),
        draft: composer instanceof HTMLTextAreaElement ? composer.value : null,
        typed: typed === "?" ? null : typed,
        clear:
          composerRoot
            ?.querySelector("gw-button[data-clear]")
            ?.getAttribute("label") ?? null,
        sent: chat?.hasAttribute(`data-tear-sent-${chatKey}`) === true,
        instead: composerRoot?.querySelector("[data-instead]") != null,
        sendsTo:
          composerRoot?.querySelector("[data-send]")?.getAttribute("label") ??
          "",
        focused: composer != null && composerRoot?.activeElement === composer,
        card: {
          box: composer instanceof HTMLElement ? composer.offsetHeight : 0,
          line:
            composer instanceof HTMLElement
              ? Number.parseFloat(getComputedStyle(composer).lineHeight)
              : 0,
          toolbar: composerRoot?.querySelector(".toolbar") != null,
          hint: composer?.getAttribute("placeholder") ?? "",
          send: composerRoot?.querySelector("gw-button[data-send]") != null,
          sendable:
            composerRoot?.querySelector(
              "gw-button[data-send]:not([disabled])",
            ) != null,
          state: text(composerRoot?.querySelector("[role=status][data-state]")),
          voice:
            composerRoot?.querySelector("[data-swap], [data-speak]") != null,
        },
        files: [...(composerRoot?.querySelectorAll("[data-file]") ?? [])].map(
          (chip) => chip.getAttribute("data-file") ?? "",
        ),
        problem:
          composerRoot?.querySelector("[data-problem]") == null
            ? null
            : text(composerRoot.querySelector("[data-problem]")),
        stop: composerRoot?.querySelector("[data-stop]") != null,
        model: (() => {
          const picker = composerRoot?.host
            .querySelector("upkeep-session-model")
            ?.shadowRoot?.querySelector("upkeep-model-picker");

          return {
            shown: picker != null,
            label: text(
              picker?.shadowRoot?.querySelector("[data-model-label]"),
            ),
          };
        })(),
        header: {
          startFresh: bar?.querySelector("[data-start-fresh]") != null,
          compact: bar?.querySelector("[data-compact]") != null,
          oneRow: (() => {
            const middles = [...(bar?.children ?? [])].flatMap((child) => {
              const rect = child.getBoundingClientRect();

              return rect.width === 0 ? [] : [rect.top + rect.height / 2];
            });

            return middles.length === 0
              ? true
              : Math.max(...middles) - Math.min(...middles) < 4;
          })(),
          asked: document.documentElement.dataset["tearAsked"] ?? null,
          narrow: window.matchMedia("(width < 56rem)").matches,
          foldButton: bar?.querySelector("[data-fold-all]") != null,
          foldItem:
            bar
              ?.querySelector("upkeep-session-menu")
              ?.shadowRoot?.querySelector("gw-menu-button")
              ?.items.some((item) => item.value === "more:fold-all") ?? false,
        },
        streaming: localStorage.getItem("upkeep.chat.stream") === '"on"',
        menu:
          composerRoot
            ?.querySelector("gw-context-menu")
            ?.hasAttribute("disabled") === false,
        sentFiles:
          chat?.getAttribute(`data-tear-files-${coordinator}`) == null
            ? null
            : JSON.parse(
                chat.getAttribute(`data-tear-files-${coordinator}`) ?? "[]",
              ),
        bubbleFiles: [
          ...(chatRoot?.querySelectorAll("article.pending [data-file]") ?? []),
        ].map((chip) => chip.getAttribute("data-file") ?? ""),
        last: document.documentElement.dataset["tearLast"] ?? "",
        typedAny: document.documentElement.dataset["tearTyped"] === "1",
        scrollTop: scroller instanceof HTMLElement ? scroller.scrollTop : 0,
        scrollHeight:
          scroller instanceof HTMLElement ? scroller.scrollHeight : 0,
        clientHeight:
          scroller instanceof HTMLElement ? scroller.clientHeight : 0,
        messages: [...(chatRoot?.querySelectorAll(".said .body") ?? [])].map(
          (body) => ({
            id: body.getAttribute("data-message") ?? "",
            role:
              body.closest("article.message")?.getAttribute("data-role") ?? "",
            text: text(body),
            edits: edits(body),
          }),
        ),
        tools: chatRoot?.querySelectorAll("[data-tool]").length ?? 0,
        groups: [...(chatRoot?.querySelectorAll(".work[data-work]") ?? [])].map(
          (each) => each.getAttribute("data-work") ?? "",
        ),
        details: chatRoot?.querySelectorAll("details").length ?? 0,
        githubLinks:
          chatRoot?.querySelectorAll(
            '[data-message] a[href^="https://github.com/"]',
          ).length ?? 0,
        heldLinks: [...(chatRoot?.querySelectorAll("[data-held]") ?? [])].map(
          (link) => link.getAttribute("data-held") ?? "",
        ),
        pictures: [...(chatRoot?.querySelectorAll(".said") ?? [])].flatMap(
          (said) => {
            const thumbs = said.querySelectorAll("[data-images] [data-image]");

            return thumbs.length === 0
              ? []
              : [
                  {
                    message:
                      said
                        .querySelector(".body")
                        ?.getAttribute("data-message") ?? "",
                    thumbs: thumbs.length,
                    links: [
                      ...said.querySelectorAll(".body a[href^='#image-']"),
                    ].map((link) => text(link)),
                  },
                ];
          },
        ),
        agents: [...(chatRoot?.querySelectorAll("[data-agents]") ?? [])].map(
          (row) => ({
            folded:
              row.getAttribute("data-folded") === null
                ? null
                : Number(row.getAttribute("data-folded")),
            summary: row.getAttribute("description") ?? "",
            open: row.hasAttribute("open"),
            after:
              row
                .closest(".row")
                ?.previousElementSibling?.getAttribute("data-key") ?? "",
            cards: [...row.querySelectorAll("[data-agent]")].map(agentCard),
          }),
        ),
        line:
          running == null
            ? null
            : {
                open: expansion?.hasAttribute("open") === true,
                used:
                  expansion?.hasAttribute("open") === true &&
                  running.matches(":hover, :focus-within"),
                heading: expansion?.getAttribute("heading") ?? "",
                permission: text(
                  expansion?.querySelector(":scope > gw-chip[slot='actions']"),
                ),
                cards: [...running.querySelectorAll("[data-agent]")].map(
                  agentCard,
                ),
              },
        place: {
          away: chatRoot?.querySelector("[data-jump]") != null,
          gap:
            scroller == null
              ? 0
              : scroller.scrollHeight -
                scroller.scrollTop -
                scroller.clientHeight,
          first:
            firstRow === undefined
              ? ""
              : `${firstRow.getAttribute("data-key")}@${Math.round(firstRow.getBoundingClientRect().top - edge)}`,
          covered:
            running != null &&
            scroller != null &&
            running.getBoundingClientRect().height > 0 &&
            running.getBoundingClientRect().top <
              scroller.getBoundingClientRect().bottom - 1,
        },
        foot: {
          pinned:
            chatRoot
              ?.querySelector("upkeep-permissions")
              ?.hasAttribute("pinned") === true,
          items: [
            ...(chatRoot
              ?.querySelector("upkeep-permissions")
              ?.shadowRoot?.querySelectorAll(
                "[data-permissions] > li[data-held]",
              ) ?? []),
          ].flatMap((entry) => {
            const card = entry.querySelector("upkeep-held-card");

            // One being answered is on its way out, and no longer counts
            if (card !== null && "busy" in card && card.busy === true)
              return [];

            return [
              {
                id: entry.getAttribute("data-held") ?? "",
                answers: [
                  ...(card?.shadowRoot?.querySelectorAll("[data-answer]") ??
                    []),
                ]
                  .map((answer) => answer.getAttribute("data-answer") ?? "")
                  .toSorted(),
                text: (card?.shadowRoot?.textContent ?? "")
                  .replace(/\s+/g, " ")
                  .trim(),
              },
            ];
          }),
        },
        returned:
          selected && left !== null
            ? {
                top: Number(leftTop),
                pinned: leftPinned === "true",
                row:
                  was === null || !(scroller instanceof HTMLElement)
                    ? null
                    : {
                        key: was.key,
                        was: was.top,
                        now:
                          nowRow === undefined
                            ? null
                            : nowRow.getBoundingClientRect().top -
                              scroller.getBoundingClientRect().top,
                      },
              }
            : null,
        trip: tripJson === undefined ? null : JSON.parse(tripJson),
        linkTrip: linkTripJson === undefined ? null : JSON.parse(linkTripJson),
        share: JSON.parse(
          document.documentElement.dataset["tearShare"] ?? "null",
        ),
        kept:
          keptJson === undefined
            ? null
            : {
                ...JSON.parse(keptJson),
                selected: getSelection()?.toString() ?? "",
              },
        opened: JSON.parse(
          document.documentElement.dataset["tearOpened"] ?? "null",
        ),
      },
      column: {
        connection: column?.getAttribute("data-connection") ?? "",
        navList: navLists.length > 0,
        tree: navLists.every((list) => list.hasAttribute("tree")),
        treeLines: inNav("[part~=tree]").length,
        coordinators: sections,
        menu: JSON.parse(
          document.documentElement.dataset["tearMenu"] ?? "null",
        ),
        skewed: document.documentElement.dataset["tearSkew"] === "1",
        folds: inNav('button.link[data-key^="idle:"]').map((fold) => ({
          id: (fold.getAttribute("data-key") ?? "").slice("idle:".length),
          count: Number(
            /\((\d+)\)/.exec(text(fold.querySelector(".label")))?.[1] ?? "0",
          ),
        })),
        stops: Number(document.documentElement.dataset["tearStops"] ?? "0"),
        foldKey: JSON.parse(
          document.documentElement.dataset["tearFoldKey"] ?? "null",
        ),
        bulk: JSON.parse(
          document.documentElement.dataset["tearBulk"] ?? "null",
        ),
        adding: (() => {
          const name = document.documentElement.dataset["tearAddName"];
          const repo = document.documentElement.dataset["tearAddRepo"];

          if (name === undefined || repo === undefined) return null;

          const form = columnRoot?.querySelector(
            "upkeep-add-coordinator-dialog",
          )?.shadowRoot;

          const inputs = [...(form?.querySelectorAll("gw-input") ?? [])];

          return {
            name,
            repo,
            open:
              form?.querySelector("gw-dialog")?.hasAttribute("open") ?? false,
            busy:
              form
                ?.querySelector("[data-add-coordinator]")
                ?.hasAttribute("loading") ?? false,
            errors: inputs.flatMap(
              (input) => input.getAttribute("error") || [],
            ),
            values: inputs.map(
              (input) =>
                (
                  input.querySelector("input") ??
                  input.querySelector("textarea")
                )?.value ?? "",
            ),
            selected: new URL(location.href).searchParams.get("coordinator"),
          };
        })(),
        sheets: (() => {
          const list = columnRoot?.querySelector("gw-nav-list.sheets");
          const moreList = columnRoot?.querySelector("gw-nav-list.more-sheets");

          const keysOf = (of: Element | null | undefined) =>
            [...(of?.shadowRoot?.querySelectorAll("[part~=link]") ?? [])].map(
              (link) => link.getAttribute("data-key") ?? "",
            );

          const foot = columnRoot?.querySelector(".foot");
          const box = foot?.getBoundingClientRect();

          const shown =
            foot != null &&
            foot.getClientRects().length > 0 &&
            getComputedStyle(foot).visibility === "visible";

          return {
            keys: keysOf(list),
            chip: text(list?.shadowRoot?.querySelector("gw-chip")),
            current: list?.getAttribute("current") ?? "",
            more: {
              keys: keysOf(moreList),
              current: moreList?.getAttribute("current") ?? "",
              open:
                columnRoot
                  ?.querySelector("gw-expansion.show-more")
                  ?.shadowRoot?.querySelector("details")?.open ?? false,
              pressed: document.documentElement.dataset["tearMore"] === "true",
            },
            foot:
              shown && box !== undefined
                ? { top: box.top, bottom: box.bottom }
                : null,
            picked: JSON.parse(
              document.documentElement.dataset["tearSheetPick"] ?? "null",
            ),
          };
        })(),
      },
    };
  });

const options = base.platform().options;

const chatPage = browser<void, PageAction | ChatAction, Full>({
  ...options,
  act: async (page, action, ctx, app) => {
    if (isChatAction(action)) return doChat(page, action);

    await noting(page, action.kind);

    // Escape in a focused box clears what's written there
    if (action.kind === "close")
      await page.evaluate(() => {
        const chat = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-chat");

        const root =
          chat?.shadowRoot?.querySelector("upkeep-composer")?.shadowRoot;

        const box = root?.querySelector("textarea[data-composer]");

        const coordinator =
          chat?.getAttribute("data-worker") ||
          chat?.getAttribute("data-coordinator");

        if (
          chat != null &&
          coordinator != null &&
          box instanceof HTMLTextAreaElement &&
          root?.activeElement === box &&
          box.value !== ""
        )
          chat.setAttribute(`data-tear-typed-${coordinator}`, "");
      });

    return options.act?.(page, action, ctx, app);
  },
  observe: async (page, ctx, app) => {
    if (options.observe === undefined)
      throw new Error("the dashboard harness's page has no observe");

    return {
      ...decodeSnap(await options.observe(page, ctx, app)),
      ...decodeExtra(await extra(page)),
    };
  },
});

export const decodeFull = (w: World): Full => ({
  ...decodeSnap(w.snapshots["page"]),
  ...decodeExtra(w.snapshots["page"]),
});

export interface AreaSuite<S = never> {
  readonly id: string;
  readonly maxSteps: number;
  readonly seed?: ServerOptions<S>["seed"];
  readonly act?: ServerOptions<S>["act"];
  readonly observe?: ServerOptions<S>["observe"];
  readonly choices: (
    w: World,
    snap: Full,
  ) => Array<Choice<Action<ChatAction, S>>>;
  readonly check: (w: World, snap: Full) => void;
}

/** The dashboard harness's `dashboardTest`, on a page that also drives and reads the chat and the column. */
export const areaTest = <S = never>(suite: AreaSuite<S>) =>
  test<Action<ChatAction, S>>({
    id: suite.id,
    maxSteps: suite.maxSteps,
    horizonMs: 60,
    hosts: {
      page: chatPage,
      server: serverHost<S>({
        ...(suite.seed !== undefined && { seed: suite.seed }),
        ...(suite.act !== undefined && { act: suite.act }),
        ...(suite.observe !== undefined && { observe: suite.observe }),
      }),
    },
    services,
    links: { server: systemLinks.server, page: ["server"] },
    choices: (w) => suite.choices(w, decodeFull(w)),
    check(w) {
      const snap = decodeFull(w);

      checkEverywhere(snap);
      suite.check(w, snap);
    },
  });
