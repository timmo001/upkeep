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
 * the page's first press, as the harness explains.
 */
import { choice, expect } from "@anomaly/tear/mbt";
import {
  CoordinatorId,
  MachineId,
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
import { connect, type Line, read, write } from "./chat/standin.ts";
import { areaTest, type ChatAction } from "./chat/suite.ts";
import { type Action, launchers, serverView } from "./system-harness.ts";

const session = (id: string) => SessionId.make(id);

const coordinator = (id: string) => CoordinatorId.make(id);

const link = (
  id: string,
  title: string,
  role: Role,
  owner: { readonly coordinator?: string; readonly work?: WorkId },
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
const known = ["ses_gen", "ses_up", "ses_up_old", "ses_gw", "ses_w1"];

const lines = (prefix: string, count: number): ReadonlyArray<Line> =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${index + 1}`,
    role: index % 2 === 0 ? "user" : "assistant",
    text: `${prefix} message ${index + 1} v0`,
  }));

const seed = Effect.gen(function* () {
  const asked = yield* Effect.flatMap(Held.Service, (held) =>
    held.hold({
      key: "chat-asked",
      kind: "decision",
      coordinator: coordinator("upkeep"),
      title: "Which colour should the bar be?",
      summary: "A worker asked him",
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

  yield* link("ses_w1", "Build the chat", "builder", { work: work.id });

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

  yield* connect([
    [session("ses_gen"), lines("g", 3)],
    [session("ses_up"), lines("m", 60)],
    [session("ses_up_old"), lines("o", 3)],
    [session("ses_gw"), []],
    [
      session("ses_w1"),
      [
        { id: "w1", role: "user", text: "Build the chat v0" },
        {
          id: "w2",
          role: "assistant",
          text: "**Started** on `chat/index.ts` v0",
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
  | { readonly kind: "append"; readonly session: string; readonly id: string };

const act = (change: Server) =>
  Effect.gen(function* () {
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

  return {
    sessions: Object.fromEntries(transcripts),
    coordinators: coordinators.map((each) => ({
      id: each.id,
      session: each.session ?? null,
    })),
    asked: asked[0]?.id ?? "",
  };
});

/** What the page draws of a message's markdown source: its text, without the marks. */
const plain = (text: string) => text.replaceAll("*", "").replaceAll("`", "");

/** How far the scroll position may differ from where it was left: rows measured after the move shift it a little. */
const slack = 160;

export default areaTest<Server>({
  id: "chat",
  maxSteps: 12,
  seed,
  act,
  observe,
  choices: (w, snap) => {
    const { chat } = snap;
    const sections = snap.column.coordinators;
    const mine = sections.find((section) => section.id === chat.coordinator);
    const typing = `draft for ${chat.coordinator}`;
    const quiet = snap.inputs === 0;
    const here = known.includes(chat.session);

    return [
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
      ...(chat.divider === null
        ? []
        : [choice<Action<ChatAction, Server>>({ page: { kind: "divider" } })]),
      ...(chat.successor === null
        ? []
        : [
            choice<Action<ChatAction, Server>>({ page: { kind: "successor" } }),
          ]),
      // Tear-browser stops a stream reaching the page after a press (see the
      // harness), so the runner writes only before one
      ...(quiet && here
        ? [
            ...chat.messages.slice(-3).map((message) =>
              choice<Action<ChatAction, Server>>({
                server: {
                  kind: "rewrite",
                  session: chat.session,
                  id: message.id,
                  text: `${message.text.replace(/ v\d+$/, "")} v${w.step}`,
                },
              }),
            ),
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
        chat.worker === "ses_w1" ? "Wire the chat" : "",
      );
    } else {
      expect(chat.title, "coordinator-header-names-it").toEqual(
        mine?.name ?? "",
      );
    }

    // The composer is always the coordinator's: always there, saying what Send does when it has no session
    expect(chat.draft !== null, "the-composer-is-always-there").toEqual(true);
    expect(chat.noSession, "no-session-notice-when-it-has-none").toEqual(
      owned?.session === null,
    );

    // The composer is a card, never a bar: a box of two lines at least, a toolbar under it naming who it goes to, and Send
    expect(
      chat.card.toolbar && chat.card.send,
      "the-composer-has-a-toolbar",
    ).toEqual(true);

    expect(
      chat.card.box >= chat.card.line * 2,
      "the-box-is-two-lines-at-least",
    ).toEqual(true);

    expect(chat.card.to, "the-toolbar-names-who-it-goes-to").toEqual(
      mine?.name ?? "",
    );

    // Where there's no session to ask, the chip says so
    if (owned?.session === null)
      expect(chat.card.state, "the-chip-says-it-isnt-running").toEqual(
        "Not running",
      );

    if (chat.typed !== null && chat.draft !== null)
      expect(chat.draft, "unsent-text-survives").toEqual(chat.typed);

    if (chat.last === "send" || chat.last === "say") {
      // What he sent leaves the box at once, wherever it ends up
      expect(chat.draft, "a-sent-message-leaves-the-composer").toEqual("");

      if (known.includes(owned?.session ?? "")) {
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

    // A fresh session continues an ended one, and the ended one reads as ended
    // (the divider is the transcript's first row, so it's drawn only at the top of it)
    if (chat.divider !== null)
      expect(chat.divider, "divider-links-the-session-it-replaces").toEqual(
        chat.session === "ses_up" ? "ses_up_old" : "",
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

    if (chat.last === "held-link")
      expect(snap.sheet, "a-held-link-opens-decisions").toEqual("decisions");

    // He's back where he left it, or at the bottom if that's where he was
    if (chat.returned !== null && chat.clientHeight > 0) {
      if (chat.returned.pinned)
        expect(
          chat.scrollHeight - chat.scrollTop - chat.clientHeight < 64,
          "switching-back-restores-the-bottom",
        ).toEqual(true);
      else
        expect(
          Math.abs(chat.scrollTop - chat.returned.top) <= slack,
          "switching-back-restores-the-scroll-position",
        ).toEqual(true);
    }

    // Opening Kestrel reads its unread messages, once each
    const kestrel = sections.find((section) => section.id === "kestrel");
    const reads = snap.rpcCalls["coordinators.markRead"] ?? 0;

    if (kestrel !== undefined) {
      if (kestrel.unread > 0)
        expect(reads, "unread-stays-until-its-chat-is-opened").toEqual(0);

      if (chat.coordinator === "kestrel")
        expect(kestrel.unread, "opening-a-chat-reads-its-messages").toEqual(0);
    }

    expect(reads <= 2, "each-unread-message-is-marked-read-once").toEqual(true);
    expect(
      snap.rpcCalls["sessions.transcript"] !== undefined,
      "the-transcript-is-read-from-the-server",
    ).toEqual(true);
  },
});
