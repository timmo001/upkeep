/**
 * The chat's browser suite, on the real server with a stand-in worker
 * serving the transcripts (`chat/standin.ts`). It seeds a coordinator with a
 * long transcript and a fresh session that continues an ended one, others
 * with short or empty ones, one whose session no worker runs, one with no
 * session, a worker with a message that asked him something, and two unread
 * messages for Kestrel, then selects each coordinator and the worker, opens
 * and closes every sheet, resizes, types, sends, scrolls, and has the runner
 * write and rewrite messages while the page follows. It holds the chat to
 * what the server has: what it draws is the transcript's newest messages,
 * with a rewrite changing that message's DOM and no other, new output
 * followed at the bottom, the scroll position back where he left it,
 * unsent text kept through everything but a send, the composer always the
 * selected coordinator's, a session that has ended or can't be reached
 * shown as such, and one `coordinators.markRead` per unread message when a
 * coordinator is opened. The runner writes and the page sends only before
 * the page's first press, as the harness explains. It also seeds two
 * subagents of the Upkeep session (one inside the other) and a worker, with a
 * permission from the inner subagent, the worker and an unrelated session,
 * and holds that the agents the open session started are cards in its
 * transcript, saying what the left column says of them and opening their
 * chats when pressed or from their menu, which right-click, the menu key and a
 * held press open without leaving the chat, and that the permissions of the session and everything
 * under it (or all of them while the Needs-you column is away) are at the
 * foot of the chat with their answers, answered there. A share from another
 * app (a `gw-share` event, as the shell dispatches it) lands unsent in the box
 * of the coordinator its sharing shortcut names, or of the one picked in the
 * picker, which starts on General, and closes any sheet.
 */
import { choice, type Choice, expect } from "@anomaly/tear/mbt";
import {
  CoordinatorId,
  MachineId,
  RepoSlug,
  SessionId,
  type WorkId,
} from "@upkeep/api/ids";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Held from "@upkeep/api/held/Service";
import type { Role } from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import * as WorkService from "@upkeep/api/work/Service";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  connect,
  follows,
  type Line,
  read,
  spoken,
  stopped,
  switches,
  write,
} from "./chat/standin.ts";
import { areaTest, type ChatAction, type Full } from "./chat/suite.ts";
import {
  type Action,
  type DashboardWorld,
  launchers,
  serverView,
} from "./system-harness.ts";

const session = (id: string) => SessionId.make(id);

const coordinator = (id: string) => CoordinatorId.make(id);

const link = (
  id: string,
  title: string,
  role: Role,
  owner: {
    readonly coordinator?: string;
    readonly work?: WorkId;
    readonly parent?: string;
  },
) =>
  Effect.flatMap(SessionsService.Service, (sessions) =>
    sessions.link({
      session: session(id),
      machine: MachineId.make("stand-in"),
      runner: "headless",
      directory: "/work",
      title,
      role,
      ...(owner.coordinator !== undefined && {
        coordinator: coordinator(owner.coordinator),
      }),
      ...(owner.work !== undefined && { work: owner.work }),
      ...(owner.parent !== undefined && { parent: session(owner.parent) }),
    }),
  );

/** A permission a session is waiting on, as the worker's watcher holds it. */
const ask = (id: string, asker: string, command: string) =>
  Effect.flatMap(Held.Service, (held) =>
    held.hold({
      key: `chat-permission-${id}`,
      kind: "permission",
      coordinator: coordinator("upkeep"),
      title: `${asker} asks: ${command}`,
      summary: `${command}\nPermission ${id}`,
      choices: [],
      about: { session: session(id) },
      urgent: true,
    }),
  );

const attach = (owner: string, id: string) =>
  Effect.flatMap(Coordinators.Service, (coordinators) =>
    coordinators.attachSession({
      coordinator: coordinator(owner),
      session: session(id),
    }),
  );

/** Every session the stand-in worker runs; any other session's transcript can't be reached. */
const known = [
  "ses_gen",
  "ses_up",
  "ses_up_old",
  "ses_ke_old",
  "ses_gw",
  "ses_w1",
  "ses_sub1",
  "ses_sub2",
  "ses_wk",
];

/** The agents each chat's session started itself, as cards, and everything below it (itself too), whose permissions show there. */
const cards = new Map([
  ["ses_up", ["ses_sub1", "ses_w1", "ses_wk"]],
  ["ses_sub1", ["ses_sub2"]],
]);

const below = new Map([
  ["ses_up", ["ses_up", "ses_sub1", "ses_sub2", "ses_w1", "ses_wk"]],
  ["ses_sub1", ["ses_sub1", "ses_sub2"]],
]);

/** The agents under each agent of that chat, at any depth: a card says when one of them waits on a permission. */
const under = new Map([["ses_sub1", ["ses_sub2"]]]);

/** What each seeded permission asks to run. */
const commands = new Map([
  ["ses_sub2", "mise run check"],
  ["ses_wk", "chat/index.ts"],
  // What one asks while the page is open
  ["ses_w1", "bun run build"],
  ["ses_gw", "git status"],
]);

