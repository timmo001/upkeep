/**
 * The Decisions sheet's browser suite, over a store seeded with an item of
 * every kind, a superseded one and a withdrawn one, items with no choices (a
 * skill change, a branch drift) and an unowned session. Its actions pick a
 * row (which shows its card, or on a narrow screen opens it as a page) and
 * go back from the page, jump to an item as the rail's Open does, answer
 * from the page (a picked choice and Answer on the card, a permission's
 * buttons), switch the personal, work and All area, open an "Allow for"
 * scope, dismiss, press Send to Inbox in the overflow menu, and (on the
 * server) answer from the session side, hold, withdraw and mark an item
 * sent. It checks the list, grouped by kind, against the server's own held
 * order, that the sheet is a list beside the card of the one picked on a
 * wide screen and the list alone, then a page of its own, on a narrow one,
 * that picking and jumping to an item picks it (one history entry on a
 * narrow screen, none on a wide one) and the chevron returns to the list with
 * its row focused, that a permission offers the server's answers in its
 * order with Deny set apart, that a sign-in that isn't the user's can't press
 * a lasting answer, one on a card an older server left included (looked at
 * first in every run), and that its card says why, that a permission's list
 * sends what's pressed and nothing while arrows move through it, with nothing
 * picked on another request, that a
 * coordinator's request shows in its session's own view on a phone and isn't
 * marked Urgent until it's passed on,
 * that a chip says what an item is, that the
 * card lists exactly the server's choices as radios with the recommended one
 * marked and the Answer button, that only a decision that asks gets a text
 * box (a GitHub ask, a failure or an output with no choices gets Open and
 * Dismiss, recommended or not), that an item with no choices and no question
 * can always be dismissed, that a skill change keeps its chip whichever
 * step held it, that no answered list is added to the sheet (a toast says it
 * over the page), that j, sent wherever the focus is, lands on a row, that
 * the Needs-you column holds exactly the open permissions with the same
 * answers on them (pressed from there too) and an All button, that assigning
 * an unowned session moves it, that a jump to an item no longer open shows
 * it read-only, saying how it was settled as the server has it, and that a
 * change to the stream moves one row and refetches nothing.
 *
 * Under tear-browser 0.4.0 an open stream stops reaching the page after a
 * real press, and only the harness's own `open` and `close` make one, so the
 * order, count and refetch checks hold while `inputs` is 0; the answer
 * checks hold in every regime, as they compare what the page shows with
 * what the server holds for the item it answered.
 */
import { expect } from "@anomaly/tear/mbt";
import * as Held from "@upkeep/api/held/Service";
import * as Infra from "@upkeep/api/infra/Service";
import {
  Held as HeldSchema,
  isLasting,
  type NewHeld,
  replyFor,
  scriptChoice,
} from "@upkeep/api/held/Schema";
import {
  CoordinatorId,
  InboxMessageId,
  InboxThreadId,
  MachineId,
  RepoSlug,
  SessionId,
} from "@upkeep/api/ids";
import { isSkillsSubject, pushNowSubject } from "@upkeep/api/runs/heal";
import * as Sessions from "@upkeep/api/sessions/Service";
import { Effect, Match, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  choicesOf,
  closedLine,
  entriesOf,
  groupsOf,
  reviewOf,
  visible,
} from "./decisions/view.ts";
import { drive, sheetTest, step } from "./search/suite.ts";
import { openRowMenu, serverView } from "./system-harness.ts";

const general = CoordinatorId.make("general");

const choices = (...ids: ReadonlyArray<string>) =>
  ids.map((id) => ({ id, label: id.toUpperCase() }));

const item = (
  key: string,
  kind: NewHeld["kind"],
  title: string,
  extra: Partial<
    Pick<
      NewHeld,
      "choices" | "recommendation" | "urgent" | "area" | "supersedes" | "about"
    >
  > = {},
): NewHeld =>
  Object.assign(
    {},
    {
      key,
      kind,
      coordinator: general,
      title,
      summary: `${title}, held for the suite`,
      choices: [],
      about: {},
      area: "personal",
    } satisfies NewHeld,
    extra,
  );

/** What an older server put on a permission card. */
const oldChoices = [
  { id: "allow-once", label: "Allow once" },
  { id: "allow-always", label: "Allow always" },
  { id: "allow-for", label: "Allow for\u2026" },
  { id: "deny", label: "Deny" },
];

/** A card from before, looked at first in every run. */
const oldCard = "Old card";

/** The session asking the seeded requests, and the one its coordinator has. */
const asking = "ses_asking";
const withCoordinator = "Coordinator has this";

/** A card with only Dismiss, which every run presses early. */
const spare = "Old news";

/** Cards with lasting answers: all seven, and only the exact one. */
const asks = [
  {
    request: "per_all",
    title: "Every answer",
    command: "git push origin main",
  },
  { request: "per_exact", title: "Only exact", command: "git add src/*.ts" },
];

/** What each card is to offer, so comparing with the server can't pass on nothing. */
const offers = new Map([
  [
    "Every answer",
    [
      "allow-once",
      "allow-project",
      "allow-exact",
      "allow-work",
      "deny",
      "allow-owner",
      "allow-everywhere",
    ],
  ],
  ["Only exact", ["allow-once", "allow-exact", "deny"]],
  ["Run the migration", ["allow-once", "deny"]],
  [oldCard, oldChoices.map((choice) => choice.id)],
]);

const seed = Effect.gen(function* () {
  const held = yield* Held.Service;
  const sessions = yield* Sessions.Service;
  const infra = yield* Infra.Service;

  yield* infra.setSettings(
    Object.assign({}, yield* infra.settings(), { quietFollowsWorkTime: false }),
  );

  yield* held.hold(
    item("decision", "decision", "Pick a mirror", {
      choices: choices("yes", "no"),
      recommendation: "yes",
    }),
  );
  yield* held.hold(
    item("permission", "permission", "Run the migration", { area: "work" }),
  );

  // As a worker tells the server and then holds it
  const demo = RepoSlug.make("example/demo");

  for (const { request, title, command } of asks) {
    yield* held.asked({
      request,
      session: SessionId.make(asking),
      machine: MachineId.make("worker-a"),
      directory: "/tmp/demo",
      root: "/tmp/demo",
      repository: demo,
      workRepos: [demo, RepoSlug.make("example/other")],
      pushRepository: demo,
      action: "shell",
      resources: [command],
      command,
      workdir: "/tmp/demo",
    });
    yield* held.hold(
      Object.assign(item(title, "permission", title), {
        key: `permission:${asking}:${request}`,
      }),
    );
  }

  // Cards an older server left, with answers nothing offers now
  const sql = yield* SqlClient.SqlClient;

  const older = yield* held.hold(item(oldCard, "permission", oldCard));

  yield* sql`UPDATE held SET choices = ${JSON.stringify(oldChoices)} WHERE id = ${older.id}`;

  yield* held.hold(
    item("review", "review", "Review the plan", {
      area: "work",
      choices: choices(
        "approve",
        "changes",
        "send-it-back-to-the-reviewer-with-the-comments-from-the-last-three-rounds",
      ),
      recommendation: "approve",
    }),
  );
  yield* held.hold(
    item("failure", "failure", "Nightly job failing", {
      area: "work",
      urgent: true,
      choices: choices("retry", "ignore"),
      recommendation: "retry",
    }),
  );
  yield* held.hold(
    item("output", "output", "Report ready", { recommendation: "read it" }),
  );
  yield* held.hold(
    item("wiki", "wiki-change", "Wiki change to Bun", {
      choices: choices("approve", "reject"),
      recommendation: "approve",
    }),
  );
  yield* held.hold(
    item("asks", "asks-you", "Which zone?", { recommendation: "UTC" }),
  );
  yield* held.hold(
    item("review-request", "asks-you", "Review requested on a pull request", {
      about: { repo: RepoSlug.make("timmo001/upkeep"), number: 12 },
    }),
  );
  // With no choices and no question, so its card has Dismiss
  yield* held.hold(item("spare", "asks-you", spare));
  yield* held.hold(
    item("trial", "output", "Skill copies for 2 repos", {
      choices: choices("approve", "drop"),
      recommendation: "approve",
      about: { subject: pushNowSubject("skills-sync") },
    }),
  );
  yield* held.hold(
    item("landing", "landing", "Land the release", {
      area: "work",
      choices: choices("land", "hold"),
    }),
  );

  // Imported and step-held items that carry no choices: Open and Dismiss, not a text box
  yield* held.hold(
    item("skill", "failure", "Skill change needs you", {
      about: { subject: "skills:plannotator" },
    }),
  );
  yield* held.hold(item("drift", "failure", "Branch drift needs you"));

  const old = yield* held.hold(
    item("old", "decision", "Old question", { choices: choices("a", "b") }),
  );

  yield* held.hold(
    item("new", "decision", "New question", {
      choices: choices("a", "b"),
      supersedes: [old.id],
    }),
  );

  const gone = yield* held.hold(
    item("gone", "decision", "Withdrawn question", {
      choices: choices("a", "b"),
    }),
  );

  yield* held.withdraw({ held: gone.id });

  const pulled = yield* held.hold(
    item("pulled", "decision", "Pulled-back question", {
      choices: choices("a", "b"),
    }),
  );

  yield* held.withdraw({
    held: pulled.id,
    reason: "The branch it asked about was merged",
    session: SessionId.make("ses_stray"),
  });

  yield* sessions.link({
    session: SessionId.make("ses_stray"),
    machine: MachineId.make("worker-a"),
    runner: "headless",
    directory: "/tmp/stray",
    title: "Stray session",
  });

  yield* sessions.link({
    session: SessionId.make(asking),
    machine: MachineId.make("worker-a"),
    runner: "headless",
    directory: "/tmp/demo",
    title: "Asking session",
  });

  // Its coordinator has this one, as the RPC handler would leave it
  const waiting = yield* held.hold(
    Object.assign(
      item("with-coordinator", "permission", withCoordinator, {
        urgent: true,
        about: { session: SessionId.make(asking) },
      }),
    ),
  );

  yield* sql`UPDATE held SET with_coordinator = 'general',
    ask_user_at = '2099-01-01T00:00:00.000Z' WHERE id = ${waiting.id}`;
});

type Act =
  | { readonly answer: string }
  | { readonly hold: number }
  | { readonly withdraw: string }
  | { readonly pass: string }
  | { readonly sent: string };

const byTitle = (title: string) =>
  Effect.flatMap(Held.Service, (held) => held.list({})).pipe(
    Effect.map((all) => all.find((found) => found.title === title)),
  );

const titleOf = Match.type<Act>().pipe(
  Match.when({ answer: Match.string }, (action) => action.answer),
  Match.when({ withdraw: Match.string }, (action) => action.withdraw),
  Match.when({ pass: Match.string }, (action) => action.pass),
  Match.when({ sent: Match.string }, (action) => action.sent),
  Match.orElse(() => ""),
);

const act = (action: Act) =>
  Effect.gen(function* () {
    const held = yield* Held.Service;

    if ("hold" in action)
      return yield* held.hold(
        item(`more-${action.hold}`, "decision", `More ${action.hold}`, {
          choices: choices("a", "b"),
        }),
      );

    const found = yield* byTitle(titleOf(action));

    if (found === undefined) return;

    if ("withdraw" in action) return yield* held.withdraw({ held: found.id });

    // As passing it on leaves it; marking it sent is what tells the page
    if ("pass" in action) {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`UPDATE held SET with_coordinator = NULL, ask_user_at = NULL
        WHERE id = ${found.id}`;

      return yield* held.markSent({
        held: found.id,
        thread: InboxThreadId.make("t_suite"),
        message: InboxMessageId.make("m_suite"),
      });
    }

    if ("sent" in action)
      return yield* held.markSent({
        held: found.id,
        thread: InboxThreadId.make("t_suite"),
        message: InboxMessageId.make("m_suite"),
      });

    const first = found.choices[0];

    return yield* held.answer({
      held: found.id,
      from: "session",
      ...(first === undefined
        ? { text: "from the session" }
        : { choice: first.id }),
    });
  }).pipe(Effect.ignore);

const ServerView = Schema.Struct({
  held: Schema.Array(HeldSchema),
  answered: Schema.Array(HeldSchema),
  sessions: Schema.Array(
    Schema.Struct({ id: Schema.String, coordinator: Schema.String }),
  ),
});

const observe = Effect.gen(function* () {
  const service = yield* Held.Service;
  const held = yield* service.list({});
  const answered = yield* service.list({ states: ["answered"] });
  const sessions = yield* (yield* Sessions.Service).list({});

  return {
    held: Schema.encodeSync(Schema.Array(HeldSchema))(held),
    answered: Schema.encodeSync(Schema.Array(HeldSchema))(answered),
    sessions: sessions.map((session) => ({
      id: session.id,
      coordinator: session.owner.coordinator,
    })),
  };
});

const Split = Schema.Literals(["personal", "work", "all"]);

/** The card of the item picked: every answer it offers. */
const CardSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  chip: Schema.String,
  /** A permission's answers, in its list and as buttons; every other answer goes through the radios. */
  answers: Schema.Array(Schema.String),
  /** The choice ids as radios, the one selected, the one marked Recommended, and the Answer button. */
  radios: Schema.Array(Schema.String),
  selected: Schema.NullOr(Schema.String),
  marked: Schema.NullOr(Schema.String),
  submit: Schema.Boolean,
  /** A card that is always open has no Do it, and nothing to fold. */
  doIt: Schema.Boolean,
  /** The Review button, which an item with something to look at has first. */
  review: Schema.Boolean,
  scopes: Schema.Array(Schema.String),
  denyApart: Schema.Boolean,
  textField: Schema.Boolean,
  dismiss: Schema.Boolean,
  /** Whether it's marked Urgent. */
  urgent: Schema.Boolean,
  busy: Schema.Boolean,
  /** Whether the card says what this sign-in can't do. */
  signInSaid: Schema.Boolean,
  /** The answers that can be pressed. */
  pressable: Schema.Array(Schema.String),
  /** Open on GitHub, offered by an item that points at an issue or pull request. */
  openGitHub: Schema.Boolean,
  sendIdle: Schema.Boolean,
  sendPanel: Schema.Boolean,
  sendFailed: Schema.NullOr(Schema.String),
  sent: Schema.NullOr(Schema.String),
});

const ViewSchema = Schema.Struct({
  present: Schema.Boolean,
  /** Whether the Needs-you column is a drawer, as it is on a phone: the header's right button opens it over the chat. */
  rightDrawer: Schema.Boolean,
  /** Whether the Needs-you drawer stayed open after the last press of a row in it; null before one, skipped when it wasn't a drawer. */
  railPress: Schema.NullOr(Schema.Literals(["yes", "no", "skipped"])),
  split: Schema.NullOr(Schema.String),
  kind: Schema.NullOr(Schema.String),
  count: Schema.NullOr(Schema.Number),
  /** Answer controls (buttons and choice rows) drawn past the edge of the card. */
  overflowing: Schema.Number,
  /** What fills the sheet: both side by side, the list, or the page of the one picked. */
  page: Schema.NullOr(Schema.String),
  /** The one picked, as the sheet says it and the address names it. */
  picked: Schema.NullOr(Schema.String),
  addressed: Schema.NullOr(Schema.String),
  rows: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      chip: Schema.String,
      kind: Schema.String,
      /** Marked as the one picked. */
      current: Schema.Boolean,
      urgent: Schema.Boolean,
      /** The one-press answers on the row: a permission's buttons, or the recommended choice as do-it. */
      quick: Schema.Array(Schema.String),
      /** What the row's "Always allow…" menu holds, in order. */
      menu: Schema.Array(
        Schema.Struct({ value: Schema.String, disabled: Schema.Boolean }),
      ),
    }),
  ),
  detail: Schema.NullOr(CardSchema),
  /** The read-only page of an item asked for that is no longer open: its id and how it says it was settled. */
  closed: Schema.NullOr(
    Schema.Struct({ id: Schema.String, line: Schema.String }),
  ),
  /** The Answered list answers used to add to a card: gone, a toast says it instead. */
  outcomeRows: Schema.Number,
  /** What the last j sent to the open sheet found: how many rows it had, and whether one had the focus after; null before one. */
  jPress: Schema.NullOr(
    Schema.Struct({
      rows: Schema.Number,
      focused: Schema.Boolean,
      /** The key went from inside the page of the one picked, where a letter is typing. */
      fromPage: Schema.Boolean,
    }),
  ),
  /** How many rows the sheet draws, and whether one of them has the focus. */
  cards: Schema.Number,
  cardFocused: Schema.Boolean,
  /** Whether the sheet is open. */
  open: Schema.Boolean,
  /** What the last press of a row found: the row, what was picked after, the page, and the history entries it added; null before one. */
  pickPress: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      picked: Schema.NullOr(Schema.String),
      addressed: Schema.NullOr(Schema.String),
      page: Schema.NullOr(Schema.String),
      pageBefore: Schema.NullOr(Schema.String),
      added: Schema.Number,
    }),
  ),
  /** What the last press of a row's own answer found: the row, what was picked and the page before and after; null before one. */
  quickPress: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      pickedBefore: Schema.NullOr(Schema.String),
      picked: Schema.NullOr(Schema.String),
      pageBefore: Schema.NullOr(Schema.String),
      page: Schema.NullOr(Schema.String),
    }),
  ),
  /** What the last jump to an item (the rail's Open) found: the item, what was picked after, whether the list shows it, and on a narrow screen whether its page took the focus. */
  jumpPress: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      picked: Schema.NullOr(Schema.String),
      shown: Schema.Boolean,
      onCard: Schema.NullOr(Schema.Boolean),
    }),
  ),
  /** What the last press of a card's answer that had the focus left: whether the item has gone from the list, and whether the focus went with it. */
  answerPress: Schema.NullOr(
    Schema.Struct({ gone: Schema.Boolean, lost: Schema.Boolean }),
  ),
  /** What the last press of the chevron back found: the page before and after, whether the row it came from has the focus, and the history entries it left; null before one. */
  backPress: Schema.NullOr(
    Schema.Struct({
      before: Schema.NullOr(Schema.String),
      after: Schema.NullOr(Schema.String),
      from: Schema.String,
      focused: Schema.Boolean,
      sheetOpen: Schema.Boolean,
      addressed: Schema.NullOr(Schema.String),
    }),
  ),
  /** What the last Esc sent into the sheet found: with an area menu open or not, the page it was on, and whether the sheet and the menu were still open after; null before one. */
  escapePress: Schema.NullOr(
    Schema.Struct({
      menu: Schema.Boolean,
      pageBefore: Schema.NullOr(Schema.String),
      sheetOpen: Schema.Boolean,
      menuOpen: Schema.Boolean,
      pageAfter: Schema.NullOr(Schema.String),
    }),
  ),
  /** The page's toasters; the toast is the page's one, kept on the body. */
  toasters: Schema.Number,
  /** What the last Review press from a card found: the sheet each step of Review, Back, Forward and Escape left in the address, and the history entries the Review added; null before one. */
  reviewTrip: Schema.NullOr(
    Schema.Struct({
      added: Schema.Number,
      opened: Schema.NullOr(Schema.String),
      back: Schema.NullOr(Schema.String),
      forward: Schema.NullOr(Schema.String),
      escape: Schema.NullOr(Schema.String),
    }),
  ),
  /** The Needs-you column: what waits on the user for the coordinator shown and elsewhere, and the permission prompts it holds at the top, each with its answers on it. */
  needs: Schema.Struct({
    present: Schema.Boolean,
    count: Schema.NullOr(Schema.Number),
    /** The "+N elsewhere" beside the count; 0 where there is none. */
    elsewhere: Schema.Number,
    countIsBadge: Schema.Boolean,
    all: Schema.Boolean,
    permissions: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        answers: Schema.Array(Schema.String),
        pressable: Schema.Array(Schema.String),
        command: Schema.String,
      }),
    ),
  }),
  /** Whether the Needs-you column is out of sight (collapsed, or a sheet). */
  away: Schema.Boolean,
  /** The session whose own view the address names, and whether the run has been there. */
  session: Schema.NullOr(Schema.String),
  visited: Schema.Boolean,
  /** The chat's line for the permissions a coordinator is answering, empty when there's none. */
  line: Schema.String,
  /** What a permission's list did when the probe used it. */
  probe: Schema.NullOr(
    Schema.Struct({
      first: Schema.String,
      arrowed: Schema.Number,
      picked: Schema.String,
      pressed: Schema.Array(Schema.String),
      next: Schema.String,
      changed: Schema.String,
    }),
  ),
  /** The permission prompts pinned over the chat, the same component as the column's. */
  pinned: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      answers: Schema.Array(Schema.String),
      pressable: Schema.Array(Schema.String),
      command: Schema.String,
    }),
  ),
});