const lines = (prefix: string, count: number): ReadonlyArray<Line> =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${index + 1}`,
    role: index % 2 === 0 ? "user" : "assistant",
    text: `${prefix} message ${index + 1} v0`,
  }));

export const seed = Effect.gen(function* () {
  const asked = yield* Effect.flatMap(Held.Service, (held) =>
    held.hold({
      key: "chat-asked",
      kind: "decision",
      coordinator: coordinator("upkeep"),
      title: "Which colour should the bar be?",
      summary: "A worker asked the user",
      recommendation: "Keep the default",
      choices: [],
      about: {},
    }),
  );

  const work = yield* Effect.flatMap(WorkService.Service, (works) =>
    works.create({
      kind: "task",
      title: "Wire the chat",
      stages: ["build"],
      coordinator: coordinator("upkeep"),
      repos: [RepoSlug.make("acme/thing")],
    }),
  );

  yield* link("ses_gen", "General", "coordinator", { coordinator: "general" });
  yield* attach("general", "ses_gen");

  yield* link("ses_up_old", "Upkeep (before)", "coordinator", {
    coordinator: "upkeep",
  });
  yield* link("ses_up", "Upkeep", "coordinator", { coordinator: "upkeep" });
  yield* attach("upkeep", "ses_up");

  yield* Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql`UPDATE sessions SET replaces = 'ses_up_old' WHERE id = 'ses_up'`,
  );
  yield* Effect.flatMap(SessionsService.Service, (sessions) =>
    sessions.end({ session: session("ses_up_old") }),
  );

  yield* link("ses_gw", "Groundwork", "coordinator", {
    coordinator: "groundwork",
  });
  yield* attach("groundwork", "ses_gw");

  yield* link("ses_ke", "Kestrel", "coordinator", { coordinator: "kestrel" });
  yield* attach("kestrel", "ses_ke");

  // Kestrel's chat continues from an ended session, so it has a row and no messages
  yield* link("ses_ke_old", "Kestrel (before)", "coordinator", {
    coordinator: "kestrel",
  });
  yield* Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql`UPDATE sessions SET replaces = 'ses_ke_old' WHERE id = 'ses_ke'`,
  );
  yield* Effect.flatMap(SessionsService.Service, (sessions) =>
    sessions.end({ session: session("ses_ke_old") }),
  );

  yield* link("ses_w1", "Build the chat", "builder", { work: work.id });

  // Two subagents of the Upkeep session, one inside the other, and a worker
  // that nothing named a parent for, which the chat nests under that session
  yield* link("ses_sub1", "Read the chat", "researcher", { parent: "ses_up" });
  yield* link("ses_sub2", "Check the cards", "quick", { parent: "ses_sub1" });
  yield* link("ses_wk", "Build the cards", "builder", { work: work.id });

  // The clock stands still while seeding: the running line lists the newest first, so they're set apart
  yield* Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql`UPDATE sessions SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', started_at, CASE id WHEN 'ses_sub1' THEN '+1 seconds' ELSE '+2 seconds' END) WHERE id IN ('ses_sub1', 'ses_wk')`,
  );

  // What the inner subagent and the worker wait on, and what an unrelated session does
  yield* ask("ses_sub2", "Check the cards", "bash: mise run check");
  yield* ask("ses_wk", "Build the cards", "edit: chat/index.ts");
  yield* ask("ses_gw", "Groundwork", "bash: git status");

  yield* Effect.flatMap(Coordinators.Service, (coordinators) =>
    Effect.forEach(["First note", "Second note"], (body) =>
      coordinators.send({
        kind: "fyi",
        from: coordinator("general"),
        to: coordinator("kestrel"),
        body,
      }),
    ),
  );

  // Two paragraphs, so a rewrite of the second leaves the first as it was, and two attached pictures to step through
  const general = lines("g", 3).map((line) => {
    if (line.id === "g2")
      return { ...line, text: "g message 2 stays\n\ng message 2 v0" };

    if (line.id !== "g3") return line;

    return {
      ...line,
      parts: ["first.png", "second.png"].map((name) => ({
        type: "image",
        mime: "image/png",
        name,
        data: "iVBORw0KGgoAAAANSUhEUgAAAAUAAAAFCAYAAACNbyblAAAAHElEQVQI12P4//8/w38GIAXDIBKE0DHxgljNBAAO9TXL0Y4OHwAAAABJRU5ErkJggg==",
      })),
    };
  });

  yield* connect([
    [session("ses_gen"), general],
    [
      session("ses_up"),
      // One message says it started the Read-the-chat agent, whatever the clock says
      lines("m", 60).map((line) =>
        line.id === "m10" ? { ...line, children: [session("ses_sub1")] } : line,
      ),
    ],
    [session("ses_up_old"), lines("o", 3)],
    [session("ses_ke_old"), lines("z", 2)],
    [session("ses_gw"), []],
    [session("ses_sub1"), lines("s", 2)],
    [session("ses_sub2"), lines("t", 2)],
    [session("ses_wk"), lines("k", 2)],
    [
      session("ses_w1"),
      [
        { id: "w1", role: "user", text: "Build the chat v0" },
        {
          id: "w1b",
          role: "user",
          text: "[Image 1] check this",
          parts: [
            {
              type: "image",
              mime: "image/png",
              name: "clipboard",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAUAAAAFCAYAAACNbyblAAAAHElEQVQI12P4//8/w38GIAXDIBKE0DHxgljNBAAO9TXL0Y4OHwAAAABJRU5ErkJggg==",
              mention: { start: 0, end: 9 },
            },
          ],
        },
        {
          id: "w2",
          role: "assistant",
          text: "**Started** on `chat/index.ts` v0, after [abc1234](https://github.com/timmo001/upkeep/commit/abc1234)",
        },
        {
          id: "w2b",
          role: "assistant",
          text: "",
          parts: [
            {
              type: "reasoning",
              text: "Looking at the chat first",
              time: { created: 1000, completed: 13_000 },
            },
            {
              type: "tool",
              id: "call_read",
              name: "read",
              state: {
                status: "completed",
                input: { filePath: "/home/me/repos/upkeep/chat/index.ts" },
                content: [{ type: "text", text: "export const chat = 1" }],
              },
              time: { created: 13_000, ran: 13_000, completed: 13_400 },
            },
            {
              type: "tool",
              id: "call_run",
              name: "bash",
              state: {
                status: "error",
                input: { command: "mise run check" },
                error: { message: "exit 1" },
              },
              time: { created: 14_000, ran: 14_000, completed: 20_000 },
            },
          ],
        },
        {
          id: "w3",
          role: "assistant",
          text: "I need a decision v0",
          parts: { held: asked.id },
        },
      ],
    ],
  ]);
});

type Server =
  | {
      readonly kind: "rewrite";
      readonly session: string;
      readonly id: string;
      readonly text: string;
    }
  | { readonly kind: "append"; readonly session: string; readonly id: string }
  | { readonly kind: "end"; readonly session: string }
  /** A permission the session asks for, which shows in the chats it's under. */
  | { readonly kind: "ask"; readonly session: string }
  | {
      readonly kind: "observe";
      readonly session: string;
      readonly state: "running" | "idle";
      readonly until: string;
      readonly activity?: string;
      readonly contextPct?: number;
    };

const act = (change: Server) =>
  Effect.gen(function* () {
    if (change.kind === "end") {
      yield* Effect.flatMap(SessionsService.Service, (sessions) =>
        sessions.end({ session: session(change.session) }),
      ).pipe(Effect.ignore);

      return;
    }

    if (change.kind === "ask") {
      yield* ask(change.session, "A worker", "bash: bun run build");

      return;
    }

    if (change.kind === "observe") {
      yield* Effect.flatMap(SessionsService.Service, (sessions) =>
        sessions.observe({
          session: session(change.session),
          state: change.state,
          until: change.until,
          ...(change.activity !== undefined && { activity: change.activity }),
          ...(change.contextPct !== undefined && {
            contextPct: change.contextPct,
          }),
        }),
      );

      return;
    }

    if (change.kind === "rewrite") {
      yield* write(
        session(change.session),
        "assistant",
        change.id,
        change.text,
      );

      return;
    }

    yield* write(
      session(change.session),
      "assistant",
      change.id,
      `fresh ${change.id} v0`,
    );
  });

const View = Schema.Struct({
  sessions: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        role: Schema.String,
        text: Schema.String,
      }),
    ),
  ),
  coordinators: Schema.Array(
    Schema.Struct({ id: Schema.String, session: Schema.NullOr(Schema.String) }),
  ),
  asked: Schema.String,
  /** How many of Kestrel's messages are unread, and how many messages every coordinator holds. */
  kestrelUnread: Schema.Number,
  messageCount: Schema.Number,
  /** The open permissions, and the session each is waiting for. */
  permissions: Schema.Array(
    Schema.Struct({ id: Schema.String, session: Schema.String }),
  ),
  /** The sessions that have ended. */
  ended: Schema.Array(Schema.String),
  /** Each stand-in session's state, what the page said to them (not the runner's output), and the sessions whose turn it stopped. */
  states: Schema.Record(Schema.String, Schema.String),
  /** What each session reports it's doing and how much of its context window it has used (-1 when it doesn't say). */
  marks: Schema.Record(
    Schema.String,
    Schema.Struct({ activity: Schema.String, contextPct: Schema.Number }),
  ),
  said: Schema.Array(
    Schema.Struct({
      session: Schema.String,
      key: Schema.String,
      text: Schema.String,
      files: Schema.Array(Schema.String),
      steer: Schema.Boolean,
    }),
  ),
  interrupts: Schema.Array(Schema.String),
  /** Every model the page switched a session to, with the profile each session holds on the server. */
  switches: Schema.Array(
    Schema.Struct({
      session: Schema.String,
      model: Schema.Struct({
        providerID: Schema.String,
        id: Schema.String,
        variant: Schema.optionalKey(Schema.String),
      }),
    }),
  ),
  profiles: Schema.Record(Schema.String, Schema.String),
  /** Every follow the page opened, with whether it asked for replies as they are written. */
  follows: Schema.Array(
    Schema.Struct({ session: Schema.String, live: Schema.Boolean }),
  ),
});

const observe = Effect.gen(function* () {
  const transcripts = yield* Effect.forEach(known, (id) =>
    Effect.map(
      read(session(id)),
      (messages) =>
        [
          id,
          messages.map((message) => ({
            id: message.id,
            role: message.role,
            text: message.text,
          })),
        ] as const,
    ),
  );

  const coordinators = yield* Effect.flatMap(Coordinators.Service, (service) =>
    service.list(),
  );

  const asked = yield* Effect.flatMap(Held.Service, (held) =>
    held.list({ states: ["open"] }),
  );

  const service = yield* Coordinators.Service;

  // Permissions wake their coordinator, so coordinators other than Kestrel hold messages too
  const kestrelUnread = yield* service.messages({
    coordinator: coordinator("kestrel"),
    unreadOnly: true,
  });

  const everyMessage = yield* Effect.forEach(coordinators, (each) =>
    service.messages({ coordinator: each.id }),
  );

  const sessions = yield* Effect.flatMap(SessionsService.Service, (all) =>
    all.list({}),
  );

  return {
    sessions: Object.fromEntries(transcripts),
    coordinators: coordinators.map((each) => ({
      id: each.id,
      session: each.session ?? null,
    })),
    kestrelUnread: kestrelUnread.length,
    messageCount: everyMessage.flat().length,
    asked: asked.find((each) => each.kind === "decision")?.id ?? "",
    permissions: asked
      .filter((each) => each.kind === "permission")
      .map((each) => ({ id: each.id, session: each.about.session ?? "" })),
    ended: sessions
      .filter((each) => each.state === "ended")
      .map((each) => each.id),
    states: Object.fromEntries(sessions.map((each) => [each.id, each.state])),
    marks: Object.fromEntries(
      sessions.map((each) => [
        each.id,
        { activity: each.activity ?? "", contextPct: each.contextPct ?? -1 },
      ]),
    ),
    said: yield* spoken,
    interrupts: yield* stopped,
    switches: yield* switches,
    profiles: Object.fromEntries(
      sessions.map((each) => [each.id, each.profile]),
    ),
    follows: yield* follows,
  };
});

/** What the page draws of a message's markdown source: its text, without the marks or a picture placeholder's brackets, which draws as a link. */
const plain = (text: string) =>
  text
    .replaceAll("*", "")
    .replaceAll("`", "")
    .replace(/\[(Image \d+)\]/g, "$1")
    .replace(/\s+/g, " ");

/** How far the scroll position may differ from where it was left: rows measured after the move shift it a little. */
const slack = 160;

/** The chat at the step before, by world, to hold the next one against. */
const before = new WeakMap<DashboardWorld, Full["chat"]>();

/**
 * The line above the box holds every running agent the chat started, waiting
 * ones first and then the newest, and never covers the thread or moves what's
 * being read in it. While it's used, its rows keep their places.
 */
const checkLine = (
  w: DashboardWorld,
  chat: Full["chat"],
  ended: ReadonlyArray<string>,
  waits: (id: string) => boolean,
) => {
  const last = before.get(w);

  before.set(w, chat);

  // In the order they were started; the last only shows in its parent's chat
  const running = ["ses_w1", "ses_sub1", "ses_wk", "ses_sub2"].filter(
    (id) => cards.get(chat.session)?.includes(id) && !ended.includes(id),
  );

  const { line, place } = chat;

  if (chat.messages.length > 0 || line !== null)
    expect(
      (line?.cards.map((card) => card.id) ?? []).toSorted(),
      "the-line-holds-every-running-agent-the-chat-started",
    ).toEqual(running.toSorted());

  for (const card of chat.agents.flatMap((row) => row.cards))
    if (!ended.includes(card.id))
      expect(
        card.doing,
        `${card.id}-card-leaves-what-it-is-doing-to-the-line`,
      ).toEqual("");

  expect(place.covered, "the-line-covers-none-of-the-thread").toEqual(false);

  // As near the end as the chat still follows from
  if (!place.away)
    expect(
      place.gap < 48,
      "the-newest-message-is-in-view-over-the-line",
    ).toEqual(true);

  if (
    last !== undefined &&
    last.session === chat.session &&
    last.place.away &&
    place.away &&
    (last.line === null) !== (line === null)
  )
    expect(
      place.first,
      "the-line-coming-or-going-moves-nothing-being-read",
    ).toEqual(last.place.first);

  if (line === null) return;

  const ids = line.cards.map((card) => card.id);

  const sorted = running
    .toReversed()
    .toSorted((a, b) => Number(waits(b)) - Number(waits(a)));

  const held = last?.session === chat.session ? last.line : null;

  if (line.used && held?.used === true) {
    const were = held.cards.map((card) => card.id);

    expect(
      ids.filter((id) => were.includes(id)),
      "a-row-does-not-jump-while-the-line-is-used",
    ).toEqual(were.filter((id) => ids.includes(id)));
  }

  if (!line.used)
    expect(ids, "the-line-lists-waiting-agents-first-then-the-newest").toEqual(
      sorted,
    );

  if (ids.length === 1) {
    expect(line.heading, "one-agent-is-just-its-card").toEqual("");

    return;
  }

  expect(
    line.heading.startsWith(`${ids.length} running · `) &&
      (line.used ||
        (line.cards[0]?.title.endsWith(
          line.heading.slice(`${ids.length} running · `.length),
        ) ??
          false)),
    "the-line-says-how-many-run-and-names-the-first",
  ).toEqual(true);

  const waiting = ids.filter(waits).length;
  const asked = waiting > 1 ? `permission ×${waiting}` : "permission";

  expect(
    line.permission,
    "the-line-says-when-an-agent-waits-on-a-permission",
  ).toEqual(waiting === 0 ? "" : asked);
};