type DriveAct =
  | { readonly kind: "rail-row" }
  | { readonly kind: "key-j" }
  | { readonly kind: "key-escape"; readonly menu: boolean }
  | { readonly kind: "review-trip" }
  | { readonly kind: "pinned"; readonly held: string; readonly answer: string }
  | { readonly kind: "needs"; readonly held: string; readonly answer: string }
  | { readonly kind: "probe"; readonly held: string }
  | { readonly kind: "split"; readonly to: typeof Split.Type }
  | { readonly kind: "row"; readonly held: string }
  | {
      readonly kind: "quick";
      readonly held: string;
      readonly answer: string;
      /** Given from the row's menu, opened this way, instead of its button. */
      readonly via?: "right" | "key" | "hold";
    }
  | { readonly kind: "back" }
  | { readonly kind: "jump"; readonly held: string }
  | { readonly kind: "pick"; readonly held: string; readonly choice: string }
  | { readonly kind: "answer"; readonly held: string; readonly answer: string }
  | { readonly kind: "session"; readonly session: string }
  | { readonly kind: "text"; readonly held: string }
  | { readonly kind: "dismiss"; readonly held: string }
  | {
      readonly kind: "send";
      readonly held: string;
      readonly step: "preview" | "confirm" | "cancel";
    };

type Step = ReturnType<typeof drive<DriveAct, Act>>;

/** A card draws the answers that allow as one list (once, the script's, then the lasting ones in the server's order, an older card's "Allow for" once for each scope), then Deny. */
const onCard = ({ choices }: typeof HeldSchema.Type) => {
  const ids = choices.map((choice) => choice.id);

  const rest = ids.filter(
    (id) => id !== "deny" && id !== scriptChoice && !isLasting(id),
  );

  return [
    ...rest.slice(0, 1),
    ...ids.filter((id) => id === scriptChoice),
    ...rest
      .slice(1)
      .flatMap((id) =>
        id === "allow-for"
          ? ["these-repos", "all-repos", "globally"].map(
              (scope) => `${id}:${scope}`,
            )
          : [id],
      ),
    ...ids.filter(isLasting),
    ...ids.filter((id) => id === "deny"),
  ];
};

/** The choice an answer in a card's list sends. */
const sends = (value: string) => value.split(":")[0] ?? value;

/** The shadow roots to a permission's card: on its page, over the chat, or in Needs you. */
const cardOn = (where: "answer" | "pinned" | "needs", held: string) => {
  const item = `[data-permissions] > li[data-held="${held}"] upkeep-held-card`;

  if (where === "answer")
    return [
      "upkeep-app",
      "upkeep-decisions",
      `[data-detail] upkeep-held-card[data-held="${held}"]`,
    ];

  return where === "pinned"
    ? ["upkeep-app", "upkeep-chat", "upkeep-permissions[pinned]", item]
    : ["upkeep-app", "upkeep-needs", "upkeep-permissions", item];
};

/** A list row draws one menu for the lasting answers, before Deny. */
const onRow = ({ choices }: typeof HeldSchema.Type) => {
  const lasting = choices.some((choice) => isLasting(choice.id));

  return choices
    .map((choice) => choice.id)
    .filter((id) => !isLasting(id))
    .flatMap((id) => (id === "deny" && lasting ? ["always", id] : [id]));
};

const scopes = ["all-repos", "globally", "these-repos"];
const splits: ReadonlyArray<typeof Split.Type> = ["personal", "work", "all"];

const sendButtons = {
  confirm: "[data-send-confirm]",
  cancel: "[data-send-cancel]",
};

/** What each server kind is called on its chip. */
const chips = new Map([
  ["decision", "Decision"],
  ["permission", "Permission"],
  ["review", "Review"],
  ["failure", "Failure"],
  ["output", "Output"],
  ["wiki-change", "Wiki change"],
  ["asks-you", "Asks you"],
  ["landing", "Landing"],
]);

export default sheetTest<DriveAct, Act, typeof ViewSchema.Type>({
  id: "decisions",
  maxSteps: 22,
  sheet: "decisions",
  seed,
  act,
  observe,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const app = document.querySelector("upkeep-app");

      const root =
        app?.shadowRoot?.querySelector("upkeep-decisions")?.shadowRoot;

      const needs = app?.shadowRoot?.querySelector("upkeep-needs")?.shadowRoot;

      const text = (element: Element | null | undefined) =>
        element?.textContent?.trim() ?? null;

      const valueOf = (bar: Element | null | undefined) =>
        [...(bar?.shadowRoot?.querySelectorAll("input") ?? [])].find(
          (input) => input.checked,
        )?.value ?? null;

      const menuValues = (menu: Element | null | undefined) =>
        menu !== null && menu !== undefined && "items" in menu
          ? Array.isArray(menu.items)
            ? menu.items.map((each: { value?: unknown }) => String(each.value))
            : []
          : [];

      const sentLabel = (menu: Element | null | undefined) =>
        menu !== null &&
        menu !== undefined &&
        "items" in menu &&
        Array.isArray(menu.items)
          ? (menu.items.find(
              (each: { value?: unknown }) => each.value === "sent",
            )?.label ?? null)
          : null;

      const isBusy = (li: Element) => {
        const card = li.querySelector("upkeep-held-card");

        return card !== null && "busy" in card && card.busy === true;
      };

      // A permission's answers: those in its list, then its buttons
      const answersOn = (
        card: ShadowRoot | null | undefined,
        pressable: boolean,
      ) => [
        ...[
          ...(card
            ?.querySelector("gw-choice-group[data-allowances]")
            ?.shadowRoot?.querySelectorAll("input") ?? []),
        ].flatMap((each) => (pressable && each.disabled ? [] : [each.value])),
        ...[...(card?.querySelectorAll("[data-answer]") ?? [])].flatMap(
          (each) =>
            pressable && each.hasAttribute("disabled")
              ? []
              : [each.getAttribute("data-answer") ?? ""],
        ),
      ];

      const rows = (list: Element | null | undefined) => {
        const open = [
          ...(list?.shadowRoot?.querySelectorAll(
            "[data-permissions] > li[data-held]",
          ) ?? []),
        ].filter((li) => !isBusy(li));

        return open.map((li) => {
          const card = li.querySelector("upkeep-held-card")?.shadowRoot;

          return {
            id: li.getAttribute("data-held") ?? "",
            answers: answersOn(card, false),
            pressable: answersOn(card, true),
            command: text(card?.querySelector("[data-command]")) ?? "",
          };
        });
      };

      const away = (
        app instanceof HTMLElement
          ? [app.dataset["drawers"], app.dataset["collapsed"]]
          : []
      )
        .join(" ")
        .split(" ")
        .includes("right");

      const count = text(root?.querySelector("[data-count]"));
      const needsCount = text(needs?.querySelector("[data-count]"));

      const sheetRows = [
        ...(root?.querySelectorAll("li.item[data-held]") ?? []),
      ];

      const leaving = sheetRows.filter((li) =>
        li.hasAttribute("data-busy"),
      ).length;

      const idleRows = sheetRows.filter((li) => !li.hasAttribute("data-busy"));

      const kept = document.body.dataset["railKept"];

      // What a press left to read is dropped once the window is resized: the page it found is another's now
      const pending =
        document.body.dataset["pendingWidth"] === String(innerWidth)
          ? JSON.parse(document.body.dataset["pending"] ?? "null")
          : null;

      const sheet = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-decisions");

      const detailHost = root?.querySelector("[data-detail] upkeep-held-card");

      // Read at the first look after a jump, as a later step moves the focus on. The page's Back is beside the card, not on it
      if (pending?.kind === "jump" && pending.onCard === undefined) {
        pending.onCard =
          sheet?.hasAttribute("data-narrow") === true
            ? detailHost != null && root?.activeElement === detailHost
            : null;
        document.body.dataset["pending"] = JSON.stringify(pending);
      }

      const detail = (() => {
        const host = detailHost;
        const card = host?.shadowRoot;

        if (host == null || card == null) return null;

        // The card's menu has its items once it is asked for them, without opening
        const more = card.querySelector("[data-more]");

        const menu =
          more === null ? null : card.querySelector("gw-context-menu");

        menu?.dispatchEvent(
          new CustomEvent("open", { detail: { target: menu } }),
        );

        const radios = [
          ...(card
            .querySelector("gw-choice-group[data-choices]")
            ?.shadowRoot?.querySelectorAll("input") ?? []),
        ];

        return {
          id: host.getAttribute("data-held") ?? "",
          title: text(card.querySelector("[data-title]")) ?? "",
          chip: text(card.querySelector(".kind")) ?? "",
          answers: answersOn(card, false),
          doIt: card.querySelector("[data-do-it]") != null,
          radios: radios.map((each) => each.value),
          selected: radios.find((each) => each.checked)?.value ?? null,
          marked:
            radios.find(
              (each) =>
                each.closest(".choice")?.querySelector("[part=recommended]") !=
                null,
            )?.value ?? null,
          submit: card.querySelector("[data-answer-submit]") != null,
          review: card.querySelector('[data-open="review"]') != null,
          scopes: answersOn(card, false)
            .filter((each) => each.startsWith("allow-for:"))
            .map((each) => each.slice("allow-for:".length))
            .toSorted(),
          denyApart:
            card
              .querySelector('[data-answer="deny"]')
              ?.classList.contains("apart") ?? false,
          textField: card.querySelector("[data-text-for]") != null,
          dismiss: card.querySelector("[data-dismiss]") != null,
          urgent: host.hasAttribute("data-urgent"),
          busy: "busy" in host && host.busy === true,
          signInSaid: card.querySelector("[data-sign-in]") !== null,
          pressable: answersOn(card, true),
          openGitHub: card.querySelector('[data-open="github"]') != null,
          sendIdle: menuValues(menu).includes("send"),
          sendPanel: card.querySelector("[data-send-panel]") != null,
          sendFailed: text(card.querySelector("[data-send-failed]")),
          sent: sentLabel(menu) ?? null,
        };
      })();

      return {
        present: root != null,
        rightDrawer:
          app?.shadowRoot?.querySelector("gw-sheet[data-drawer=right]") != null,
        railPress:
          kept === undefined
            ? null
            : kept === "yes" || kept === "no"
              ? kept
              : "skipped",
        split:
          root?.querySelector("[data-area-menu]")?.getAttribute("data-split") ??
          null,
        kind: valueOf(root?.querySelector("[data-kind-bar]")),
        count: count === null ? null : Number(count) - leaving,
        overflowing: (() => {
          const edge = detailHost?.getBoundingClientRect().right ?? 0;

          return [
            ...(detailHost?.shadowRoot?.querySelectorAll(
              "[data-answer], [data-answer-submit]",
            ) ?? []),
            ...[
              ...(detailHost?.shadowRoot?.querySelectorAll("gw-choice-group") ??
                []),
            ].flatMap((list) => [
              ...(list.shadowRoot?.querySelectorAll(".choice") ?? []),
            ]),
          ].filter(
            (each) =>
              (
                each.shadowRoot?.querySelector("[part=button]") ?? each
              ).getBoundingClientRect().right >
              edge + 1,
          ).length;
        })(),
        page:
          sheet instanceof HTMLElement ? (sheet.dataset["page"] ?? null) : null,
        picked:
          root
            ?.querySelector("li.item[aria-current=true]")
            ?.getAttribute("data-held") ?? null,
        addressed: new URL(location.href).searchParams.get("held"),
        rows: idleRows.map((li) => ({
          id: li.getAttribute("data-held") ?? "",
          title: text(li.querySelector("[data-title]")) ?? "",
          chip: text(li.querySelector("gw-chip")) ?? "",
          kind: li.getAttribute("data-kind") ?? "",
          current: li.getAttribute("aria-current") === "true",
          urgent: li.hasAttribute("data-urgent"),
          menu: (() => {
            const menu = li.querySelector(
              ".quick gw-menu-button[data-answer=always]",
            );

            return menu !== null && "items" in menu && Array.isArray(menu.items)
              ? menu.items.map(
                  (each: { value?: unknown; disabled?: unknown }) => ({
                    value: String(each.value),
                    disabled: each.disabled === true,
                  }),
                )
              : [];
          })(),
          quick: [
            ...li.querySelectorAll(".quick [data-answer], .quick [data-do-it]"),
          ].map((each) =>
            each.hasAttribute("data-do-it")
              ? "do-it"
              : (each.getAttribute("data-answer") ?? ""),
          ),
        })),
        detail,
        closed: (() => {
          const page = root?.querySelector("[data-detail] [data-closed]");

          return page == null
            ? null
            : {
                id: page.getAttribute("data-closed") ?? "",
                line: text(page.querySelector("[data-closed-line]")) ?? "",
              };
        })(),
        outcomeRows:
          root?.querySelectorAll("[data-outcome], [data-answered]").length ?? 0,
        jPress:
          pending?.kind === "key-j"
            ? {
                rows: pending.rows,
                fromPage: pending.fromPage,
                focused:
                  root?.activeElement?.matches("li.item[data-held]") === true ||
                  root?.activeElement?.closest("[data-detail]") != null,
              }
            : null,
        cards: sheetRows.length,
        cardFocused:
          root?.activeElement?.matches("li.item[data-held]") === true ||
          root?.activeElement?.closest("[data-detail]") != null,
        open: sheet?.closest("gw-sheet")?.open === true,
        pickPress:
          pending?.kind === "row"
            ? {
                id: pending.id,
                picked:
                  root
                    ?.querySelector("li.item[aria-current=true]")
                    ?.getAttribute("data-held") ?? null,
                addressed: new URL(location.href).searchParams.get("held"),
                page:
                  sheet instanceof HTMLElement
                    ? (sheet.dataset["page"] ?? null)
                    : null,
                pageBefore: pending.pageBefore,
                added: history.length - pending.historyBefore,
              }
            : null,
        quickPress:
          pending?.kind === "quick"
            ? {
                id: pending.id,
                pickedBefore: pending.pickedBefore,
                picked:
                  root
                    ?.querySelector("li.item[aria-current=true]")
                    ?.getAttribute("data-held") ?? null,
                pageBefore: pending.pageBefore,
                page:
                  sheet instanceof HTMLElement
                    ? (sheet.dataset["page"] ?? null)
                    : null,
              }
            : null,
        jumpPress:
          pending?.kind === "jump"
            ? {
                id: pending.id,
                picked: pending.picked,
                shown: pending.shown,
                onCard: pending.onCard,
              }
            : null,
        answerPress:
          pending?.kind === "answered"
            ? {
                gone:
                  root?.querySelector(`li[data-held="${pending.id}"]`) == null,
                lost: document.activeElement === document.body,
              }
            : null,
        backPress:
          pending?.kind === "back"
            ? {
                before: pending.before,
                after:
                  sheet instanceof HTMLElement
                    ? (sheet.dataset["page"] ?? null)
                    : null,
                from: pending.from,
                focused: (() => {
                  const row = root?.querySelector(
                    `li[data-held="${pending.from}"]`,
                  );

                  return row == null || root?.activeElement === row;
                })(),
                sheetOpen: sheet?.closest("gw-sheet")?.open === true,
                addressed: new URL(location.href).searchParams.get("held"),
              }
            : null,
        escapePress:
          pending?.kind === "escape"
            ? {
                menu: pending.menu,
                pageBefore: pending.pageBefore,
                pageAfter:
                  sheet instanceof HTMLElement
                    ? (sheet.dataset["page"] ?? null)
                    : null,
                sheetOpen: sheet?.closest("gw-sheet")?.open === true,
                menuOpen:
                  root
                    ?.querySelector("[data-area-menu]")
                    ?.shadowRoot?.querySelector(":popover-open") != null,
              }
            : null,
        reviewTrip: JSON.parse(document.body.dataset["reviewTrip"] ?? "null"),
        toasters: document.querySelectorAll("gw-toaster").length,
        needs: {
          present: needs != null,
          count: needsCount === null ? null : Number(needsCount),
          elsewhere: Number(
            /\d+/.exec(
              text(needs?.querySelector("[data-elsewhere]")) ?? "",
            )?.[0] ?? 0,
          ),
          countIsBadge:
            needs?.querySelector("[data-count]")?.localName === "gw-badge",
          all: needs?.querySelector('[data-show-all="decisions"]') != null,
          permissions: rows(needs?.querySelector("upkeep-permissions")),
        },
        away,
        session: new URL(location.href).searchParams.get("session"),
        visited: sessionStorage.getItem("tear.visited") !== null,
        probe: JSON.parse(document.body.dataset["probe"] ?? "null"),
        pinned: rows(
          app?.shadowRoot
            ?.querySelector("upkeep-chat")
            ?.shadowRoot?.querySelector("upkeep-permissions[pinned]"),
        ),
        line:
          app?.shadowRoot
            ?.querySelector("upkeep-chat")
            ?.shadowRoot?.querySelector("upkeep-permissions")
            ?.shadowRoot?.querySelector("[data-answering]")
            ?.textContent?.trim() ?? "",
      };
    }),
  drive: async (page, action) => {
    const press = (selector: string, held: string) =>
      page.evaluate(
        ({ selector, held }) => {
          const card = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector(
              `[data-detail] upkeep-held-card[data-held="${held}"]`,
            )?.shadowRoot;

          const target = card?.querySelector(selector);

          if (
            target instanceof HTMLElement &&
            !target.hasAttribute("disabled")
          ) {
            // A person's press leaves the focus on the button
            target.focus();

            if (
              card?.activeElement === target &&
              document.body.dataset["pending"] === undefined
            )
              document.body.dataset["pending"] = JSON.stringify({
                kind: "answered",
                id: held,
              });

            target.click();
          }
        },
        { selector, held },
      );

    // Menus take a picked item as a `select` event, as Groundwork's menu sends it. A card's menu gets its items as it opens, so it is asked for them first
    const choose = (selector: string, held: string, value: string) =>
      page.evaluate(
        ({ selector, held, value }) => {
          const card = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector(
              `[data-detail] upkeep-held-card[data-held="${held}"]`,
            )?.shadowRoot;

          const menu = card?.querySelector(selector);

          menu?.dispatchEvent(
            new CustomEvent("open", { detail: { target: menu } }),
          );
          menu?.dispatchEvent(new CustomEvent("select", { detail: { value } }));
        },
        { selector, held, value },
      );

    // A card's answer is a button, or a choice in its list, which sends as it's pressed. On its page, the press is noted as answering the item
    const pressAnswer = (
      path: ReadonlyArray<string>,
      answer: string,
      answered: string | null = null,
    ) =>
      page.evaluate(
        ({ path, answer, answered }) => {
          let root: ShadowRoot | Document | null | undefined = document;

          for (const step of path) root = root?.querySelector(step)?.shadowRoot;

          const target =
            root?.querySelector(`[data-answer="${answer}"]`) ??
            [
              ...(root
                ?.querySelector("gw-choice-group[data-allowances]")
                ?.shadowRoot?.querySelectorAll("input") ?? []),
            ].find((each) => each.value === answer);

          if (
            !(target instanceof HTMLElement) ||
            target.hasAttribute("disabled")
          )
            return;

          if (answered !== null) {
            // A person's press leaves the focus on what was pressed
            target.focus();

            const within = target.getRootNode();

            if (
              within instanceof ShadowRoot &&
              within.activeElement === target &&
              document.body.dataset["pending"] === undefined
            )
              document.body.dataset["pending"] = JSON.stringify({
                kind: "answered",
                id: answered,
              });
          }

          target.click();
        },
        { path, answer, answered },
      );

    // What the last press left to read applies to the next look only
    await page.evaluate(() => {
      delete document.body.dataset["pending"];
      document.body.dataset["pendingWidth"] = String(innerWidth);
    });

    switch (action.kind) {
      case "session":
        // As a link to the session does: the sheet goes and its own view is there
        return page.evaluate((session) => {
          const url = new URL(location.href);

          url.search = `?session=${session}`;
          history.pushState(history.state, "", url);
          dispatchEvent(
            new PopStateEvent("popstate", { state: history.state }),
          );
          sessionStorage.setItem("tear.visited", "yes");
        }, action.session);
      case "key-j":
        return page.evaluate(() => {
          const root = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")?.shadowRoot;

          const rows = root?.querySelectorAll("li.item[data-held]").length ?? 0;

          // The key goes where the focus is, as a person's would
          let target: Element | null = document.activeElement;

          while (target?.shadowRoot?.activeElement)
            target = target.shadowRoot.activeElement;

          const fromPage =
            root?.activeElement?.closest("[data-detail]") != null;

          (target ?? document.body).dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "j",
              bubbles: true,
              composed: true,
              cancelable: true,
            }),
          );

          // What it found is read by the next look, once the page has settled
          document.body.dataset["pending"] = JSON.stringify({
            kind: "key-j",
            rows,
            fromPage,
          });
        });
      case "review-trip":
        return (async () => {
          const read = () =>
            page.evaluate(async () => {
              await new Promise((done) => setTimeout(done, 100));

              return {
                sheet: new URL(location.href).searchParams.get("sheet"),
                length: history.length,
              };
            });

          const before = await read();

          // A card's Review button, pressed with the Decisions sheet open
          const pressed = await page.evaluate(() => {
            delete document.body.dataset["reviewTrip"];

            const app = document.querySelector("upkeep-app")?.shadowRoot;
            const decisions = app?.querySelector("upkeep-decisions");

            if (
              new URL(location.href).searchParams.get("sheet") !==
                "decisions" ||
              decisions?.closest("gw-sheet")?.open !== true
            )
              return false;

            const button = decisions.shadowRoot
              ?.querySelector("[data-detail] upkeep-held-card")
              ?.shadowRoot?.querySelector('[data-open="review"]');

            if (!(button instanceof HTMLElement)) return false;

            button.click();

            return true;
          });

          if (!pressed) return;

          const opened = await read();

          await page.evaluate(() => history.back());

          const back = await read();

          await page.evaluate(() => history.forward());

          const forward = await read();

          await page.keyboard.press("Escape");

          const escape = await read();

          await page.evaluate(
            (trip) => {
              document.body.dataset["reviewTrip"] = JSON.stringify(trip);
            },
            {
              added: opened.length - before.length,
              opened: opened.sheet,
              back: back.sheet,
              forward: forward.sheet,
              escape: escape.sheet,
            },
          );
        })();
      case "key-escape":
        return page.evaluate(async (menu) => {
          const sheet = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions");

          const root = sheet?.shadowRoot;

          const trigger = root
            ?.querySelector("[data-area-menu]")
            ?.shadowRoot?.querySelector("button");

          // A menu behind the page of the one picked can't be opened
          if (menu && trigger?.getClientRects().length === 0) return;

          if (menu) trigger?.click();

          // The key goes where the focus is, as a person's would
          let target: Element | null = document.activeElement;

          while (target?.shadowRoot?.activeElement)
            target = target.shadowRoot.activeElement;

          if (!menu && sheet?.matches(":focus-within") !== true) return;

          const pageBefore =
            sheet instanceof HTMLElement
              ? (sheet.dataset["page"] ?? null)
              : null;

          (menu ? trigger : target)?.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Escape",
              bubbles: true,
              composed: true,
              cancelable: true,
            }),
          );

          // Going back from a page is a step in history, which lands a moment later: the next look reads where it went
          document.body.dataset["pending"] = JSON.stringify({
            kind: "escape",
            menu,
            pageBefore,
          });
        }, action.menu);
      case "row":
        return page.evaluate((held) => {
          const sheet = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions");

          const row = sheet?.shadowRoot?.querySelector(
            `li[data-held="${held}"]`,
          );

          if (!(row instanceof HTMLElement) || !(sheet instanceof HTMLElement))
            return;

          document.body.dataset["pending"] = JSON.stringify({
            kind: "row",
            id: held,
            pageBefore: sheet.dataset["page"] ?? null,
            historyBefore: history.length,
          });

          row.click();
        }, action.held);
      case "quick": {
        const ready = await page.evaluate(
          ({ held, answer, via }) => {
            const sheet = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-decisions");

            const root = sheet?.shadowRoot;

            const target = root?.querySelector(
              answer === "do-it"
                ? `li[data-held="${held}"] .quick [data-do-it]`
                : `li[data-held="${held}"] .quick [data-answer="${answer}"]`,
            );

            if (
              !(target instanceof HTMLElement) ||
              !(sheet instanceof HTMLElement) ||
              target.hasAttribute("disabled")
            )
              return false;

            document.body.dataset["pending"] = JSON.stringify({
              kind: "quick",
              id: held,
              pickedBefore:
                root
                  ?.querySelector("li.item[aria-current=true]")
                  ?.getAttribute("data-held") ?? null,
              pageBefore: sheet.dataset["page"] ?? null,
            });

            if (via === undefined) target.click();

            return true;
          },
          { held: action.held, answer: action.answer, via: action.via },
        );

        const { via } = action;

        if (ready !== true || via === undefined) return;

        const row = page.locator(
          `upkeep-decisions li[data-held="${action.held}"]`,
        );

        await openRowMenu(row, via);

        return row.evaluate((element, answer) => {
          const menu = element.closest("gw-context-menu");

          const item = [
            ...(menu?.shadowRoot?.querySelectorAll("[role=menuitem]") ?? []),
          ].find((each) =>
            answer === "do-it"
              ? each.textContent?.includes("Recommended")
              : each.getAttribute("value") === `answer:${answer}`,
          );

          if (!(item instanceof HTMLElement))
            throw new Error("a-rows-menu-has-the-answers-its-buttons-give");

          item.click();
        }, action.answer);
      }

      case "back":
        return page.evaluate(() => {
          const sheet = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions");

          const back = sheet?.shadowRoot?.querySelector("[data-back]");

          if (!(back instanceof HTMLElement) || !(sheet instanceof HTMLElement))
            return;

          document.body.dataset["pending"] = JSON.stringify({
            kind: "back",
            before: sheet.dataset["page"] ?? null,
            from: sheet.dataset["selected"] ?? "",
          });

          back.click();
        });
      case "jump":
        return page.evaluate(async (held) => {
          const app = document.querySelector("upkeep-app");

          if (!(app instanceof HTMLElement) || !("go" in app)) return;

          if (!(app.go instanceof Function)) return;

          app.go({ area: "decisions", params: { held } });

          // Read as the jump settles: a later step (the sheet closing on a phone) undoes the pick
          for (let settle = 0; settle < 6; settle++) {
            await Promise.resolve();

            const open = app.shadowRoot?.querySelector("upkeep-decisions");

            if (open instanceof HTMLElement && "updateComplete" in open)
              await open.updateComplete;
          }

          const open = app.shadowRoot?.querySelector("upkeep-decisions");
          const root = open?.shadowRoot;

          const picked =
            root
              ?.querySelector("li.item[aria-current=true]")
              ?.getAttribute("data-held") ?? null;

          const shown = root?.querySelector(`li[data-held="${held}"]`) != null;

          document.body.dataset["pending"] = JSON.stringify({
            kind: "jump",
            id: held,
            picked,
            shown,
          });
        }, action.held);
      case "split":
        return page.evaluate((to) => {
          document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector("[data-area-menu]")
            ?.dispatchEvent(
              new CustomEvent("select", { detail: { value: `area:${to}` } }),
            );
        }, action.to);
      case "rail-row":
        return page.evaluate(() => {
          document.body.dataset["railKept"] = "skipped";

          const app = document.querySelector("upkeep-app");

          if (!(app instanceof HTMLElement)) return;

          const button = app.shadowRoot
            ?.querySelector("upkeep-header")
            ?.shadowRoot?.querySelector("gw-button[data-drawer=right]");

          const sheet = app.shadowRoot?.querySelector(
            "gw-sheet[data-drawer=right]",
          );

          if (!(button instanceof HTMLElement) || !sheet) return;

          if (app.dataset["drawer"] !== "right") button.click();

          const head = app.shadowRoot
            ?.querySelector("upkeep-needs")
            ?.shadowRoot?.querySelector("gw-expansion[data-commits]")
            ?.shadowRoot?.querySelector("summary");

          if (!(head instanceof HTMLElement)) return;

          // A fold's toggle must not close the drawer's sheet, which takes only its own toggle
          sheet.addEventListener("close", () => {
            document.body.dataset["railKept"] = "no";
          });

          document.body.dataset["railKept"] = "yes";
          head.click();
        });
      case "pick":
        await page.evaluate(
          ({ held, choice }) => {
            const radios = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-decisions")
              ?.shadowRoot?.querySelector(
                `[data-detail] upkeep-held-card[data-held="${held}"]`,
              )
              ?.shadowRoot?.querySelector("gw-choice-group[data-choices]")
              ?.shadowRoot?.querySelectorAll("input");

            [...(radios ?? [])].find((each) => each.value === choice)?.click();
          },
          { held: action.held, choice: action.choice },
        );

        return press("[data-answer-submit]", action.held);
      case "answer":
        return pressAnswer(
          cardOn("answer", action.held),
          action.answer,
          action.held,
        );
      case "probe":
        // The seeded sign-in can't give a lasting answer, so one that can is stood in, and each answer is stopped before it's sent
        return page.evaluate(async (held) => {
          const host = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector("[data-detail]")
            ?.querySelector("upkeep-held-card");

          const card = host?.shadowRoot;
          const entry = host?.entry;

          if (
            host?.getAttribute("data-held") !== held ||
            card == null ||
            entry?._tag !== "Held"
          )
            return;

          const was = Object.getOwnPropertyDescriptor(host, "held")?.value;
          const sent: Array<string> = [];

          // The page listens on the card too, so this goes first and keeps the answer from it
          const listen = (event: Event) => {
            event.stopImmediatePropagation();

            if (event instanceof CustomEvent) sent.push(event.detail.choice);
          };

          // Frames are held while an act runs, so this waits on the elements, not on one
          const redraw = async () => {
            await host.updateComplete;

            const list = card.querySelector("gw-choice-group");

            if (list !== null && "updateComplete" in list)
              await list.updateComplete;
          };

          const show = (id: string, denied: string) =>
            Object.assign(host, {
              entry: Object.assign({}, entry, {
                item: Object.assign({}, entry.item, {
                  id,
                  choices: entry.item.choices.map((choice) =>
                    choice.id === "deny"
                      ? Object.assign({}, choice, { label: denied })
                      : choice,
                  ),
                }),
              }),
            });

          const radios = () => [
            ...(card
              .querySelector("gw-choice-group")
              ?.shadowRoot?.querySelectorAll("input") ?? []),
          ];

          const checked = () =>
            radios().find((each) => each.checked)?.value ?? "";

          // The widest lasting answer is the last one
          const lasting = () => radios().at(-1);

          const key = (type: "keydown" | "keyup", name: string) =>
            lasting()?.dispatchEvent(
              new KeyboardEvent(type, {
                key: name,
                bubbles: true,
                composed: true,
              }),
            );

          Object.assign(host, {
            held: { value: { signIn: { name: "probe", approves: true } } },
            entry: Object.assign({}, entry),
          });
          host.addEventListener("answer", listen, true);
          await redraw();

          const first = checked();

          // A browser clicks the radio an arrow moves to, between the key's two events
          key("keydown", "ArrowUp");
          lasting()?.click();
          key("keyup", "ArrowUp");
          await redraw();

          const arrowed = sent.length;
          const picked = checked();

          // Enter sends what the arrows reached, and a press sends at once
          key("keydown", "Enter");
          lasting()?.click();
          await redraw();

          const pressed = [...sent];

          // Another request on the same card, then the same one with other choices
          show(`${entry.item.id}_next`, "Deny");
          await redraw();

          const next = checked();

          lasting()?.click();
          await redraw();
          show(`${entry.item.id}_next`, "Refuse");
          await redraw();

          const changed = checked();

          host.removeEventListener("answer", listen, true);
          Object.assign(host, { held: was, entry });
          await redraw();

          document.body.dataset["probe"] = JSON.stringify({
            first,
            arrowed,
            picked,
            pressed,
            next,
            changed,
          });
        }, action.held);
      case "text":
        await page.evaluate((held) => {
          const field = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-decisions")
            ?.shadowRoot?.querySelector(
              `[data-detail] upkeep-held-card[data-held="${held}"]`,
            )
            ?.shadowRoot?.querySelector(`[data-text-for="${held}"]`);

          if (field instanceof HTMLElement) {
            Object.assign(field, { value: "from the dashboard" });
            field.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }, action.held);

        return press("[data-answer-submit]", action.held);
      case "dismiss":
        return press("[data-dismiss]", action.held);
      case "send":
        return action.step === "preview"
          ? choose("gw-context-menu", action.held, "send")
          : press(sendButtons[action.step], action.held);
      case "pinned":
      case "needs":
        return pressAnswer(cardOn(action.kind, action.held), action.answer);
    }
  },
  choices: (w, _snap, view) => {
    const server = serverView(w, ServerView);

    // Every run first goes through what a random walk would rarely reach. A
    // coordinator's request is a line in its session's own view on a phone,
    // with no card anywhere, and is then passed on
    const theirs = server.held.find(
      (held) => held.state === "open" && held.withCoordinator !== undefined,
    );

    if (theirs !== undefined) {
      if (!view.visited)
        return [
          view.rightDrawer
            ? step(drive<DriveAct, Act>({ kind: "session", session: asking }))
            : step({ page: { kind: "resize", to: "phone" } }),
        ];

      if (view.rightDrawer)
        return [step({ page: { kind: "resize", to: "wide" } })];

      return [step({ server: { pass: theirs.title } })];
    }

    // The old card is looked at before anything else, so every run sees what it offers this sign-in, then it's answered for it.
    // At the width the page opened at: a jump on a phone opens the card as a page
    const old = server.held.find(
      (held) => held.title === oldCard && held.state === "open",
    );

    if (old !== undefined)
      return [
        view.detail?.id === old.id
          ? step<DriveAct, Act>({ server: { answer: oldCard } })
          : step(drive<DriveAct, Act>({ kind: "jump", held: old.id })),
      ];

    // So every run takes one card back, which must never be recorded as an answer
    const dismissed = server.held.find(
      (held) => held.title === spare && held.state === "open",
    );

    if (dismissed !== undefined)
      return [
        view.detail?.id === dismissed.id
          ? step(drive<DriveAct, Act>({ kind: "dismiss", held: dismissed.id }))
          : step(drive<DriveAct, Act>({ kind: "jump", held: dismissed.id })),
      ];

    // And answers the wiki change from its card, which must never send Approve
    const wiki = server.held.find(
      (held) => held.kind === "wiki-change" && held.state === "open",
    );

    if (wiki !== undefined)
      return [
        view.detail?.id === wiki.id
          ? step(
              drive<DriveAct, Act>({
                kind: "pick",
                held: wiki.id,
                choice: "reject",
              }),
            )
          : step(drive<DriveAct, Act>({ kind: "jump", held: wiki.id })),
      ];

    // Once the page can be a phone, a run's next step presses a fold in the Needs-you drawer, which only a phone has
    if (view.railPress === null)
      return [
        view.rightDrawer
          ? step(drive<DriveAct, Act>({ kind: "rail-row" }))
          : step({ page: { kind: "resize", to: "phone" } }),
      ];

    // And uses a permission's list of lasting answers, without sending any of them
    const listed = server.held.find(
      (held) =>
        held.state === "open" &&
        held.kind === "permission" &&
        held.choices.some((choice) => isLasting(choice.id)),
    );

    if (view.probe === null && listed !== undefined)
      return [
        view.detail?.id === listed.id
          ? step(drive<DriveAct, Act>({ kind: "probe", held: listed.id }))
          : step(drive<DriveAct, Act>({ kind: "jump", held: listed.id })),
      ];

    const out: Array<ReturnType<typeof step<DriveAct, Act>>> = [
      step({ page: { kind: "resize", to: "wide" } }),
      step({ page: { kind: "resize", to: "narrow" } }),
      step({ page: { kind: "resize", to: "phone" } }),
      step({ page: { kind: "open", sheet: "decisions" } }),
      step({ page: { kind: "close" } }),
      step({ server: { hold: 1 } }),
      step({ server: { hold: 2 } }),
      ...server.held
        .filter((held) => held.state === "open")
        .flatMap((held) => [
          step<DriveAct, Act>({ server: { answer: held.title } }),
          step<DriveAct, Act>({ server: { withdraw: held.title } }),
          step<DriveAct, Act>({ server: { sent: held.title } }),
        ]),
    ];

    if (!view.present) return out;

    if (view.rows.length > 0)
      out.push(step(drive<DriveAct, Act>({ kind: "key-j" })));

    for (const row of view.rows)
      out.push(step(drive<DriveAct, Act>({ kind: "row", held: row.id })));

    for (const row of view.rows)
      out.push(
        ...row.quick
          .filter((answer) => answer !== "allow-for" && answer !== "always")
          .flatMap((answer) =>
            ([undefined, "right", "key", "hold"] as const).map((via) => {
              const quick = { kind: "quick", held: row.id, answer } as const;

              return step(
                drive<DriveAct, Act>(
                  via === undefined ? quick : { ...quick, via },
                ),
              );
            }),
          ),
      );

    for (const held of server.held.filter((each) => each.state === "open"))
      out.push(step(drive<DriveAct, Act>({ kind: "jump", held: held.id })));

    // A jump to one no longer open, as the Log's Open the decision does
    for (const held of server.held.filter((each) => each.state !== "open"))
      out.push(step(drive<DriveAct, Act>({ kind: "jump", held: held.id })));

    if (view.page === "detail")
      out.push(step(drive<DriveAct, Act>({ kind: "back" })));

    if (view.detail?.review === true)
      out.push(step(drive<DriveAct, Act>({ kind: "review-trip" })));

    out.push(
      step(drive<DriveAct, Act>({ kind: "key-escape", menu: true })),
      step(drive<DriveAct, Act>({ kind: "key-escape", menu: false })),
    );

    for (const card of view.needs.permissions)
      out.push(
        ...card.answers.map((answer) =>
          step(drive<DriveAct, Act>({ kind: "needs", held: card.id, answer })),
        ),
      );

    for (const card of view.pinned)
      out.push(
        ...card.answers.map((answer) =>
          step(drive<DriveAct, Act>({ kind: "pinned", held: card.id, answer })),
        ),
      );

    out.push(
      ...splits.map((to) => step(drive<DriveAct, Act>({ kind: "split", to }))),
    );

    const detail = view.detail;

    if (detail !== null) {
      const row = {
        ...detail,
        kind: view.rows.find((each) => each.id === detail.id)?.kind ?? "",
      };

      // A permission's answers are always there; the rest answer through a picked choice
      out.push(
        ...row.answers.map((answer) =>
          step(drive<DriveAct, Act>({ kind: "answer", held: row.id, answer })),
        ),
        ...row.radios.map((choice) =>
          step(drive<DriveAct, Act>({ kind: "pick", held: row.id, choice })),
        ),
      );

      if (row.textField)
        out.push(step(drive<DriveAct, Act>({ kind: "text", held: row.id })));

      if (row.dismiss)
        out.push(step(drive<DriveAct, Act>({ kind: "dismiss", held: row.id })));

      if (row.sendIdle)
        out.push(
          step(
            drive<DriveAct, Act>({
              kind: "send",
              held: row.id,
              step: "preview",
            }),
          ),
        );

      if (row.sendPanel || row.sendFailed !== null)
        out.push(
          step(
            drive<DriveAct, Act>({
              kind: "send",
              held: row.id,
              step: "confirm",
            }),
          ),
          step(
            drive<DriveAct, Act>({
              kind: "send",
              held: row.id,
              step: "cancel",
            }),
          ),
        );
    }

    return out;
  },
  check: (w, snap, view) => {
    const server = serverView(w, ServerView);

    const stateOf = new Map<string, (typeof server.held)[number]>(
      server.held.map((held) => [held.id, held]),
    );

    // Pressing a fold in the Needs-you drawer opens it, and never closes the drawer
    expect(
      view.railPress !== "no",
      "pressing-a-rail-fold-keeps-the-drawer",
    ).toEqual(true);

    // Whatever was pressed on a card, the dashboard never approved a wiki change: its Approve is in the Review sheet
    for (const held of server.answered)
      expect(
        held.kind === "wiki-change" &&
          held.answer?.from === "dashboard" &&
          held.answer.choice === "approve",
        "a-wiki-change-is-never-approved-from-a-card",
      ).toEqual(false);

    // A coordinator's request has no card to be seen anywhere: its session's
    // own view says so in a line
    const theirs = server.held.find(
      (held) => held.state === "open" && held.withCoordinator !== undefined,
    );

    if (theirs !== undefined) {
      expect(
        [...view.rows, ...view.needs.permissions, ...view.pinned].some(
          (card) => card.id === theirs.id,
        ) || view.detail?.id === theirs.id,
        "no-card-while-a-coordinator-has-it",
      ).toEqual(false);

      if (view.session === asking && view.rightDrawer)
        expect(
          view.line,
          "a-session's-view-says-its-coordinator-is-answering",
        ).toEqual("General is answering a permission");
    }

    if (!view.present) return;

    // Dismiss takes an item back, so no item was ever "answered" with the word Dismissed (release-17: 3g)
    for (const held of server.answered)
      expect(
        held.state === "answered" && held.answer?.text === "Dismissed",
        "dismiss-withdraws-it-is-no-answer",
      ).toEqual(false);

    // The Needs-you column holds every open permission, with its answers on it
    for (const card of [...view.needs.permissions, ...view.pinned]) {
      const found = stateOf.get(card.id);

      expect(found?.state, "needs-never-shows-a-closed-permission").toEqual(
        "open",
      );

      if (found === undefined) continue;

      expect(card.answers, "needs-offers-the-server's-answers").toEqual(
        onCard(found),
      );
    }

    if (view.probe !== null) {
      const probe = view.probe;

      expect(
        probe.first,
        "a-permission's-list-starts-with-nothing-picked",
      ).toEqual("");
      expect(probe.arrowed, "arrows-through-the-list-send-nothing").toEqual(0);
      expect(probe.picked === "", "arrows-move-through-the-list").toEqual(
        false,
      );
      expect(probe.pressed, "enter-and-a-press-each-send-at-once").toEqual([
        sends(probe.picked),
        sends(probe.picked),
      ]);
      expect(
        [probe.next, probe.changed],
        "another-request-or-changed-choices-have-nothing-picked",
      ).toEqual(["", ""]);
    }

    for (const row of view.rows)
      expect(
        row.chip,
        "a-chip-says-what-the-item-is-not-the-server's-kind-it-was-held-as",
      ).toEqual(
        row.title.startsWith("Skill change") ||
          isSkillsSubject(stateOf.get(row.id)?.about.subject)
          ? "Skill change"
          : (chips.get(row.kind) ?? row.chip),
      );

    // Urgent is for the user's own: not while a coordinator has it
    const urgent = (id: string) => {
      const found = stateOf.get(id);

      return found?.urgent === true && found.withCoordinator === undefined;
    };

    for (const row of view.rows)
      expect(row.urgent, "urgent-is-marked-once-its-the-user's").toEqual(
        urgent(row.id),
      );

    if (view.detail !== null && stateOf.has(view.detail.id))
      expect(view.detail.urgent, "the-card's-urgent-mark-too").toEqual(
        urgent(view.detail.id),
      );

    for (const held of server.held) {
      const wanted = offers.get(held.title);

      if (wanted !== undefined)
        expect(
          held.choices.map((choice) => choice.id),
          "the-seeded-cards-offer-what-they're-for",
        ).toEqual(wanted);
    }

    // The seeded sign-in isn't known to be the user's: it can't press a lasting answer, an older card's included, and can press the others
    const lasting = (id: string) =>
      isLasting(id) || replyFor(sends(id)) === "always";

    const pressable = (answers: ReadonlyArray<string>) =>
      answers.filter((id) => !lasting(id));

    for (const card of [...view.needs.permissions, ...view.pinned])
      expect(card.pressable, "a-lasting-answer-needs-a-sign-in").toEqual(
        pressable(card.answers),
      );

    if (view.detail !== null && !view.detail.busy) {
      expect(
        view.detail.pressable,
        "a-card's-lasting-answer-needs-a-sign-in",
      ).toEqual(pressable(view.detail.answers));
      expect(view.detail.signInSaid, "a-barred-card-says-why").toEqual(
        view.detail.answers.some(lasting),
      );
    }

    for (const row of view.rows)
      expect(row.menu, "a-row's-menu-holds-the-lasting-answers").toEqual(
        (stateOf.get(row.id)?.choices ?? [])
          .filter((choice) => isLasting(choice.id))
          .map((choice) => ({ value: choice.id, disabled: true })),
      );

    // A row offers its one press: a permission its own answers (never chosen for the user), any other item with a recommended choice that choice, except a wiki change, which is approved only in Review
    for (const row of view.rows) {
      const found = stateOf.get(row.id);

      if (found === undefined) continue;

      const recommended =
        found.kind !== "permission" &&
        found.kind !== "wiki-change" &&
        found.recommendation !== undefined &&
        found.choices.some((choice) => choice.id === found.recommendation);

      expect(
        row.quick,
        "a-row-offers-a-permission's-answers-or-the-recommended-choice",
      ).toEqual(
        found.kind === "permission"
          ? onRow(found)
          : recommended
            ? ["do-it"]
            : [],
      );
    }

    // Pressing a row's own answer answers it without opening the row: what was picked and the page are as they were
    if (view.quickPress !== null) {
      const quick = view.quickPress;

      if (quick.pickedBefore !== quick.id)
        expect(
          quick.picked,
          "a-row's-answer-leaves-the-one-picked-picked",
        ).toEqual(quick.pickedBefore);

      expect(quick.page, "a-row's-answer-opens-no-page").toEqual(
        quick.pageBefore,
      );
    }

    // The page of the one picked: its card, always open
    if (view.detail !== null) {
      const row = {
        ...view.detail,
        kind: view.rows.find((each) => each.id === view.detail?.id)?.kind ?? "",
        open: true,
      };

      expect(row.chip, "the-page's-chip-says-what-the-item-is").toEqual(
        row.title.startsWith("Skill change") ||
          isSkillsSubject(stateOf.get(row.id)?.about.subject)
          ? "Skill change"
          : (chips.get(row.kind) ?? row.chip),
      );

      const server = stateOf.get(row.id);

      if (row.kind === "permission" && server !== undefined) {
        expect(row.answers, "permission-offers-the-server's-answers").toEqual(
          onCard(server),
        );
        expect(row.denyApart, "deny-set-apart").toEqual(true);
      }

      if (row.scopes.length > 0)
        expect(row.scopes, "allow-for-offers-three-scopes").toEqual(scopes);

      if (server !== undefined && row.kind !== "permission") {
        expect(
          row.review,
          "review-is-offered-where-there-is-something-to-look-at",
        ).toEqual(reviewOf(server) !== undefined);

        const ids = choicesOf(server).map((choice) => choice.id);
        const offered = server.choices.map((choice) => choice.id);

        const recommendedIn = (list: ReadonlyArray<string>) =>
          server.recommendation !== undefined &&
          list.includes(server.recommendation)
            ? server.recommendation
            : null;

        // A wiki change is never approved from a card: no Approve is drawn
        if (row.kind === "wiki-change")
          expect(
            row.radios.includes("approve"),
            "a-wiki-change-card-draws-no-approve",
          ).toEqual(false);

        // A card that is a page of its own has no Do it, and no radios folded away: it lists the choices it may answer, marks the recommended one, and starts on it
        expect(row.doIt, "a-page-has-no-do-it").toEqual(false);

        if (offered.length > 0) {
          expect(row.radios, "an-open-card-lists-every-choice").toEqual(ids);
          expect(row.marked, "the-recommended-choice-is-marked").toEqual(
            recommendedIn(ids),
          );
          expect(row.submit, "an-open-card-has-one-answer-button").toEqual(
            true,
          );
          expect(row.doIt, "an-open-card-has-no-do-it").toEqual(false);
        }

        // An item with no choices that isn't a decision is dismissed from its card, open or closed, and never offers a text box, a GitHub ask offers Open on GitHub beside it
        if (offered.length === 0 && server.kind !== "decision") {
          expect(
            row.dismiss,
            "an-item-with-nothing-to-ask-can-be-dismissed",
          ).toEqual(true);

          expect(
            row.textField,
            "an-item-that-isnt-a-decision-never-gets-a-text-box",
          ).toEqual(false);

          if (server.kind === "asks-you" && server.about.number !== undefined)
            expect(
              row.openGitHub,
              "a-github-ask-offers-open-on-github",
            ).toEqual(true);
        }

        // A text box only for a decision with no choices, and only once it is open
        if (row.textField)
          expect(
            row.open && offered.length === 0 && server.kind === "decision",
            "a-text-box-only-for-an-open-decision-that-asks",
          ).toEqual(true);
      }

      if (row.radios.length > 0 && row.selected !== null)
        expect(
          row.radios.includes(row.selected),
          "the-selected-choice-is-one-of-the-radios",
        ).toEqual(true);

      if (row.sendFailed !== null)
        expect(
          row.sendFailed.includes("reachable"),
          "send-failure-says-why",
        ).toEqual(true);
    }

    expect(view.overflowing, "a-long-choice-wraps-inside-its-card").toEqual(0);

    // The one picked has its page beside the list, and is the address's
    if (view.detail !== null)
      expect(view.detail.id, "the-page-is-the-one-picked").toEqual(
        view.picked ?? view.detail.id,
      );

    if (view.open && view.picked !== null)
      expect(view.addressed, "the-address-names-the-one-picked").toEqual(
        view.picked,
      );

    // Pressing a row picks it, and a narrow screen takes one history entry to go back through, a wide one none
    if (view.pickPress !== null) {
      expect(view.pickPress.picked, "a-pressed-row-is-picked").toEqual(
        view.pickPress.id,
      );
      expect(view.pickPress.addressed, "a-picked-row-is-addressed").toEqual(
        view.pickPress.id,
      );

      if (view.pickPress.pageBefore === "split")
        expect(
          view.pickPress.added,
          "a-wide-pick-adds-no-history-entry",
        ).toEqual(0);
      else {
        // The window may have gone wide since, which shows both
        if (view.pickPress.page !== "split")
          expect(view.pickPress.page, "a-narrow-pick-opens-its-page").toEqual(
            "detail",
          );

        expect(
          view.pickPress.added,
          "a-narrow-pick-adds-one-history-entry",
        ).toEqual(view.pickPress.pageBefore === "list" ? 1 : 0);
      }
    }

    // A jump to an item, as the rail's Open and the command menu do, picks it
    if (view.jumpPress !== null && view.jumpPress.shown) {
      expect(view.jumpPress.picked, "a-jump-picks-the-item").toEqual(
        view.jumpPress.id,
      );
      expect(
        view.jumpPress.onCard !== false,
        "a-narrow-jump-focuses-the-card",
      ).toEqual(true);
    }

    // The card that had the focus leaves it in the sheet, as when it was the last
    if (view.open && view.answerPress?.gone === true)
      expect(view.answerPress.lost, "an-answer-keeps-the-focus").toEqual(false);

    // One no longer open shows read-only, saying how it was settled as the server has it
    if (view.closed !== null) {
      const closed = view.closed;
      const found = server.held.find((each) => each.id === closed.id);

      expect(
        found !== undefined && found.state !== "open",
        "a-closed-page-is-for-one-no-longer-open",
      ).toEqual(true);
      expect(view.picked, "a-closed-page-is-the-one-picked").toEqual(closed.id);

      if (found !== undefined)
        expect(closed.line, "a-closed-page-says-how-it-was-settled").toEqual(
          closedLine(Schema.decodeUnknownSync(HeldSchema)(found)),
        );
    }

    // The chevron back shows the list again with the row it came from focused, and the sheet still open
    if (view.backPress !== null) {
      expect(view.backPress.after, "the-chevron-shows-the-list").toEqual(
        "list",
      );
      expect(
        view.backPress.sheetOpen,
        "the-chevron-leaves-the-sheet-open",
      ).toEqual(true);
      expect(
        view.backPress.focused,
        "the-chevron-returns-the-focus-to-its-row",
      ).toEqual(true);
    }

    // j sent right after the sheet opens, or at any time, moves to a row: the focus is never left on the sheet's close button; from inside a page it is a letter being typed
    if (view.jPress !== null && view.jPress.rows > 0 && !view.jPress.fromPage)
      expect(view.jPress.focused, "j-puts-the-focus-on-a-row").toEqual(true);

    // Esc closes the topmost thing only: an open menu leaves the sheet open, a page on a narrow screen closes before the sheet does
    if (view.escapePress !== null) {
      if (view.escapePress.menu) {
        expect(
          view.escapePress.sheetOpen,
          "esc-with-a-menu-open-leaves-the-sheet",
        ).toEqual(true);
        expect(view.escapePress.menuOpen, "esc-closes-the-menu").toEqual(false);
      } else
        expect(
          view.escapePress.sheetOpen,
          "esc-closes-a-page-first-else-the-sheet",
        ).toEqual(view.escapePress.pageBefore === "detail");
    }

    // The Review opened from a card takes a history entry of its own: Back shows the Decisions again, Forward the Review, and closing it goes back to the Decisions
    if (view.reviewTrip !== null) {
      expect(view.reviewTrip.opened, "the-review-opens-from-the-card").toEqual(
        "review",
      );
      expect(
        view.reviewTrip.added,
        "the-review-takes-one-history-entry",
      ).toEqual(1);
      expect(view.reviewTrip.back, "back-returns-to-the-decisions").toEqual(
        "decisions",
      );
      expect(view.reviewTrip.forward, "forward-reopens-the-review").toEqual(
        "review",
      );
      expect(
        view.reviewTrip.escape,
        "closing-the-review-returns-to-the-decisions",
      ).toEqual("decisions");
    }

    // Until a real press, the sheet is as it opened with the page: the focus on its first card, not left on the close button
    if (snap.inputs === 0 && view.cards > 0)
      expect(view.cardFocused, "the-sheet-opens-with-a-card-focused").toEqual(
        true,
      );

    // Feedback is a toast over the page, never a row added to the list
    expect(view.outcomeRows, "no-answered-list-moves-the-sheet").toEqual(0);
    expect(view.toasters < 2, "at-most-one-toaster-on-the-page").toEqual(true);

    for (const held of server.held) {
      const session = held.about.session;

      if (
        held.kind !== "unowned-session" ||
        held.answer?.choice === undefined ||
        session === undefined
      )
        continue;

      expect(
        server.sessions.find((each) => each.id === session)?.coordinator,
        "assigning-an-unowned-session-moves-it",
      ).toEqual(held.answer.choice);
    }

    if (snap.inputs > 0) return;

    const open = server.held.filter((held) => held.state === "open");

    // Grouped by kind, each group in the server's order
    expect(
      view.rows.map((row) => row.id),
      "decisions-grouped-by-kind-in-held-order",
    ).toEqual(
      groupsOf(
        entriesOf(
          visible(
            server.held.filter((held) => held.withCoordinator === undefined),
            {
              split: splits.find((each) => each === view.split),
              coordinator: undefined,
            },
            "all",
          ),
          [],
        ),
      ).flatMap((group) => group.entries.map((entry) => entry.id)),
    );
    expect(view.count, "count-is-the-rows-shown").toEqual(view.rows.length);
    // A coordinator's request isn't the user's to be shown or counted
    const own = open.filter((held) => held.withCoordinator === undefined);

    expect(snap.heldCount, "header-counts-every-open-item").toEqual(own.length);
    expect(
      view.needs.permissions.map((card) => card.id).toSorted(),
      "needs-shows-exactly-the-open-permissions",
    ).toEqual(
      own
        .filter((held) => held.kind === "permission")
        .map((held) => held.id)
        .toSorted(),
    );
    expect(
      (view.needs.count ?? 0) +
        view.needs.elsewhere +
        view.needs.permissions.length,
      "needs-counts-every-open-item",
    ).toEqual(own.length);
    // Out of sight, the Needs-you column's permissions are pinned over the
    // chat, the same ones; in sight, nothing is repeated there
    expect(
      view.pinned.map((card) => card.id).toSorted(),
      "pinned-permissions-are-the-open-ones-when-the-column-is-away",
    ).toEqual(
      view.away
        ? own
            .filter((held) => held.kind === "permission")
            .map((held) => held.id)
            .toSorted()
        : [],
    );
    expect(
      view.needs.countIsBadge,
      "the-needs-count-is-a-groundwork-badge",
    ).toEqual(true);
    expect(
      view.needs.all,
      "a-card-cut-short-has-a-show-all-button-and-one-that-isnt-has-none",
    ).toEqual((view.needs.count ?? 0) > 1 || view.needs.elsewhere > 0);
    // The page's held feed (the Needs-you column, the Decisions sheet and the
    // permission prompts all draw from it) and the command menu each read the
    // list once; a change refetches nothing
    expect(
      snap.rpcCalls["held.list"],
      "stream-changes-refetch-nothing",
    ).toEqual(2);

    for (const row of view.rows)
      expect(stateOf.get(row.id)?.state, "closed-items-never-show").toEqual(
        "open",
      );

    // The overflow menu that says it, Send to Inbox or that it's in the Inbox, is on the page's card, and it names no thread id
    if (view.detail !== null)
      expect(view.detail.sent, "sent-items-say-so-with-no-thread-id").toEqual(
        stateOf.get(view.detail.id)?.sent === undefined ? null : "In the Inbox",
      );
  },
});

export type { Step };