export default areaTest<Server>({
  id: "chat",
  maxSteps: 16,
  seed,
  act,
  observe,
  choices: (w, snap) => {
    const { chat } = snap;
    const sections = snap.column.coordinators;
    const mine = sections.find((section) => section.id === chat.coordinator);
    const typing = `draft for ${chat.worker || chat.coordinator}`;
    const quiet = snap.inputs === 0;
    const here = known.includes(chat.session);

    // The running line, pressed and driven, and what changes under it
    const lineChoices: Array<Choice<Action<ChatAction, Server>>> =
      chat.line === null
        ? []
        : [
            ...(
              ["press", "keyboard", "outside", "escape", "full"] as const
            ).map((how) =>
              choice<Action<ChatAction, Server>>({
                page: { kind: "line", how },
              }),
            ),
            ...chat.line.cards.flatMap((card) =>
              (["right", "key", "hold"] as const).map((via) =>
                choice<Action<ChatAction, Server>>({
                  page: {
                    kind: "agent-menu",
                    id: card.id,
                    via,
                    open: false,
                    line: true,
                  },
                }),
              ),
            ),
          ];

    const agentChanges: Array<Choice<Action<ChatAction, Server>>> = quiet
      ? [
          ...(["ses_w1", "ses_wk", "ses_sub1"] as const).map((id) =>
            choice<Action<ChatAction, Server>>({
              server: { kind: "end", session: id },
            }),
          ),
          choice<Action<ChatAction, Server>>({
            server: { kind: "ask", session: "ses_w1" },
          }),
        ]
      : [];

    // An open line stays open only until something is pressed outside it, so
    // what changes under it is mostly all that's done meanwhile
    if (chat.line?.open === true)
      return [...lineChoices, ...agentChanges, ...agentChanges];

    return [
      ...lineChoices,
      ...agentChanges,
      choice<Action<ChatAction, Server>>({
        page: { kind: "resize", to: "wide" },
      }),
      choice<Action<ChatAction, Server>>({
        page: { kind: "resize", to: "narrow" },
      }),
      choice<Action<ChatAction, Server>>({
        page: { kind: "resize", to: "phone" },
      }),
      ...launchers.map((sheet) =>
        choice<Action<ChatAction, Server>>({ page: { kind: "open", sheet } }),
      ),
      choice<Action<ChatAction, Server>>({ page: { kind: "close" } }),
      ...sections.map((section) =>
        choice<Action<ChatAction, Server>>({
          page: { kind: "coordinator", id: section.id },
        }),
      ),
      ...(mine?.sessions ?? []).map((row) =>
        choice<Action<ChatAction, Server>>({
          page: { kind: "worker", id: row.id },
        }),
      ),
      choice<Action<ChatAction, Server>>({
        page: { kind: "scroll", to: "middle" },
      }),
      choice<Action<ChatAction, Server>>({
        page: { kind: "scroll", to: "bottom" },
      }),
      choice<Action<ChatAction, Server>>({
        page: { kind: "scroll", to: "top" },
      }),
      choice<Action<ChatAction, Server>>({
        page: { kind: "type", text: typing },
      }),
      ...(quiet && chat.draft !== null && chat.draft !== ""
        ? [
            choice<Action<ChatAction, Server>>({ page: { kind: "newline" } }),
            choice<Action<ChatAction, Server>>({ page: { kind: "escape" } }),
          ]
        : []),
      ...(quiet && !chat.noSession && chat.draft !== null && chat.draft !== ""
        ? [choice<Action<ChatAction, Server>>({ page: { kind: "send" } })]
        : []),
      // Words selected in a reply, and a press on one of a message's pictures
      ...(quiet && chat.messages.some((message) => message.id === "g2")
        ? Array.from({ length: 4 }, () =>
            choice<Action<ChatAction, Server>>({
              page: { kind: "select-words", message: "g2" },
            }),
          )
        : []),
      ...(chat.pictures.some((each) => each.thumbs > 1)
        ? [
            choice<Action<ChatAction, Server>>({
              page: { kind: "open-picture", at: w.step % 2 },
            }),
          ]
        : []),
      // Whichever it reads: Clear empties the box, Undo brings it back
      ...(quiet && chat.clear !== null
        ? [choice<Action<ChatAction, Server>>({ page: { kind: "clear" } })]
        : []),
      // Files alone are a message too
      ...(quiet && !chat.noSession && chat.draft === "" && chat.files.length > 0
        ? [choice<Action<ChatAction, Server>>({ page: { kind: "send" } })]
        : []),
      ...(quiet && !chat.noSession && chat.draft !== null
        ? [
            choice<Action<ChatAction, Server>>({
              page: {
                kind: "say",
                text: `message for ${chat.coordinator}`,
                to: null,
              },
            }),
          ]
        : []),
      // Kestrel's session has no worker, so its message is refused; the notice belongs to Kestrel
      ...(quiet
        ? [
            choice<Action<ChatAction, Server>>({
              page: { kind: "say", text: "message for kestrel", to: "kestrel" },
            }),
          ]
        : []),
      ...(chat.heldLinks.length > 0
        ? [choice<Action<ChatAction, Server>>({ page: { kind: "held-link" } })]
        : []),
      ...(chat.githubLinks > 0
        ? [
            choice<Action<ChatAction, Server>>({
              page: { kind: "github-link" },
            }),
            choice<Action<ChatAction, Server>>({
              page: { kind: "link-trip" },
            }),
          ]
        : []),
      ...(chat.divider === null
        ? []
        : [choice<Action<ChatAction, Server>>({ page: { kind: "divider" } })]),
      // A subagent's card opens its chat; a fold opens to its cards
      ...chat.agents
        .flatMap((row) => row.cards)
        .map((card) =>
          choice<Action<ChatAction, Server>>({
            page: { kind: "agent", id: card.id },
          }),
        ),
      // Its menu opens by right-click, the menu key and a held press
      ...chat.agents
        .flatMap((row) => row.cards)
        .flatMap((card) =>
          (["right", "key", "hold"] as const).flatMap((via) =>
            [false, true].map((open) =>
              choice<Action<ChatAction, Server>>({
                page: { kind: "agent-menu", id: card.id, via, open },
              }),
            ),
          ),
        ),
      ...(chat.worker === ""
        ? chat.agents
            .flatMap((row) => row.cards)
            .map((card) =>
              choice<Action<ChatAction, Server>>({
                page: { kind: "trip", id: card.id },
              }),
            )
        : []),
      ...(chat.agents.some((row) => row.folded !== null)
        ? [choice<Action<ChatAction, Server>>({ page: { kind: "fold" } })]
        : []),
      // A permission is answered where it is, at the foot of the chat
      ...chat.foot.items.map((item) =>
        choice<Action<ChatAction, Server>>({
          page: { kind: "foot-answer", held: item.id, answer: "allow-once" },
        }),
      ),
      ...(quiet
        ? (["ses_sub1", "ses_gen"] as const).flatMap((id) =>
            (["running", "idle"] as const).map((state) =>
              choice<Action<ChatAction, Server>>({
                server: {
                  kind: "observe",
                  session: id,
                  state,
                  until: `${state} at step ${w.step}`,
                  contextPct: (w.step * 7) % 100,
                  ...(state === "running" && { activity: `tool${w.step % 3}` }),
                },
              }),
            ),
          )
        : []),
      // Files are attached by the button and by paste, and a session at work can be stopped and steered
      ...(!chat.noSession && chat.draft !== null
        ? [
            choice<Action<ChatAction, Server>>({
              page: {
                kind: "attach",
                name: `notes-${w.step}.txt`,
                content: `the magic word is pineapple ${w.step}`,
                image: false,
              },
            }),
            choice<Action<ChatAction, Server>>({
              page: {
                kind: "attach",
                name: `shot-${w.step}.png`,
                content: "",
                image: true,
              },
            }),
            choice<Action<ChatAction, Server>>({
              page: { kind: "paste", name: "image.png" },
            }),
          ]
        : []),
      ...(chat.stop
        ? [
            choice<Action<ChatAction, Server>>({
              page: { kind: "stop", via: "button" },
            }),
            ...(chat.draft === ""
              ? [
                  choice<Action<ChatAction, Server>>({
                    page: { kind: "stop", via: "escape" },
                  }),
                ]
              : []),
          ]
        : []),
      // The composer's model button switches the coordinator's session to the starred model with a variant, or the plain one
      ...(chat.model.shown
        ? (["starred", "plain"] as const).map((pick) =>
            choice<Action<ChatAction, Server>>({
              page: { kind: "model", pick },
            }),
          )
        : []),
      ...(chat.header.startFresh
        ? [
            choice<Action<ChatAction, Server>>({
              page: { kind: "header-button", which: "start-fresh" },
            }),
            choice<Action<ChatAction, Server>>({
              page: { kind: "header-button", which: "compact" },
            }),
          ]
        : []),
      ...(chat.menu &&
      !chat.noSession &&
      chat.pending.length === 0 &&
      chat.draft !== null &&
      chat.draft !== "" &&
      here
        ? (["right-click", "hold"] as const).map((via) =>
            choice<Action<ChatAction, Server>>({
              page: { kind: "steer", via },
            }),
          )
        : []),
      // Replies are streamed live only where the setting is on, and the chat is followed to match it
      ...(chat.draft !== null
        ? [
            choice<Action<ChatAction, Server>>({
              page: { kind: "stream", on: !chat.streaming },
            }),
          ]
        : []),
      ...(chat.successor === null
        ? []
        : [
            choice<Action<ChatAction, Server>>({ page: { kind: "successor" } }),
          ]),
      // A share from another app, to a coordinator's sharing shortcut or through the picker
      ...[true, false].flatMap((byShortcut) => {
        const to = sections[w.step % sections.length]?.id;

        return to === undefined
          ? []
          : [
              choice<Action<ChatAction, Server>>({
                page: {
                  kind: "share",
                  to,
                  link: `https://example.test/share-${w.step}`,
                  byShortcut,
                  // Through the picker, so the second arrives while it asks
                  file: !byShortcut,
                },
              }),
            ];
      }),
      // Tear-browser stops a stream reaching the page after a press (see the
      // harness), so the runner writes only before one
      ...(quiet && here
        ? [
            // g2's two paragraphs would run together here; it has its own below
            ...chat.messages
              .slice(-3)
              .filter((message) => message.id !== "g2")
              .map((message) =>
                choice<Action<ChatAction, Server>>({
                  server: {
                    kind: "rewrite",
                    session: chat.session,
                    id: message.id,
                    text: `${message.text.replace(/ v\d+$/, "")} v${w.step}`,
                  },
                }),
              ),
            // Often while its first paragraph is selected
            ...(chat.session === "ses_gen"
              ? Array.from({ length: chat.kept === null ? 1 : 12 }, () =>
                  choice<Action<ChatAction, Server>>({
                    server: {
                      kind: "rewrite",
                      session: "ses_gen",
                      id: "g2",
                      text: `g message 2 stays\n\ng message 2 v${w.step}`,
                    },
                  }),
                )
              : []),
            choice<Action<ChatAction, Server>>({
              server: {
                kind: "append",
                session: chat.session,
                id: `n${w.step}`,
              },
            }),
            choice<Action<ChatAction, Server>>({
              server: {
                kind: "rewrite",
                session: "ses_gen",
                id: "g1",
                text: `g message 1 v${w.step}`,
              },
            }),
          ]
        : []),
    ];
  },
  check: (w, snap) => {
    const view = serverView(w, View);
    const { chat } = snap;
    const sections = snap.column.coordinators;
    const mine = sections.find((section) => section.id === chat.coordinator);

    const owned = view.coordinators.find(
      (each) => each.id === chat.coordinator,
    );

    const server = view.sessions[chat.session];
    const asking = chat.worker !== "";

    expect(chat.status === "loading", "chat-has-loaded").toEqual(false);
    expect(chat.status === "none", "chat-without-a-session-shows-none").toEqual(
      chat.session === "",
    );

    // The chat shows the selected coordinator's session, or the picked worker's
    expect(chat.session, "chat-shows-the-selected-session").toEqual(
      asking ? chat.worker : (owned?.session ?? ""),
    );

    expect(chat.view, "header-names-the-view").toEqual(
      asking ? "worker" : "coordinator",
    );

    if (asking) {
      expect(chat.workerOf, "worker-header-names-its-coordinator").toEqual(
        mine?.name ?? "",
      );

      expect(chat.work, "worker-header-names-its-work").toEqual(
        ["ses_w1", "ses_wk"].includes(chat.worker) ? "Wire the chat" : "",
      );
    } else {
      expect(chat.title, "coordinator-header-names-it").toEqual(
        mine?.name ?? "",
      );
    }

    // The composer writes to the chat on show, unless that's an agent that
    // takes no messages: the Upkeep session's subagents, or an ended one
    const written =
      asking &&
      !["ses_sub1", "ses_sub2"].includes(chat.worker) &&
      chat.status !== "ended" &&
      chat.status !== "missing";

    // Always there, saying what Send does when there's no session
    expect(chat.draft !== null, "the-composer-is-always-there").toEqual(true);
    expect(chat.noSession, "no-session-notice-when-it-has-none").toEqual(
      !written && owned?.session === null,
    );

    expect(
      chat.instead,
      "an-agent-that-takes-none-says-where-send-goes",
    ).toEqual(asking && !written);

    expect(
      chat.sendsTo.includes(` ${mine?.name ?? ""}`),
      "send-names-who-it-writes-to",
    ).toEqual(!written);

    // The composer is a card, never a bar: a box of two lines at least, a toolbar under it, and Send
    expect(
      chat.card.toolbar && chat.card.send,
      "the-composer-has-a-toolbar",
    ).toEqual(true);

    // There is no app here, so no speech prompt to offer
    expect(chat.card.voice, "a-browser-has-no-voice-button").toEqual(false);

    expect(
      chat.card.box >= chat.card.line * 2,
      "the-box-is-two-lines-at-least",
    ).toEqual(true);

    expect(
      chat.card.hint.includes(mine?.name ?? ""),
      "the-box-names-who-it-goes-to",
    ).toEqual(true);

    // Where there's no session to ask, assistive technology is told
    if (owned?.session === null)
      expect(chat.card.state, "it-says-it-isnt-running").toEqual("Not running");

    if (chat.typed !== null && chat.draft !== null)
      expect(chat.draft, "unsent-text-survives").toEqual(chat.typed);

    // Anything newer in the box takes Undo away, so it never writes over it
    if (chat.clear === "Undo")
      expect(
        [chat.draft ?? "", chat.files.length],
        "undo-stands-only-over-an-empty-box",
      ).toEqual(["", 0]);

    if (chat.last === "send" || chat.last === "say") {
      // What he sent leaves the box at once, wherever it ends up
      expect(chat.draft, "a-sent-message-leaves-the-composer").toEqual("");

      if (known.includes((written ? chat.worker : owned?.session) ?? "")) {
        expect(chat.note, "a-sent-message-has-no-note").toEqual(null);
        expect(
          chat.pending.includes("failed"),
          "a-sent-message-is-not-shown-as-failed",
        ).toEqual(false);
      } else {
        // Nothing is lost: a message that didn't go stays as a failed bubble with a retry
        expect(
          chat.pending.includes("failed"),
          "a-message-that-didnt-go-stays-as-a-bubble",
        ).toEqual(true);
        expect(chat.note !== null, "a-message-that-didnt-go-says-so").toEqual(
          true,
        );
      }
    }

    // A send's refusal belongs to the coordinator it was sent to, not whichever is selected when it lands
    expect(
      chat.note === null || chat.sent,
      "a-send-note-stays-with-its-coordinator",
    ).toEqual(true);

    // A session at work can be stopped, and Send then has its menu; nothing else shows either
    const lastFollow = view.follows.findLast(
      (each) => each.session === chat.session,
    );

    if (
      lastFollow !== undefined &&
      chat.status === "live" &&
      !view.ended.includes(chat.session)
    )
      expect(
        lastFollow.live,
        "a-chat-is-followed-live-exactly-when-the-setting-is-on",
      ).toEqual(chat.streaming);

    // The suite ends agents as the dashboard does, so the banner names him
    if (chat.banner === "ended" && view.ended.includes(chat.session))
      expect(
        /^You archived this (agent|session) at \d{1,2}:\d{2}/.test(chat.ending),
        "the-banner-says-who-ended-the-session-and-when",
      ).toEqual(true);

    const own =
      (!asking || written) && server !== undefined && chat.status === "live";

    const state = view.states[chat.session];

    if (!own) {
      expect(chat.stop, "no-stop-without-a-live-session-of-its-own").toEqual(
        false,
      );
      expect(
        chat.menu,
        "no-send-menu-without-a-live-session-of-its-own",
      ).toEqual(false);
    } else {
      expect(chat.menu, "the-send-menu-comes-with-stop-and-a-send").toEqual(
        chat.stop && chat.card.sendable,
      );

      // Until a press cuts the page off from the server's changes
      if (snap.inputs === 0)
        expect(chat.stop, "stop-shows-while-the-session-works").toEqual(
          state === "running",
        );
    }

    if (chat.last === "stop") {
      expect(
        view.interrupts.includes(chat.session) || state === "idle",
        "stop-asks-the-worker-to-interrupt-the-turn",
      ).toEqual(true);
      expect(
        view.ended.includes(chat.session),
        "stop-leaves-the-session-open",
      ).toEqual(false);
    }

    // The model button is the coordinator's session's, never an agent's: it says something whenever it's there,
    // and a pick reaches the worker for a coordinator's session, which then holds it as its profile
    if (chat.model.shown)
      expect(
        chat.model.label !== "",
        "the-model-button-says-the-model",
      ).toEqual(true);

    for (const each of view.switches)
      expect(
        ["ses_w1", "ses_wk", "ses_sub1", "ses_sub2"].includes(each.session),
        "a-model-pick-never-switches-an-agent",
      ).toEqual(false);

    const lastSwitch = view.switches.at(-1);

    if (lastSwitch !== undefined && chat.last !== "model")
      expect(
        view.profiles[lastSwitch.session],
        "a-model-pick-is-the-sessions-profile",
      ).toEqual(
        `${lastSwitch.model.providerID}/${lastSwitch.model.id}${lastSwitch.model.variant === undefined ? "" : `#${lastSwitch.model.variant}`}`,
      );

    // A share opens the chat it went to with the link in its box once, unsent, with any sheet closed
    if (chat.last === "share" && chat.share !== null) {
      const { to, link, preselected } = chat.share;

      expect(chat.coordinator, "a-share-opens-the-chat-it-went-to").toEqual(to);
      expect(
        chat.draft?.split(link).length,
        "a-share-lands-in-the-box-once",
      ).toEqual(2);
      expect(
        view.said.some((each) => each.text.includes(link)),
        "a-share-lands-unsent",
      ).toEqual(false);
      expect(snap.sheet, "a-share-closes-the-sheet").toEqual(null);

      if (preselected !== null)
        expect(preselected, "the-picker-starts-on-general").toEqual(
          "option:general",
        );
    }

    // Start fresh and Compact are the coordinator header's, together, and each asks first
    expect(
      chat.header.startFresh,
      "start-fresh-and-compact-show-together",
    ).toEqual(chat.header.compact);

    expect(chat.header.oneRow, "the-header-stays-one-row").toEqual(true);

    if (chat.view !== "" && chat.session !== "") {
      expect(
        chat.header.foldButton,
        "expand-all-is-a-header-button-only-in-a-wide-window",
      ).toEqual(!chat.header.narrow);
      expect(
        chat.header.foldItem,
        "expand-all-is-in-the-menu-only-in-a-narrow-window",
      ).toEqual(chat.header.narrow);
    }

    if (chat.view !== "coordinator")
      expect(
        chat.header.startFresh,
        "no-start-fresh-in-a-worker's-chat",
      ).toEqual(false);

    if (chat.last === "header-button") {
      expect(
        chat.header.asked !== null &&
          (chat.header.asked.startsWith("Start fresh with ") ||
            chat.header.asked.startsWith("Compact ")),
        "a-header-button-asks-before-it-does-anything",
      ).toEqual(true);
      expect(
        snap.rpcCalls["coordinators.checkpoint"] ?? 0,
        "cancelling-the-question-asks-nothing-of-the-server",
      ).toEqual(0);
      expect(
        snap.rpcCalls["sessions.compact"] ?? 0,
        "cancelling-the-question-compacts-nothing",
      ).toEqual(0);
    }

    // Files are held until they're sent, whether or not a session is running
    if (chat.last === "attach" || chat.last === "paste")
      expect(chat.files.length > 0, "an-attached-file-is-held").toEqual(true);

    if (chat.last === "paste")
      expect(
        chat.files.some((name) => /^pasted-image-\d+\.png$/.test(name)),
        "a-pasted-image-is-named-and-held",
      ).toEqual(true);

    if (
      (chat.last === "send" || chat.last === "say" || chat.last === "steer") &&
      chat.sentFiles !== null &&
      chat.sentFiles.length > 0
    ) {
      expect(chat.files, "sent-files-leave-the-composer").toEqual([]);

      // The message carries them to the session, or is still a bubble that shows them
      if (known.includes(owned?.session ?? ""))
        expect(
          chat.sentFiles.every(
            (name) =>
              chat.bubbleFiles.includes(name) ||
              view.said.some((each) => each.files.includes(name)),
          ),
          "a-message-carries-its-files",
        ).toEqual(true);
    }

    if (chat.last === "steer" && known.includes(owned?.session ?? "")) {
      const last = view.said.at(-1);

      // Out through the outbox in its own time: still a bubble, or already sent as a steer
      expect(
        chat.pending.length > 0 || last?.steer === true,
        "steer-goes-out-as-a-steer",
      ).toEqual(true);

      if (last?.steer === true)
        expect(last.files, "steer-carries-the-files-that-were-held").toEqual(
          chat.sentFiles ?? [],
        );
    }

    // Nothing else has the focus before the first press, so the composer does
    if (snap.inputs === 0 && snap.sheet === null && chat.last === "")
      expect(
        chat.focused,
        "the-composer-is-focused-when-the-page-opens",
      ).toEqual(true);

    // What's drawn is the server's transcript
    if (chat.session === "") {
      expect(chat.messages.length, "no-session-draws-no-messages").toEqual(0);
    } else if (server === undefined) {
      expect(chat.status, "a-session-no-worker-runs-is-unreachable").toEqual(
        "unreachable",
      );
      expect(
        chat.messages.length,
        "unreachable-session-draws-no-messages",
      ).toEqual(0);
      // Even under the row saying which session it continues from
      expect(
        chat.emptyNote?.startsWith("Its messages"),
        "unreachable-session-says-why-it-is-empty",
      ).toEqual(true);
    } else {
      const order = server.map((each) => each.id);
      const drawn = chat.messages.map((each) => each.id);

      expect(
        drawn.every((id) => order.includes(id)),
        "only-the-servers-messages-are-drawn",
      ).toEqual(true);

      expect(drawn, "messages-are-drawn-in-the-servers-order").toEqual(
        order.filter((id) => drawn.includes(id)),
      );

      for (const message of chat.messages) {
        const wrote = server.find((each) => each.id === message.id);

        expect(message.text, `${message.id}-shows-the-servers-text`).toEqual(
          plain(wrote?.text ?? ""),
        );

        // A rewrite changes that message in place, and a message nothing rewrote isn't touched
        const version = Number(/ v(\d+)$/.exec(message.text)?.[1] ?? "0");

        expect(
          message.edits <= version,
          `${message.id}-changes-only-when-it-is-rewritten`,
        ).toEqual(true);
      }

      const atBottom =
        chat.clientHeight > 0 &&
        chat.scrollHeight - chat.scrollTop - chat.clientHeight < 48;

      const newest = server.at(-1);

      if (atBottom && newest !== undefined)
        expect(drawn.at(-1), "new-output-is-followed-at-the-bottom").toEqual(
          newest.id,
        );

      if (chat.session === "ses_w1") {
        expect(
          chat.heldLinks,
          "a-message-that-asked-him-links-to-decisions",
        ).toEqual([view.asked]);

        // A message that carried a picture draws it as a thumbnail, and its [Image 1] as a link to it
        if (drawn.includes("w1b"))
          expect(
            chat.pictures,
            "a-message-with-a-picture-draws-its-thumbnail-and-links-its-mention",
          ).toEqual([{ message: "w1b", thumbs: 1, links: ["Image 1"] }]);

        // Its tool-only step is a row in its turn, not a bubble of its own
        // (until a rewrite gives it words, which then splits its work around them)
        if (drawn.includes("w2") && drawn.includes("w3"))
          expect(
            chat.groups.length,
            `a-tool-only-step-is-one-work-row-in-its-turn (${chat.groups.join(",")} of ${drawn.join(",")})`,
          ).toEqual(drawn.includes("w2b") ? 2 : 1);
      }

      expect(chat.details, "the-transcript-has-no-bare-details").toEqual(0);
    }

    if (chat.messages.some((message) => message.id === chat.kept?.message))
      expect(
        chat.kept?.selected,
        "selected-words-stay-selected-as-the-reply-updates",
      ).toEqual(chat.kept?.words);

    if (chat.opened !== null) {
      expect(chat.opened.names, "the-viewer-has-the-messages-pictures").toEqual(
        chat.opened.thumbs,
      );
      expect(chat.opened.at, "the-viewer-opens-on-the-pressed-one").toEqual(
        chat.opened.pressed,
      );
    }

    // A fresh session continues an ended one, and the ended one reads as ended
    // (the divider is the transcript's first row, so it's drawn only at the top of it)
    if (chat.divider !== null)
      expect(chat.divider, "divider-links-the-session-it-replaces").toEqual(
        new Map([
          ["ses_up", "ses_up_old"],
          ["ses_ke", "ses_ke_old"],
        ]).get(chat.session) ?? "",
      );

    if (
      chat.session === "ses_up" &&
      chat.scrollTop === 0 &&
      chat.messages[0]?.id === "m1"
    )
      expect(chat.divider, "divider-opens-the-transcript-it-continues").toEqual(
        "ses_up_old",
      );

    if (chat.session === "ses_up_old") {
      expect(chat.banner, "an-ended-session-is-shown-as-ended").toEqual(
        "ended",
      );
      expect(chat.successor, "an-ended-session-links-its-successor").toEqual(
        "ses_up",
      );
    }

    expect(chat.backs, "a-worker-has-one-back-and-a-coordinator-none").toEqual(
      chat.view === "worker" ? 1 : 0,
    );

    if (chat.view === "worker")
      expect(chat.backFirst, "the-back-chevron-starts-the-title-row").toEqual(
        true,
      );

    if (chat.last === "held-link")
      expect(snap.sheet, "a-held-link-opens-decisions").toEqual("decisions");

    if (chat.last === "github-link")
      expect(snap.sheet, "a-commit-link-opens-commits").toEqual("commits");

    if (chat.last === "link-trip" && chat.linkTrip !== null) {
      const { before, opened, back, after } = chat.linkTrip;

      expect(opened.sheet, "a-commit-link-opens-commits").toEqual("commits");
      expect(back.sheet, "back-closes-the-sheet-a-link-opened").toEqual(null);
      expect(back.chat, "back-keeps-the-chat").toEqual(before.chat);
      expect(after.sheet, "escape-closes-the-sheet-a-link-opened").toEqual(
        null,
      );
      expect(
        after.length - before.length <= 1,
        "opening-and-closing-adds-one-history-entry-at-most",
      ).toEqual(true);
    }

    // The agents a session started are cards in its transcript, and only there
    const started = chat.agents.flatMap((row) => row.cards);
    const startedIds = started.map((card) => card.id).toSorted();
    const expectedCards = cards.get(chat.session) ?? [];

    // A message that says it started an agent has the card right after it, whatever the clock says
    for (const row of chat.agents)
      if (
        row.cards.some((card) => card.id === "ses_sub1") &&
        chat.messages.some((message) => message.id === "m10")
      )
        expect(
          row.after,
          "the-card-is-right-after-the-message-that-started-it",
        ).toEqual("m10");

    // What a session reports it's doing, and the share of its window used, are on its row
    for (const row of sections.flatMap((section) => section.sessions)) {
      const mark = view.marks[row.id];
      const state = view.states[row.id];

      if (mark === undefined || row.state === "permission") continue;

      expect(
        row.count,
        `${row.id}-row-says-how-much-context-it-has-used`,
      ).toEqual(mark.contextPct < 0 ? "" : `${mark.contextPct}%`);

      expect(
        row.chip.endsWith(` · ${mark.activity}`) || mark.activity === "",
        `${row.id}-row-names-the-tool-it-is-running`,
      ).toEqual(true);

      expect(
        row.chip.includes(" · "),
        `${row.id}-row-names-a-tool-only-while-it-runs-one`,
      ).toEqual(state === "running" && mark.activity !== "");
    }

    // The coordinator's own session's context use is on its row, beside the unread count when it has one
    for (const section of sections) {
      const own = view.coordinators.find(
        (each) => each.id === section.id,
      )?.session;

      if (own === null || own === undefined || view.ended.includes(own))
        continue;

      const mark = view.marks[own];

      if (mark === undefined) continue;

      expect(
        section.count.split(" · ").find((part) => part.endsWith("%")) ?? "",
        `${section.id}-row-says-how-much-context-its-session-has-used`,
      ).toEqual(mark.contextPct < 0 ? "" : `${mark.contextPct}%`);
    }

    expect(
      started.every((card) => expectedCards.includes(card.id)),
      "only-the-agents-it-started-are-cards",
    ).toEqual(true);

    // A card's link carries the agent's session, so a new tab or a copied link opens its chat
    for (const card of started)
      expect(
        new URL(card.href, "http://upkeep.invalid").searchParams.get("session"),
        `${card.id}-card-links-its-own-chat`,
      ).toEqual(card.id);

    // What a card says is what the left column's row for the same agent says
    for (const card of started) {
      const row = sections
        .flatMap((section) => section.sessions)
        .find((each) => each.id === card.id);

      if (row !== undefined) {
        expect(card.state, `${card.id}-card-says-what-the-column-says`).toEqual(
          row.state,
        );

        // Its repository's name too: the card is badged as the row is
        expect(
          card.title,
          `${card.id}-card-is-named-as-the-column-names-it`,
        ).toEqual(row.label);
      }
    }

    // A card follows its agent's tool as its row does, as the agent changes it
    for (const card of [...started, ...(chat.line?.cards ?? [])]) {
      const mark = view.marks[card.id];

      if (mark === undefined || card.state === "permission") continue;

      if (card.state === "ended") continue;

      expect(
        card.chip.endsWith(` · ${mark.activity}`) || mark.activity === "",
        `${card.id}-card-names-the-tool-its-agent-is-running`,
      ).toEqual(true);

      expect(
        card.chip.includes(" · "),
        `${card.id}-card-names-a-tool-only-while-its-agent-runs-one`,
      ).toEqual(view.states[card.id] === "running" && mark.activity !== "");
    }

    // A card says when an agent under it waits on a permission, as the column nests it
    const waiting = (id: string) =>
      !view.ended.includes(id) &&
      view.permissions.some((each) => each.session === id);

    const waitingUnder = (id: string) =>
      (under.get(id) ?? []).filter(waiting).length;

    for (const card of started)
      expect(
        card.below !== "",
        `${card.id}-card-says-when-an-agent-under-it-waits`,
      ).toEqual(waitingUnder(card.id) > 0);

    checkLine(w, chat, view.ended, (id) => waiting(id) || waitingUnder(id) > 0);

    // A fold counts agents, never prompts, and names the ended ones
    for (const row of chat.agents)
      if (row.folded !== null && row.open) {
        const asking = row.cards.filter(
          (card) => waiting(card.id) || waitingUnder(card.id) > 0,
        ).length;

        const ended = row.cards.filter((card) =>
          view.ended.includes(card.id),
        ).length;

        const parts = row.summary === "" ? [] : row.summary.split(" · ");

        expect(
          parts.find((part) => part.endsWith("on a permission")) ?? "",
          "a-fold-counts-the-agents-on-a-permission",
        ).toEqual(asking === 0 ? "" : `${asking} on a permission`);

        expect(
          parts.find((part) => part.endsWith("ended")) ?? "",
          "a-fold-names-the-agents-that-ended",
        ).toEqual(ended === 0 ? "" : `${ended} ended`);
      }

    expect(
      new Set(startedIds).size === startedIds.length,
      "an-agent-is-one-card",
    ).toEqual(true);

    for (const row of chat.agents)
      if (row.folded !== null) {
        expect(row.folded >= 3, "a-fold-is-for-three-or-more-agents").toEqual(
          true,
        );

        if (row.open)
          expect(row.cards.length, "an-open-fold-shows-its-cards").toEqual(
            row.folded,
          );
      }

    const following =
      chat.clientHeight > 0 &&
      chat.scrollHeight - chat.scrollTop - chat.clientHeight < 48;

    // Started after the last message, the cards close the transcript, so they're drawn once it's followed
    if (following && expectedCards.length > 0 && chat.messages.length > 0) {
      const drawn = chat.agents.reduce(
        (sum, row) => sum + (row.folded ?? row.cards.length),
        0,
      );

      expect(drawn, "every-agent-it-started-is-drawn").toEqual(
        expectedCards.length,
      );
    }

    // A permission from this session or any agent under it is at the foot,
    // answered there; while the Needs-you column is away, every one is
    const open = view.permissions;
    const mineBelow = below.get(chat.session) ?? [chat.session];

    const wanted = open
      .filter((each) => chat.foot.pinned || mineBelow.includes(each.session))
      .map((each) => each.id)
      .toSorted();

    expect(
      chat.foot.items.map((item) => item.id).toSorted(),
      chat.foot.pinned
        ? "the-foot-holds-every-open-permission-when-the-column-is-away"
        : "the-foot-holds-the-permissions-of-the-chat-and-its-agents",
    ).toEqual(wanted);

    for (const item of chat.foot.items) {
      expect(
        item.answers,
        "a-foot-permission-offers-the-three-allows-and-deny",
      ).toEqual(["allow-always", "allow-for", "allow-once", "deny"]);

      const asked = open.find((each) => each.id === item.id);

      expect(
        item.text.includes(commands.get(asked?.session ?? "") ?? "?"),
        "a-foot-permission-shows-the-command",
      ).toEqual(true);
    }

    if (chat.last === "agent")
      expect(
        chat.worker !== "" && chat.session === chat.worker,
        "pressing-an-agent-opens-its-chat",
      ).toEqual(true);

    // Browser Back from an agent's chat returns to the chat he came from, and Forward goes back
    if (chat.last === "trip" && chat.trip !== null) {
      const [coordinator = ""] = chat.trip.before.split("/");
      const opened = `${coordinator}/${chat.trip.id}`;

      expect(chat.trip.opened, "a-card-opens-its-agents-chat").toEqual(opened);
      expect(chat.trip.back, "browser-back-returns-to-the-chat-before").toEqual(
        chat.trip.before,
      );
      expect(
        chat.trip.forward,
        "browser-forward-returns-to-the-agents-chat",
      ).toEqual(opened);
    }

    // He's back where he left it, or at the bottom if that's where he was
    if (chat.returned !== null && chat.clientHeight > 0) {
      if (chat.returned.pinned)
        expect(
          chat.scrollHeight - chat.scrollTop - chat.clientHeight < 64,
          `switching-back-restores-the-bottom ${chat.scrollHeight - chat.scrollTop - chat.clientHeight}`,
        ).toEqual(true);
      else {
        // What he sees: the row he was reading is where it was, to within a few pixels, unless a rewrite regrouped it away
        if (chat.returned.row?.now != null)
          expect(
            Math.abs(chat.returned.row.now - chat.returned.row.was) <= 8,
            `switching-back-keeps-the-row-he-was-reading-in-place ${chat.returned.row.key} ${chat.returned.row.was} -> ${chat.returned.row.now}`,
          ).toEqual(true);

        expect(
          Math.abs(chat.scrollTop - chat.returned.top) <= slack,
          "switching-back-restores-the-scroll-position",
        ).toEqual(true);
      }
    }

    // Opening Kestrel reads its unread messages, once each (the others'
    // reads count too, since the permissions wake their own coordinators)
    const kestrel = sections.find((section) => section.id === "kestrel");
    const reads = snap.rpcCalls["coordinators.markRead"] ?? 0;

    if (kestrel !== undefined) {
      if (kestrel.unread > 0)
        expect(
          view.kestrelUnread > 0,
          "unread-stays-until-its-chat-is-opened",
        ).toEqual(true);

      if (chat.coordinator === "kestrel" && !chat.typedAny)
        expect(kestrel.unread, "opening-a-chat-reads-its-messages").toEqual(0);
    }

    expect(
      reads <= view.messageCount,
      "each-unread-message-is-marked-read-once",
    ).toEqual(true);
    expect(
      snap.rpcCalls["sessions.transcript"] !== undefined,
      "the-transcript-is-read-from-the-server",
    ).toEqual(true);
  },
});
