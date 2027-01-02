/**
 * The Light suite: Just ask, the page a light token gets, opened as the
 * Android app opens it, while its token is switched between light and full.
 *
 * Actions: switch the token's kind, reload (the only one offered until the
 * page has followed a switch), resize, store a request and its reply for this
 * token, send what's in the box with a picture and a PDF from the composer's
 * picker, save a PDF, start from scratch, tell the page the server's build
 * changed, share a link with it: to the app (with and without a sharing
 * shortcut's id) or through the web app's share target, press the box's way
 * between typing and voice or its Tap to speak, with words heard or none, and
 * reload in an app built before speech or since, store a reply with
 * suggestions, and open Ideas to pick a suggestion, pick from a starter or
 * close it; open a second tab while one message is sending and one waiting,
 * then close a tab mid-send; with a full token, follow the Just ask shortcut
 * and press its way back to the dashboard.
 * Invariants: a second tab never shows or resends what the first is sending,
 * and a closed tab's message comes back as failed in the next one;
 * a reload draws the page the token now gets, and until one the
 * light page is the one drawn; a light page never has the full shell defined
 * around it, never names Upkeep, General or Assistant (its title, its thread,
 * its box, its speech prompt and its reload prompt), labels a reply `Reply`,
 * has no way to the dashboard and gives the launcher the one `Just ask`
 * shortcut; a connected one has Ideas in Send's place only while its box is
 * empty with nothing attached, counts a reply's suggestions until Ideas is
 * opened on it, after a reload too, and a pick fills the box and sends
 * nothing; it has each link
 * shared with it once in its box until sent, shows what was sent with a
 * message as a picture and a name with its size, after a reload too, saves a
 * file through the app, and once started from scratch never shows the stored
 * thread again; its box is by voice or typed as last chosen, after a reload
 * too, words heard join the draft and nothing is sent by them, and an app
 * built before speech has neither button; a full token's Just ask is a page of
 * its own on a phone, with Dashboard and no Sign out, and a sheet over the
 * dashboard on a wider screen; its dashboard keeps Upkeep's title, and it keeps
 * the manifest's four shortcuts, followed only by the ones that share with a
 * coordinator.
 */
import { choice, expect } from "@anomaly/tear/mbt";
import { CurrentCaller } from "@upkeep/api/auth";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import {
  CoordinatorId,
  MachineId,
  RequestId,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import * as Machines from "@upkeep/api/machines/Service";
import { protocol } from "@upkeep/api/protocol";
import * as Requests from "@upkeep/api/requests/Service";
import * as SessionsService from "@upkeep/api/sessions/Service";
import { State as WorkState } from "@upkeep/api/work/Schema";
import * as Work from "@upkeep/api/work/Service";
import { Effect, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { Files } from "@upkeep/system-test/harness";
import { drive, sheetTest, type Step, step } from "./search/suite.ts";
import {
  appInitScript,
  checkVoicePress,
  pressVoice,
  serverView,
  VoicePress,
} from "./system-harness.ts";

const Scope = Schema.Literals(["light", "dashboard"]);

const ServerView = Schema.Struct({
  scope: Scope,
  /** The person's messages on the page's thread, and what each has had. */
  requests: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      answered: Schema.Boolean,
      work: Schema.NullOr(WorkState),
    }),
  ),
});

/** What a message whose reply started work says, by where the work is. */
const workWords = {
  backlog: "Request sent",
  todo: "Request sent",
  "in-progress": "Being worked on",
  review: "Being worked on",
  done: "Ready",
} satisfies Record<typeof WorkState.Type, string>;

/** The messages the suite writes straight to the store, which nothing follows. */
const written = /^req_\d$/;

const ViewSchema = Schema.Struct({
  /** Whether the page is still waiting for the server, so there's nothing to check yet. */
  asking: Schema.Boolean,
  /** Whether files, a send or a start from scratch are still on their way. */
  busy: Schema.Boolean,
  /** Send is still greyed after a send, with Ideas not back in its place yet. */
  justSent: Schema.Boolean,
  /** Whether the page says something went wrong. */
  problem: Schema.Boolean,
  shown: Schema.NullOr(Scope),
  /** The token's kind at the last reload, so the kind that load must have drawn. */
  reloadedAs: Schema.NullOr(Scope),
  /** Whether the full shell was defined while its element was in this document. */
  shellDrawn: Schema.Boolean,
  title: Schema.String,
  /** Everything the light page reads as, its box's hint and reload prompt included. */
  text: Schema.String,
  replyLabels: Schema.Array(Schema.String),
  /** Whether it's joined to the server, so Start from scratch can be pressed. */
  connected: Schema.Boolean,
  /** What the box's Ideas button says, where it's there instead of Send. */
  ideas: Schema.NullOr(Schema.String),
  /** What it should say. */
  expected: Schema.String,
  /** How many files are waiting in the box. */
  chips: Schema.Int,
  /** The words in the open Ideas list. */
  offered: Schema.String,
  /** What a pick did, where that isn't filling the box and no more. */
  pickWrong: Schema.NullOr(Schema.String),
  messages: Schema.Int,
  /** Each of the person's messages drawn, by id, and the status on it. */
  statuses: Schema.Array(
    Schema.Struct({ id: Schema.String, status: Schema.NullOr(Schema.String) }),
  ),
  /** How many sends with files are on the thread since it last started from scratch. */
  attached: Schema.Int,
  pictures: Schema.Int,
  /** How many of the pictures it sent this page load has asked the server for. */
  refetched: Schema.Int,
  files: Schema.Array(Schema.String),
  replyPictures: Schema.Array(Schema.String),
  replyFiles: Schema.Array(Schema.String),
  opened: Schema.NullOr(Schema.String),
  saves: Schema.Int,
  /** How many files were asked to be saved. */
  asked: Schema.Int,
  startedFresh: Schema.Boolean,
  /** The box's text, and the links shared to the light page. */
  box: Schema.String,
  shared: Schema.Array(Schema.String),
  /** Whether the app answering is one built before speech. */
  oldApp: Schema.Boolean,
  /** Whether the box has its way to voice and back, is by voice now, and was last chosen so. */
  swap: Schema.Boolean,
  voice: Schema.Boolean,
  chosenVoice: Schema.Boolean,
  /** How many links General's drawn replies hold, on the page or in its sheet. */
  replyLinks: Schema.Int,
  /** What a press on one did, where that isn't what its token should get. */
  linkWrong: Schema.NullOr(Schema.String),
  /** The last press of a voice button. */
  press: Schema.NullOr(VoicePress),
  shortcuts: Schema.Array(
    Schema.Struct({ label: Schema.String, path: Schema.String }),
  ),
  /** Whether a full token's Just ask is drawn as a page of its own, and whether its box's page is still loading. */
  simple: Schema.Boolean,
  drawing: Schema.Boolean,
  /** The address's `view` and `sheet`, and whether the dashboard's Just ask sheet is open. */
  addressed: Schema.Struct({
    view: Schema.NullOr(Schema.String),
    sheet: Schema.NullOr(Schema.String),
  }),
  sheetOpen: Schema.Boolean,
  /** Whether the page on its own has the way back to the dashboard, and Sign out. */
  toDashboard: Schema.Boolean,
  signOut: Schema.Boolean,
  /** How many places hold the words of the last send that failed. */
  unsent: Schema.NullOr(Schema.Int),
  /** The next step of the tabs' turn, while one is being taken. */
  tabs: Schema.NullOr(Schema.Int),
  tabsWrong: Schema.NullOr(Schema.String),
  /** The box's hint, while it's typed in. */
  prompt: Schema.NullOr(Schema.String),
});

type Action =
  | {
      readonly kind: "reload";
      readonly as: typeof Scope.Type;
      /** In an app built before speech, or since. */
      readonly oldApp?: boolean;
    }
  | {
      readonly kind: "voice";
      readonly press: "swap" | "speak";
      readonly heard: string | null;
    }
  | { readonly kind: "attach" }
  | { readonly kind: "ask" }
  /** A send that never leaves the device, then Retry or Edit on what stays. */
  | { readonly kind: "unsent"; readonly press: "retry" | "edit" }
  | { readonly kind: "save" }
  | { readonly kind: "open-picture" }
  | { readonly kind: "start-fresh" }
  | { readonly kind: "new-build" }
  | { readonly kind: "just-ask" }
  | { readonly kind: "press-link" }
  | { readonly kind: "to-dashboard" }
  /** A second tab opened mid-send (from 0) or one closed mid-send (from 10), a step at a time. */
  | { readonly kind: "tabs"; readonly at: number }
  | {
      readonly kind: "ideas";
      readonly pick: "reply" | "starter" | "none";
    }
  | {
      readonly kind: "share";
      readonly shortcutId?: string;
      /** Through the installed web app's share target, which loads the page with it. */
      readonly byAddress: boolean;
      /** With a file: one share fills the box, a second joins it. */
      readonly file?: boolean;
    };

type Act =
  | { readonly kind: "scope"; readonly scope: typeof Scope.Type }
  | {
      readonly kind: "thread";
      readonly suggests?: boolean;
      /** Adds a reply of two pictures and another file. */
      readonly pictured?: boolean;
    }
  /** Answers the newest message with no reply yet, starting work or not. */
  | { readonly kind: "answer"; readonly work: boolean }
  /** Moves on the work one of those replies started. */
  | { readonly kind: "move-work" };

/** The person's messages on the page's thread, those it sent itself first. */
const asked = Effect.gen(function* () {
  const token = yield* paired;
  const sql = yield* SqlClient.SqlClient;
  const work = yield* Work.Service;

  const rows = yield* sql<{
    readonly id: string;
    readonly answers: number;
    readonly work: string | null;
  }>`SELECT r.id AS id,
    (SELECT count(*) FROM requests a WHERE a.reply_to = r.id AND a.interim = 0) AS answers,
    (SELECT a.work FROM requests a WHERE a.reply_to = r.id AND a.work IS NOT NULL LIMIT 1) AS work
    FROM requests r
    WHERE r.author = 'person' AND r.thread = ${token.id} AND r.cleared = 0
    ORDER BY length(r.id) DESC, r.id DESC`;

  return yield* Effect.forEach(rows, (row) =>
    Effect.gen(function* () {
      const linked =
        row.work === null
          ? undefined
          : yield* work.get({ work: WorkId.make(row.work) });

      return {
        id: row.id,
        answered: row.answers > 0,
        work: linked?.state ?? null,
        linked,
      };
    }),
  );
});

/** The page's own token: the one that's light or full, not a worker's. */
const paired = Effect.gen(function* () {
  const tokens = yield* (yield* Infra.Service).tokens();

  const found = tokens.find(
    (token) => token.scope === "light" || token.scope === "dashboard",
  );

  return found ?? (yield* Effect.die("The page's token is gone"));
});

/**
 * The page's token starts light, as a reload after a switch doesn't always get
 * its answer here; and General has a session on a machine that's away, so a
 * request is kept for it. It's the page's own sign-in that makes it light: a
 * sign-in that may be the user's can't be lowered by a call that names none.
 */
const seed = Effect.gen(function* () {
  const general = CoordinatorId.make("general");
  const session = SessionId.make("ses_general");
  const token = yield* paired;

  yield* (yield* Infra.Service)
    .setTokenScope({ id: token.id, scope: "light" })
    .pipe(
      Effect.provideService(CurrentCaller, {
        token: token.id,
        scope: token.scope,
      }),
    );
  yield* Machines.Service.use((machines) =>
    machines.hello({
      machine: MachineId.make("away"),
      protocol,
      version: "0.0.0-test",
      instance: "away-process",
      capabilities: {
        os: "linux",
        arch: "x64",
        runners: [],
        tools: [],
        steps: [],
      },
    }),
  );
  yield* SessionsService.Service.use((sessions) =>
    sessions.link({
      session,
      coordinator: general,
      role: "coordinator",
      machine: MachineId.make("away"),
      runner: "headless",
      directory: "/work",
    }),
  );
  yield* Coordinators.Service.use((coordinators) =>
    coordinators.attachSession({ coordinator: general, session }),
  );
});

const act = (action: Act) =>
  Effect.gen(function* () {
    const token = yield* paired;

    if (action.kind === "scope") {
      yield* (yield* Infra.Service).setTokenScope({
        id: token.id,
        scope: action.scope,
      });

      return;
    }

    if (action.kind === "answer") {
      const open = (yield* asked).find((each) => !each.answered);

      if (open === undefined) return;

      const started = action.work
        ? yield* (yield* Work.Service).create({
            kind: "task",
            title: "The porch light",
            stages: [],
            coordinator: CoordinatorId.make("general"),
          })
        : undefined;

      yield* (yield* Requests.Service).reply({
        request: RequestId.make(open.id),
        text: "Here you go.",
        ...(started !== undefined && { work: started.id }),
      });

      return;
    }

    if (action.kind === "move-work") {
      const moving = (yield* asked).find(
        (each) => each.linked !== undefined && each.work !== "done",
      )?.linked;

      if (moving === undefined) return;

      yield* (yield* Work.Service).update({
        work: moving.id,
        patch: {
          state: moving.state === "in-progress" ? "done" : "in-progress",
        },
      });

      return;
    }

    const sql = yield* SqlClient.SqlClient;

    for (const [n, author, text] of [
      [1, "person", "The porch light is off"],
      [
        2,
        "general",
        "It's back on. [The change](https://github.com/acme/thing/commit/abc1234)",
      ],
      [3, "person", "It's off again"],
    ] as const)
      yield* sql`INSERT OR IGNORE INTO requests (id, thread, author, text, at)
        VALUES (${`req_${n}`}, ${token.id}, ${author}, ${text}, ${`2026-01-01T12:0${n}:00.000Z`})`;

    if (action.suggests === true)
      yield* sql`INSERT OR IGNORE INTO requests (id, thread, author, text, at, suggestions)
        VALUES (${"req_4"}, ${token.id}, ${"general"}, ${"Shall I widen it?"}, ${"2026-01-01T12:04:00.000Z"}, ${JSON.stringify(["Yes, widen it", "Show me the clip"])})`;

    if (action.pictured === true) yield* picturedReply(token.id);
  });

/** A PNG of one pixel. */
const pixel = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
);

/** A reply of two pictures and another file, and no words. */
const picturedReply = (thread: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const files = yield* Files;

    const known = yield* sql`SELECT id FROM requests WHERE id = ${"req_35"}`;

    if (known.length > 0) return;

    yield* sql`INSERT INTO requests (id, thread, author, text, at)
      VALUES (${"req_35"}, ${thread}, ${"general"}, ${""}, ${"2026-01-01T12:03:30.000Z"})`;

    const ids: Array<string> = [];

    for (const [name, mime, body] of [
      ["porch.png", "image/png", pixel],
      ["drive.png", "image/png", pixel],
      ["notes.txt", "text/plain", new TextEncoder().encode("Note")],
    ] as const) {
      const file = yield* files.write(
        { thread, name, mime },
        Stream.succeed(body),
      );

      ids.push(file.id);
    }

    yield* files.bind({ thread, to: "req_35", files: ids });
  });

const fullShortcuts = [
  { label: "Chat", path: "/" },
  { label: "Just ask", path: "/?view=simple" },
  { label: "Decisions", path: "/?sheet=decisions" },
  { label: "Work", path: "/?sheet=work" },
];

export default sheetTest<Action, Act, typeof ViewSchema.Type>({
  id: "light",
  horizonMs: 300,
  maxSteps: 12,
  initScript: `${appInitScript}
  document.startViewTransition = undefined;
  const define = customElements.define.bind(customElements);
  customElements.define = (name, ...rest) => {
    if (name === "upkeep-app" && document.querySelector(name) !== null)
      document.documentElement.dataset.tearShell = "drawn";
    define(name, ...rest);
  };
  // A page asking which it is has drawn nothing yet, or is about to reload
  const counted = () =>
    JSON.parse(document.documentElement.dataset.tearRpcCalls ?? "{}")["infra.whoami"] ?? 0;
  const monitored = window.fetch;
  const files = (by) => {
    const root = document.documentElement.dataset;
    root.tearFiles = String(Number(root.tearFiles ?? "0") + by);
  };
  // The pictures this page load uploaded, which it has no need to ask for
  const uploaded = new Set();
  window.fetch = function (...args) {
    const body = args[1]?.body;
    const sending = () => {
      const text = typeof body === "string" ? body : new TextDecoder().decode(body);
      return text.includes('"requests.send"') ? text : null;
    };
    if (sessionStorage.getItem("tear.drop") !== null && sending() !== null)
      return Promise.reject(new TypeError("Failed to fetch"));
    const sent = body === undefined ? null : sending();
    for (const words of ["Is the gate shut, both tabs?", "And the shed, both tabs?"])
      if (sent?.includes(words))
        sessionStorage.setItem("tear.went", (sessionStorage.getItem("tear.went") ?? "") + words);
    // Held on its way until a turn of the two tabs lets it go, or for good
    if (sent !== null && sessionStorage.getItem("tear.hold") !== null)
      return new Promise((resolve) =>
        window.addEventListener("tear-release", () => resolve(monitored.apply(this, args)), { once: true }),
      );
    const before = counted();
    const reply = monitored.apply(this, args);
    const address = String(args[0]);
    if (address.includes("/api/requests/files")) {
      const root = document.documentElement.dataset;
      if (uploaded.has(address.split("/api/requests/files/")[1]))
        root.tearRefetched = String(Number(root.tearRefetched ?? "0") + 1);
      files(1);
      reply
        .then((response) => response.clone().arrayBuffer())
        .catch(() => undefined)
        .finally(() => files(-1));
    }
    if (counted() > before) {
      document.documentElement.dataset.tearAsking = "1";
      reply
        .then((response) => response.clone().text())
        .catch(() => undefined)
        .finally(() => delete document.documentElement.dataset.tearAsking);
    }
    return reply;
  };
  // A file is sent by XMLHttpRequest, which says how much has gone.
  // tear's stand-in for it has no "upload", which every browser has
  if (!("upload" in XMLHttpRequest.prototype))
    Object.defineProperty(XMLHttpRequest.prototype, "upload", {
      get() {
        return (this.tearUpload ??= new EventTarget());
      },
    });
  const opened = XMLHttpRequest.prototype.open;
  const sends = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (...args) {
    this.tearFile = String(args[1]).includes("/api/requests/files");
    return opened.apply(this, args);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    if (this.tearFile) {
      files(1);
      this.addEventListener("load", () => {
        const file = JSON.parse(this.responseText);
        if (file.mime?.startsWith("image/")) uploaded.add(file.id);
      });
      this.addEventListener("loadend", () => files(-1));
    }
    return sends.apply(this, args);
  };
`,
  settling: (view) => view.asking || view.busy,
  seed,
  act,
  observe: Effect.gen(function* () {
    const { scope } = yield* paired;

    return {
      scope,
      requests: (yield* asked).map(({ id, answered, work }) => ({
        id,
        answered,
        work,
      })),
    };
  }),
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const light = document.querySelector("upkeep-light")?.shadowRoot;
      const composer = light?.querySelector("upkeep-composer")?.shadowRoot;
      const reload = light?.querySelector("upkeep-reload")?.shadowRoot;

      const bridge: {
        calls?: Array<string>;
        shortcuts?: Array<{ label: string; url: string }>;
        prompts?: Array<string>;
      } = JSON.parse(sessionStorage.getItem("tear.bridge") ?? "{}");

      const simple =
        document.querySelector("upkeep-light")?.hasAttribute("full") === true;

      const shown: "light" | "dashboard" | null =
        light != null && !simple
          ? "light"
          : light == null && document.querySelector("upkeep-app") === null
            ? null
            : "dashboard";

      const address = new URL(location.href);

      const sheet = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("gw-sheet[data-sheet=just-ask]");

      const reloadedAs: "light" | "dashboard" | null = JSON.parse(
        sessionStorage.getItem("tear.reloaded") ?? "null",
      );

      const saves = (bridge.calls ?? []).filter(
        (name) => name === "saveFile",
      ).length;

      const asked = Number(sessionStorage.getItem("tear.asked") ?? "0");
      const stored = light?.querySelector("li.message") != null;
      const problem = light?.querySelector("[data-problem]") != null;
      const textarea = composer?.querySelector("textarea");

      const press: typeof VoicePress.Type | null = JSON.parse(
        document.documentElement.dataset["tearVoice"] ?? "null",
      );

      // Started from scratch once the earlier messages are off the page
      if (sessionStorage.getItem("tear.freshing") !== null && !stored) {
        sessionStorage.setItem("tear.fresh", "1");
        sessionStorage.removeItem("tear.freshing");
        sessionStorage.removeItem("tear.attached");
        sessionStorage.removeItem("tear.unsent");
      }

      const replying =
        document.querySelector("upkeep-light") ??
        document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-just-ask");

      const ideas = composer?.querySelector("[data-ideas]");

      const list = light
        ?.querySelector("upkeep-ideas")
        ?.shadowRoot?.querySelector("gw-option-list");

      const chips = composer?.querySelectorAll("li[data-file]").length ?? 0;

      const last = [
        ...(light?.querySelectorAll("li.message:not([data-pending])") ?? []),
      ].at(-1);

      const opened = localStorage.getItem("tear.opened");
      const count = light?.querySelectorAll("li.message").length ?? 0;

      // A reply's words are in gw-markdown's shadow root, past textContent
      const said = last?.querySelector("gw-markdown");

      const expected =
        light?.querySelector('li[data-pending]:not([data-status="failed"])') ===
          null &&
        said != null &&
        "content" in said &&
        said.content === "Shall I widen it?" &&
        opened !== last?.getAttribute("data-id")
          ? "2 suggestions"
          : "Ideas";

      const connected =
        light?.querySelector("[data-fresh]:not([disabled])") != null;

      // Send stays greyed a moment after sending, then Ideas is back
      const justSent =
        connected &&
        chips === 0 &&
        (textarea?.value ??
          composer?.querySelector("[data-heard]")?.textContent ??
          "") === "" &&
        composer?.querySelector("[data-send][disabled]") != null;

      return {
        justSent,
        ideas: ideas?.textContent?.trim() ?? null,
        expected,
        chips,
        offered:
          list != null && "options" in list ? JSON.stringify(list.options) : "",
        pickWrong: sessionStorage.getItem("tear.pickWrong"),
        replyLinks: [
          ...(replying?.shadowRoot?.querySelectorAll("gw-markdown") ?? []),
        ].flatMap((reply) => [
          ...(reply.shadowRoot?.querySelectorAll("a") ?? []),
        ]).length,
        linkWrong: sessionStorage.getItem("tear.linkWrong"),
        asking:
          document.documentElement.dataset["tearAsking"] === "1" ||
          light?.querySelector("[data-skeleton]") != null,
        busy:
          light != null &&
          !problem &&
          (Number(document.documentElement.dataset["tearFiles"] ?? "0") > 0 ||
            light.querySelector(
              'li[data-pending]:not([data-status="failed"])',
            ) !== null ||
            composer?.querySelector("[data-speak][loading]") != null ||
            sessionStorage.getItem("tear.freshing") !== null ||
            // Not for a send to settle: a resize hardly moves the clock, so a
            // run that waited for that would check no more
            asked > saves),
        problem,
        shown,
        reloadedAs,
        shellDrawn: document.documentElement.dataset["tearShell"] === "drawn",
        title: document.title,
        text: [
          light?.textContent,
          composer?.textContent,
          textarea?.placeholder,
          reload?.textContent,
          ...(bridge.prompts ?? []),
        ].join(" "),
        replyLabels: [
          ...(light?.querySelectorAll('li[data-from="general"] strong') ?? []),
        ].map((each) => each.textContent?.trim() ?? ""),
        connected,
        messages: count,
        statuses: [
          ...(light?.querySelectorAll("li.message[data-id][data-row=mine]") ??
            []),
        ].map((each) => ({
          id: each.getAttribute("data-id") ?? "",
          status:
            each.querySelector(".msg-status .words")?.textContent?.trim() ??
            null,
        })),
        attached: Number(sessionStorage.getItem("tear.attached") ?? "0"),
        // This browser draws no blob: picture, so one that's had time to fail
        // is offered by name to save instead
        pictures:
          light?.querySelectorAll(
            'li[data-row="mine"] [data-picture] img, li[data-row="mine"] [title="Save bin day.png"]',
          ).length ?? 0,
        refetched: Number(
          document.documentElement.dataset["tearRefetched"] ?? "0",
        ),
        files: [
          ...(light?.querySelectorAll(
            'li[data-row="mine"] [data-download]:not([title="Save bin day.png"])',
          ) ?? []),
        ].map((each) => each.textContent?.replace(/\s+/g, " ").trim() ?? ""),
        replyPictures: [
          ...(light?.querySelectorAll(".pictures [data-picture]") ?? []),
        ].map((each) => each.getAttribute("aria-label") ?? ""),
        replyFiles: [
          ...(light?.querySelectorAll('li[data-row="reply"] [data-download]') ??
            []),
        ].map((each) => each.textContent?.replace(/\s+/g, " ").trim() ?? ""),
        opened: sessionStorage.getItem("tear.opened"),
        unsent:
          sessionStorage.getItem("tear.unsent") === null
            ? null
            : [...(light?.querySelectorAll("li.message p.text") ?? [])].filter(
                (each) =>
                  each.textContent === sessionStorage.getItem("tear.unsent"),
              ).length +
              (textarea?.value.includes(
                sessionStorage.getItem("tear.unsent") ?? "",
              )
                ? 1
                : 0),
        saves,
        asked,
        tabs: JSON.parse(sessionStorage.getItem("tear.tabs") ?? "null"),
        tabsWrong: sessionStorage.getItem("tear.tabsWrong"),
        startedFresh: sessionStorage.getItem("tear.fresh") !== null,
        box:
          textarea?.value ??
          composer?.querySelector("[data-heard]")?.textContent ??
          "",
        shared: JSON.parse(sessionStorage.getItem("tear.shared") ?? "[]"),
        oldApp: sessionStorage.getItem("tear.old-app") === "1",
        swap: composer?.querySelector("[data-swap]") != null,
        voice: composer?.querySelector("[data-speak]") != null,
        chosenVoice: sessionStorage.getItem("tear.voice") === "1",
        press,
        shortcuts: (bridge.shortcuts ?? []).map(({ label, url }) => {
          const address = new URL(url);

          return { label, path: address.pathname + address.search };
        }),
        simple,
        drawing: document.querySelector("upkeep-app:not(:defined)") !== null,
        addressed: {
          view: address.searchParams.get("view"),
          sheet: address.searchParams.get("sheet"),
        },
        sheetOpen: sheet != null && "open" in sheet && sheet.open === true,
        toDashboard: light?.querySelector("[data-dashboard]") != null,
        signOut: light?.querySelector("[data-sign-out]") != null,
        prompt: textarea?.placeholder ?? null,
      };
    }),
  drive: async (page, action) => {
    if (action.kind === "ideas") {
      await page.evaluate(async (pick) => {
        const light = document.querySelector("upkeep-light")?.shadowRoot;
        const composer = light?.querySelector("upkeep-composer");
        const button = composer?.shadowRoot?.querySelector("[data-ideas]");
        const ideas = light?.querySelector("upkeep-ideas");

        if (!(button instanceof HTMLElement) || !ideas?.shadowRoot) return;

        const root = ideas.shadowRoot;
        const sheet = root.querySelector("gw-popover");
        // By its part: the sheet's backdrop is a popover too, and comes first
        const surface = sheet?.shadowRoot?.querySelector('[part="surface"]');

        const rendered = async (element: Element | null | undefined) => {
          if (element != null && "updateComplete" in element)
            await element.updateComplete;
        };

        const sent = light?.querySelectorAll("li.message").length ?? 0;

        // By the reply, as messages can join the thread with it still the latest
        localStorage.setItem(
          "tear.opened",
          [...(light?.querySelectorAll("li.message:not([data-pending])") ?? [])]
            .at(-1)
            ?.getAttribute("data-id") ?? "",
        );
        button.click();
        await rendered(ideas);

        // It shows once its list has drawn: a close or pick before then is
        // lost. A native event, as tear holds animation frames during an act
        if (surface instanceof HTMLElement && !surface.matches(":popover-open"))
          await new Promise((resolve) => {
            surface.addEventListener("toggle", resolve, { once: true });
          });

        const choose = async (value: string) => {
          root
            .querySelector("gw-option-list")
            ?.dispatchEvent(
              new CustomEvent("pick", { detail: { value }, bubbles: true }),
            );
          await rendered(ideas);
        };

        const offered = root.querySelector("gw-option-list");

        const reply =
          offered != null &&
          "options" in offered &&
          JSON.stringify(offered.options).includes('"reply:0"');

        const closed = new Promise<void>((resolve) => {
          sheet?.addEventListener("close", () => resolve(), { once: true });
        });

        let wanted = "";

        if (pick === "reply" && reply) {
          wanted = "Yes, widen it";
          await choose("reply:0");
        } else if (pick === "starter") {
          wanted = "The cameras aren't working. ";
          await choose("home-broken");
          await choose("choice:0");
        } else if (surface instanceof HTMLElement) surface.hidePopover();

        await closed;
        await rendered(composer);

        const box =
          composer?.shadowRoot?.querySelector("textarea")?.value ??
          composer?.shadowRoot?.querySelector("[data-heard]")?.textContent ??
          "";

        if (
          box !== wanted ||
          light?.querySelector("li[data-pending]") !== null ||
          light.querySelectorAll("li.message").length !== sent
        )
          sessionStorage.setItem("tear.pickWrong", `${pick}: ${box}`);

        // Deleted as a person would, so there's no Undo and Ideas is back
        const input = composer?.shadowRoot?.querySelector("textarea");

        if (wanted !== "" && input != null) {
          input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }, action.pick);

      return;
    }

    if (action.kind === "press-link") {
      await page.evaluate(async () => {
        const host =
          document.querySelector("upkeep-light") ??
          document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-just-ask");

        const link = host?.shadowRoot
          ?.querySelector("gw-markdown")
          ?.shadowRoot?.querySelector("a");

        if (!host || !link) return;

        const own = host.localName === "upkeep-light";
        const full = !own || host.hasAttribute("full");
        let taken = false;

        // After the page's own listeners, so no tab opens
        window.addEventListener(
          "click",
          (event) => {
            taken = event.defaultPrevented;
            event.preventDefault();
          },
          { once: true },
        );

        // As for Dashboard: the dashboard it leaves for draws its chat afresh
        if (own && full)
          delete document.documentElement.dataset["tearChatsSeen"];

        link.click();

        const sheet = new URL(location.href).searchParams.get("sheet");

        if (taken !== full || (full && sheet !== "commits"))
          sessionStorage.setItem(
            "tear.linkWrong",
            `${full ? "full" : "light"}: taken ${taken}, sheet ${sheet}`,
          );
        // A page of its own leaves for the dashboard, which loads on demand
        else if (own && full)
          await new Promise<void>((resolve) => {
            const there = () =>
              document.querySelector("upkeep-app")?.matches(":defined") ===
              true;

            if (there()) {
              resolve();

              return;
            }

            new MutationObserver((_changes, observer) => {
              if (!there()) return;

              observer.disconnect();
              resolve();
            }).observe(document.body, { childList: true });
          });
      });

      return;
    }

    if (action.kind === "share") {
      const link = await page.evaluate(() => {
        const shared: Array<string> = JSON.parse(
          sessionStorage.getItem("tear.shared") ?? "[]",
        );

        const next = `https://example.test/share-${shared.length + 1}/`;

        sessionStorage.setItem(
          "tear.shared",
          JSON.stringify([...shared, next]),
        );

        return next;
      });

      if (action.byAddress) {
        await page.evaluate((url) => {
          const address = new URL(location.href);

          address.searchParams.set("share-url", url);
          history.replaceState(history.state, "", address);
          sessionStorage.setItem("tear.reloaded", JSON.stringify("light"));
        }, link);
        await page.reload({ waitUntil: "load" });

        return;
      }

      if (action.file === true) {
        const chips = await page.evaluate(async (url) => {
          const box = document
            .querySelector("upkeep-light")
            ?.shadowRoot?.querySelector("upkeep-composer")?.shadowRoot;

          if (box == null) throw new Error("no box to share into");

          const names = () =>
            [...box.querySelectorAll("li[data-file]")].map(
              (chip) => chip.getAttribute("data-file") ?? "",
            );

          const held = names();

          // Reading a shared file takes no timer and no request
          const offer = async (name: string, link?: string) => {
            const added = new Promise<void>((resolve) => {
              new MutationObserver((_changes, observer) => {
                if (!names().includes(name)) return;

                observer.disconnect();
                resolve();
              }).observe(box, { subtree: true, childList: true });
            });

            window.dispatchEvent(
              new CustomEvent("gw-share", {
                detail: {
                  ...(link !== undefined && { url: link }),
                  files: [
                    {
                      id: name,
                      name,
                      type: "text/plain",
                      size: 5,
                      url: "data:text/plain,hello",
                    },
                  ],
                },
              }),
            );
            await added;
          };

          // The first leaves text and a file in the box, for the second to join
          await offer("first.txt", url);
          await offer("second.txt");

          const after = names();

          // Taken back out, so the rest of the run finds the box as it expects
          for (const name of ["first.txt", "second.txt"]) {
            const remove = box.querySelector(
              `li[data-file="${name}"] [data-remove]`,
            );

            if (remove instanceof HTMLElement) remove.click();
          }

          return { held, after };
        }, link);

        expect(chips.after, "a-shared-file-joins-the-box").toEqual([
          ...chips.held,
          "first.txt",
          "second.txt",
        ]);

        return;
      }

      await page.evaluate(
        async ({ url, shortcutId }) => {
          window.dispatchEvent(
            new CustomEvent("gw-share", {
              detail: {
                url,
                ...(shortcutId !== undefined && { shortcutId }),
              },
            }),
          );

          const composer = document
            .querySelector("upkeep-light")
            ?.shadowRoot?.querySelector("upkeep-composer");

          if (composer != null && "updateComplete" in composer)
            await composer.updateComplete;
        },
        { url: link, shortcutId: action.shortcutId },
      );

      return;
    }

    if (action.kind === "reload") {
      await page.evaluate(
        ({ as, oldApp }) => {
          sessionStorage.setItem("tear.reloaded", JSON.stringify(as));

          if (oldApp === true) sessionStorage.setItem("tear.old-app", "1");
          else if (oldApp === false) sessionStorage.removeItem("tear.old-app");
        },
        { as: action.as, oldApp: action.oldApp },
      );
      await page.reload({ waitUntil: "load" });

      return;
    }

    if (action.kind === "just-ask" || action.kind === "to-dashboard") {
      await page.evaluate(async (kind) => {
        const phone = matchMedia("(width < 600px), (height < 500px)").matches;

        if (kind === "just-ask") {
          // As the launcher's shortcut is followed with the app open
          const address = new URL(location.href);

          address.searchParams.set("view", "simple");
          history.pushState(null, "", address);
          window.dispatchEvent(new PopStateEvent("popstate"));
        } else {
          // The dashboard it swaps to draws its chat afresh, which isn't a redraw
          delete document.documentElement.dataset["tearChatsSeen"];

          const back = document
            .querySelector("upkeep-light")
            ?.shadowRoot?.querySelector("[data-dashboard]");

          if (back instanceof HTMLElement) back.click();
        }

        const wanted =
          kind === "just-ask" && phone ? "upkeep-light[full]" : "upkeep-app";

        // The page it swaps to loads on demand
        await new Promise<void>((resolve) => {
          const there = () =>
            document.querySelector(wanted)?.matches(":defined") === true;

          if (there()) {
            resolve();

            return;
          }

          new MutationObserver((_changes, observer) => {
            if (!there()) return;

            observer.disconnect();
            resolve();
          }).observe(document.body, { childList: true });
        });

        const page = document.querySelector(wanted);

        if (page != null && "updateComplete" in page) await page.updateComplete;
      }, action.kind);

      return;
    }

    if (action.kind === "voice") {
      await page.evaluate(pressVoice, {
        light: true,
        press: action.press,
        heard: action.heard,
      });

      // Which way the box was last chosen, to hold a later load to
      if (action.press === "swap")
        await page.evaluate(() => {
          const voice = document
            .querySelector("upkeep-light")
            ?.shadowRoot?.querySelector("upkeep-composer")
            ?.shadowRoot?.querySelector("[data-speak]");

          if (voice == null) sessionStorage.removeItem("tear.voice");
          else sessionStorage.setItem("tear.voice", "1");
        });

      return;
    }

    // Tear answers the page only once this returns, so these start and leave
    if (action.kind === "ask") {
      await page.evaluate(async () => {
        const composer = document
          .querySelector("upkeep-light")
          ?.shadowRoot?.querySelector("upkeep-composer")?.shadowRoot;

        const input = composer?.querySelector("textarea");

        if (composer == null || input == null) return;

        const ready = new Promise<void>((resolve) => {
          new MutationObserver((_changes, observer) => {
            if (composer.querySelector("[data-send]:not([disabled])") === null)
              return;

            observer.disconnect();
            resolve();
          }).observe(composer, {
            subtree: true,
            childList: true,
            attributes: true,
          });
        });

        input.value = "Is the gate shut?";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await ready;
        composer.querySelector("form")?.requestSubmit();
        sessionStorage.removeItem("tear.fresh");
      });

      return;
    }

    if (action.kind === "tabs") {
      // tear delivers replies only once an act returns, so each step looks at
      // how far the other tab got and does one thing more
      await page.evaluate(async (at) => {
        const held = document.querySelector("#tear-tab");

        const other =
          held instanceof HTMLIFrameElement ? held.contentDocument : null;

        const lightOf = (at: Document | null) =>
          at?.querySelector("upkeep-light")?.shadowRoot;

        const boxOf = (at: Document | null) =>
          lightOf(at)?.querySelector("upkeep-composer")?.shadowRoot;

        // A second tab: the page again, in a frame, with the same store
        const open = () => {
          held?.remove();

          const frame = document.createElement("iframe");

          frame.id = "tear-tab";
          frame.style.cssText =
            "position:fixed;left:-500px;top:0;width:390px;height:800px";
          frame.src = location.href;
          document.body.append(frame);
        };

        const until = (root: ShadowRoot, met: () => boolean) =>
          new Promise<void>((resolve) => {
            if (met()) return resolve();

            new MutationObserver((_changes, observer) => {
              if (!met()) return;

              observer.disconnect();
              resolve();
            }).observe(root, {
              subtree: true,
              childList: true,
              attributes: true,
            });
          });

        const send = async (at: Document | null, words: string) => {
          const box = boxOf(at);
          const input = box?.querySelector("textarea");

          if (box == null || input == null) return;

          input.value = words;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          await until(
            box,
            () => box.querySelector("[data-send]:not([disabled])") !== null,
          );
          box.querySelector("form")?.requestSubmit();
        };

        const rows = (at: Document | null, which: string) =>
          [...(lightOf(at)?.querySelectorAll(which) ?? [])].map(
            (row) => row.querySelector("p.text")?.textContent ?? "",
          );

        const gate = "Is the gate shut, both tabs?";
        const shed = "And the shed, both tabs?";
        const pane = "Is the window shut, closed tab?";
        const ready = boxOf(other)?.querySelector("textarea") != null;

        const go = (to: number | null) => {
          if (to === null) {
            held?.remove();
            sessionStorage.removeItem("tear.tabs");
          } else sessionStorage.setItem("tear.tabs", String(to));
        };

        const wrong = (what: string) =>
          sessionStorage.setItem("tear.tabsWrong", what);

        // A second tab opened with one message sending and one waiting
        if (at === 0) {
          sessionStorage.setItem("tear.hold", "1");
          sessionStorage.removeItem("tear.went");
          sessionStorage.removeItem("tear.fresh");
          await send(document, gate);
          await send(document, shed);
          open();
          go(1);
        } else if (at === 1) {
          if (ready) go(2);
        } else if (at < 4) {
          // Long enough for it to have asked who is open
          go(at + 1);
        } else if (at === 4) {
          const theirs = rows(other, "li[data-pending]");

          if (theirs.includes(gate) || theirs.includes(shed))
            wrong("the second tab drew the first's messages");

          sessionStorage.removeItem("tear.hold");
          window.dispatchEvent(new Event("tear-release"));
          go(5);
        } else if (at === 5) {
          const sent = rows(document, "li.message:not([data-pending])");

          if (!sent.includes(gate) || !sent.includes(shed)) return;

          if (sessionStorage.getItem("tear.went") !== gate + shed)
            wrong(`sent as ${sessionStorage.getItem("tear.went")}`);

          go(null);
        }

        // A tab closed with a message on its way
        if (at === 10) {
          sessionStorage.setItem("tear.hold", "1");
          open();
          go(11);
        } else if (at === 11 && ready) {
          const light = lightOf(other);

          await send(other, pane);

          if (light != null)
            await until(light, () =>
              rows(other, "li[data-pending]").includes(pane),
            );

          sessionStorage.removeItem("tear.hold");
          open();
          go(12);
        } else if (at === 12 && ready) {
          const left = [
            ...(lightOf(other)?.querySelectorAll('li[data-status="failed"]') ??
              []),
          ].find((row) => row.querySelector("p.text")?.textContent === pane);

          if (left === undefined)
            wrong("the closed tab's message never came back");

          // Sent, so it isn't left behind for a later step
          left
            ?.querySelector("[data-retry]")
            ?.dispatchEvent(
              new MouseEvent("click", { bubbles: true, composed: true }),
            );
          go(left === undefined ? null : 13);
        } else if (at === 13) {
          if (!rows(other, "li[data-pending]").includes(pane)) go(null);
        }
      }, action.at);

      return;
    }

    if (action.kind === "unsent") {
      await page.evaluate(async (press) => {
        const light = document.querySelector("upkeep-light")?.shadowRoot;
        const composer = light?.querySelector("upkeep-composer")?.shadowRoot;
        const input = composer?.querySelector("textarea");

        if (light == null || composer == null || input == null) return;

        const until = (root: ShadowRoot, met: () => boolean) =>
          new Promise<void>((resolve) => {
            if (met()) return resolve();

            new MutationObserver((_changes, observer) => {
              if (!met()) return;

              observer.disconnect();
              resolve();
            }).observe(root, {
              subtree: true,
              childList: true,
              attributes: true,
            });
          });

        const count = Number(sessionStorage.getItem("tear.drops") ?? "0") + 1;
        const words = `Is the shed locked, ${count}?`;

        sessionStorage.setItem("tear.drops", String(count));
        sessionStorage.setItem("tear.drop", "1");
        input.value = words;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await until(
          composer,
          () => composer.querySelector("[data-send]:not([disabled])") !== null,
        );
        composer.querySelector("form")?.requestSubmit();
        sessionStorage.removeItem("tear.fresh");

        const failed = () =>
          [...light.querySelectorAll('li[data-status="failed"]')].find(
            (row) => row.querySelector("p.text")?.textContent === words,
          );

        await until(light, () => failed() !== undefined);
        sessionStorage.removeItem("tear.drop");
        sessionStorage.setItem("tear.unsent", words);

        const button = failed()?.querySelector(`[data-${press}]`);

        if (button instanceof HTMLElement) button.click();
      }, action.press);

      return;
    }

    if (action.kind === "attach") {
      await page.evaluate(async () => {
        const light = document.querySelector("upkeep-light")?.shadowRoot;
        const composer = light?.querySelector("upkeep-composer")?.shadowRoot;
        const picker = composer?.querySelector("input[data-picker]");

        if (composer == null || !(picker instanceof HTMLInputElement)) return;

        const pixel = Uint8Array.from(
          atob(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
          ),
          (letter) => letter.charCodeAt(0),
        );

        const chosen = new DataTransfer();

        chosen.items.add(
          new File([pixel], "bin day.png", { type: "image/png" }),
        );
        chosen.items.add(
          new File(["%PDF"], "bill.pdf", { type: "application/pdf" }),
        );
        picker.files = chosen.files;

        // Reading the files takes no timer and no request
        const read = new Promise<void>((resolve) => {
          new MutationObserver((_changes, observer) => {
            if (
              composer.querySelectorAll("li[data-file]").length < 2 ||
              composer.querySelector("[data-send][disabled]") !== null
            )
              return;

            observer.disconnect();
            resolve();
          }).observe(composer, {
            subtree: true,
            childList: true,
            attributes: true,
          });
        });

        picker.dispatchEvent(new Event("change"));
        await read;
        composer.querySelector("form")?.requestSubmit();

        sessionStorage.setItem(
          "tear.attached",
          String(Number(sessionStorage.getItem("tear.attached") ?? "0") + 1),
        );
        sessionStorage.removeItem("tear.fresh");
        // Anything shared into the box went with it
        sessionStorage.removeItem("tear.shared");
      });

      return;
    }

    if (action.kind === "save") {
      await page.evaluate(() => {
        const download = [
          ...(document
            .querySelector("upkeep-light")
            ?.shadowRoot?.querySelectorAll("li.message [data-download]") ?? []),
        ].at(-1);

        if (!(download instanceof HTMLElement)) return;

        download.click();
        sessionStorage.setItem(
          "tear.asked",
          String(Number(sessionStorage.getItem("tear.asked") ?? "0") + 1),
        );
      });

      return;
    }

    if (action.kind === "open-picture") {
      await page.evaluate(async () => {
        const light = document.querySelector("upkeep-light")?.shadowRoot;

        const picture = [
          ...(light?.querySelectorAll(".pictures [data-picture]") ?? []),
        ].at(-1);

        const viewer = light?.querySelector("gw-image-viewer");

        if (!(picture instanceof HTMLElement) || !viewer) return;

        picture.click();
        await viewer.updateComplete;

        sessionStorage.setItem(
          "tear.opened",
          [
            viewer.open,
            viewer.shadowRoot?.querySelector('[part~="heading"]')?.textContent,
            viewer.images.length,
          ].join(" "),
        );
        viewer.close();
      });

      return;
    }

    if (action.kind === "start-fresh") {
      await page.evaluate(async () => {
        const light = document.querySelector("upkeep-light")?.shadowRoot;

        for (const selector of [
          "[data-fresh]",
          '[data-fresh-confirm] gw-button[value="fresh"]',
        ]) {
          const button = light?.querySelector(selector);

          if (button instanceof HTMLElement) button.click();
        }

        sessionStorage.setItem("tear.freshing", "1");
      });

      return;
    }

    await page.evaluate(async () => {
      window.dispatchEvent(
        new CustomEvent("upkeep-version-changed", {
          detail: "0.0.0.r1.g0000000",
        }),
      );

      const prompt = document
        .querySelector("upkeep-light")
        ?.shadowRoot?.querySelector("upkeep-reload");

      if (prompt != null && "updateComplete" in prompt)
        await prompt.updateComplete;
    });
  },
  choices: (w, _snap, view) => {
    const { scope, requests } = serverView(w, ServerView);
    const reload = step(drive<Action, Act>({ kind: "reload", as: scope }));

    const resize = [
      step<Action, Act>({ page: { kind: "resize", to: "phone" } }),
      step<Action, Act>({ page: { kind: "resize", to: "wide" } }),
    ];

    // Something to do while the server's answer, or the page, is on its way
    if (view.tabs !== null)
      return [step(drive<Action, Act>({ kind: "tabs", at: view.tabs }))];

    // Something to do while the server's answer, or the page, is on its way
    if (view.asking || view.busy || view.drawing) return resize;

    if (view.shown !== scope) return [reload];

    const speech = (press: "swap" | "speak", heard: string | null) =>
      drive<Action, Act>({ kind: "voice", press, heard });

    return [
      reload,
      step<Action, Act>({
        server: {
          kind: "scope",
          scope: scope === "light" ? "dashboard" : "light",
        },
      }),
      // Seeded for the first time after a start from scratch, it rightly shows
      ...(view.startedFresh
        ? []
        : [
            // Weighted until a reply is drawn, for its link to be pressed
            choice(
              { server: { kind: "thread" as const } },
              view.replyLinks > 0 ? 1 : 4,
            ),
            choice({ server: { kind: "thread" as const, suggests: true } }, 2),
            choice({ server: { kind: "thread" as const, pictured: true } }, 3),
            ...(view.replyPictures.at(-1)?.startsWith("Open ")
              ? [choice(drive<Action, Act>({ kind: "open-picture" }), 6)]
              : []),
          ]),
      ...resize,
      ...(view.replyLinks > 0
        ? [choice(drive<Action, Act>({ kind: "press-link" }), 6)]
        : []),
      ...(scope === "light"
        ? [
            ...(requests.some((each) => !each.answered)
              ? [
                  choice<Step<Action, Act>>(
                    { server: { kind: "answer", work: true } },
                    3,
                  ),
                  choice<Step<Action, Act>>(
                    { server: { kind: "answer", work: false } },
                    2,
                  ),
                ]
              : []),
            ...(requests.some(
              (each) => each.work !== null && each.work !== "done",
            )
              ? [
                  choice<Step<Action, Act>>(
                    { server: { kind: "move-work" } },
                    4,
                  ),
                ]
              : []),
            step(drive<Action, Act>({ kind: "new-build" })),
            step(
              drive<Action, Act>({
                kind: "reload",
                as: scope,
                oldApp: !view.oldApp,
              }),
            ),
            // Weighted, as the toggle leads to the others
            ...(view.swap && view.connected
              ? [
                  choice(speech("swap", "the gate is stuck"), 3),
                  choice(speech("swap", null), 2),
                ]
              : []),
            ...(view.voice && view.connected
              ? [
                  choice(speech("speak", "and the light"), 3),
                  choice(speech("speak", null), 1),
                ]
              : []),
            ...(view.connected && view.ideas !== null
              ? [
                  choice(
                    drive<Action, Act>({ kind: "ideas", pick: "none" }),
                    2,
                  ),
                  choice(
                    drive<Action, Act>({ kind: "ideas", pick: "reply" }),
                    2,
                  ),
                  step(drive<Action, Act>({ kind: "ideas", pick: "starter" })),
                ]
              : []),
            ...(view.connected
              ? [
                  step(drive<Action, Act>({ kind: "start-fresh" })),
                  step(
                    drive<Action, Act>({
                      kind: "share",
                      byAddress: false,
                      file: true,
                    }),
                  ),
                  step(drive<Action, Act>({ kind: "share", byAddress: false })),
                  step(
                    drive<Action, Act>({
                      kind: "share",
                      shortcutId: "share:general",
                      byAddress: false,
                    }),
                  ),
                  step(drive<Action, Act>({ kind: "share", byAddress: true })),
                  ...(view.box === "" && view.chips === 0 && !view.voice
                    ? [
                        // Weighted, as each is a turn of several steps once begun
                        choice(drive<Action, Act>({ kind: "tabs", at: 0 }), 4),
                        choice(drive<Action, Act>({ kind: "tabs", at: 10 }), 4),
                        choice(drive<Action, Act>({ kind: "ask" }), 4),
                        choice(
                          drive<Action, Act>({
                            kind: "unsent",
                            press: "retry",
                          }),
                        ),
                        choice(
                          drive<Action, Act>({ kind: "unsent", press: "edit" }),
                        ),
                      ]
                    : []),
                  // Weighted, or a run rarely gets as far as these
                  ...(view.attached < 2
                    ? [choice(drive<Action, Act>({ kind: "attach" }), 4)]
                    : []),
                  ...(view.files.length > 0
                    ? [choice(drive<Action, Act>({ kind: "save" }), 4)]
                    : []),
                ]
              : []),
          ]
        : [
            choice(
              drive<Action, Act>({
                kind: view.simple ? "to-dashboard" : "just-ask",
              }),
              3,
            ),
          ]),
    ];
  },
  check: (w, snap, view) => {
    expect(
      view.linkWrong,
      "a-replys-github-link-opens-in-the-app-only-for-a-full-token",
    ).toEqual(null);

    if (view.reloadedAs !== null)
      expect(view.shown, "a-reload-follows-the-tokens-kind").toEqual(
        view.reloadedAs,
      );
    // It was opened with a light token, so a run that never draws it proves nothing
    else expect(view.shown, "the-light-page-is-drawn").toEqual("light");

    if (view.shown === "light") {
      expect(view.shellDrawn, "a-light-page-never-draws-the-shell").toEqual(
        false,
      );
      expect(view.title, "a-light-page-has-its-own-title").toEqual("Just ask");
      // "Home Assistant" is the product a suggestion asks about, not who answers
      expect(
        view.text.match(
          /.{0,60}(?:upkeep|general|(?<!home )assistant).{0,60}/i,
        )?.[0],
        "a-light-page-never-names-what-answers",
      ).toEqual(undefined);

      expect(view.swap, "only-an-app-with-speech-offers-voice").toEqual(
        !view.oldApp,
      );
      expect(view.voice, "the-box-is-as-it-was-last-chosen").toEqual(
        !view.oldApp && view.chosenVoice,
      );

      if (view.press !== null) checkVoicePress(view.press);

      expect(
        view.replyLabels.every((label) => label === "Reply"),
        "a-reply-is-labelled-plainly",
      ).toEqual(true);
      expect(view.shortcuts, "a-light-app-has-one-shortcut").toEqual([
        { label: "Just ask", path: "/" },
      ]);
      expect(
        { toDashboard: view.toDashboard, signOut: view.signOut },
        "a-light-page-has-no-way-to-the-dashboard",
      ).toEqual({ toDashboard: false, signOut: true });

      if (view.prompt !== null)
        expect(view.prompt, "a-light-pages-hint-is-its-own").toEqual(
          "What's wrong, or what would you like?",
        );

      if (view.connected && !view.justSent) {
        expect(
          view.ideas !== null,
          "ideas-is-there-only-while-the-box-is-empty",
        ).toEqual(view.box === "" && view.chips === 0);

        if (view.ideas !== null)
          expect(
            view.ideas,
            "a-replys-suggestions-are-counted-until-opened",
          ).toEqual(view.expected);
      }

      expect(view.pickWrong, "a-pick-fills-the-box-and-sends-nothing").toEqual(
        null,
      );
      expect(
        view.offered.match(
          /upkeep|general|(?<!home )assistant|agent|coordinator|kestrel/i,
        )?.[0],
        "a-light-pages-ideas-never-name-what-answers",
      ).toEqual(undefined);

      if (view.startedFresh)
        expect(view.messages, "started-from-scratch-stays-clear").toEqual(0);

      expect(view.problem, "nothing-goes-wrong").toEqual(false);
      expect(view.tabsWrong, "two-tabs-keep-to-their-own-messages").toEqual(
        null,
      );

      if (view.connected && view.unsent !== null)
        expect(view.unsent, "a-failed-send-is-never-lost-or-doubled").toEqual(
          1,
        );

      if (view.connected) {
        const ids = view.statuses.map((each) => each.id);

        // Sent again with each new status, it keeps its one place
        expect(ids, "a-message-sent-again-never-doubles-or-moves").toEqual(
          [...new Set(ids)].toSorted(),
        );
        // Listed once for each page load and each start from scratch, however
        // often a status changes
        expect(
          (snap.rpcCalls["requests.list"] ?? 0) <=
            1 + (snap.rpcCalls["requests.fresh"] ?? 0),
          "a-status-refetches-nothing",
        ).toEqual(true);

        const { requests } = serverView(w, ServerView);

        for (const { id, status } of view.statuses) {
          const has = requests.find((each) => each.id === id);

          if (has === undefined) continue;

          if (has.work !== null)
            expect(status, "a-message-says-where-its-work-is").toEqual(
              workWords[has.work],
            );
          else if (has.answered)
            expect(status, "a-status-goes-once-answered").toEqual(null);
          else if (!written.test(id))
            expect(status, "an-open-message-shows-its-status").toEqual(
              "Waiting its turn",
            );
        }

        // Each share is in the box, unsent, exactly once, however it arrived.
        // Words heard since join its line
        for (const link of view.shared)
          expect(
            view.box.split(link).length - 1,
            "a-share-lands-in-the-box-once",
          ).toEqual(1);
        expect(view.pictures, "a-sent-picture-is-shown").toEqual(view.attached);
        expect(view.refetched, "a-sent-picture-is-not-fetched-back").toEqual(0);
        expect(view.files, "a-sent-file-shows-its-name-and-size").toEqual(
          Array.from({ length: view.attached }, () => "bill.pdf (4 B)"),
        );
        expect(view.saves, "a-file-is-saved-through-the-app").toEqual(
          view.asked,
        );

        if (view.replyPictures.length > 0) {
          expect(
            view.replyPictures.map((each) => /\S+\.png/.exec(each)?.[0]),
            "a-replys-pictures-are-drawn-large",
          ).toEqual(["porch.png", "drive.png"]);
          expect(view.replyFiles, "a-replys-other-file-is-to-save").toEqual([
            "notes.txt (4 B)",
          ]);
        }

        if (view.opened !== null)
          expect(view.opened, "a-picture-opens-the-viewer-on-itself").toEqual(
            "true drive.png 2",
          );
      }

      return;
    }

    expect(view.title, "a-full-page-is-titled-for-what-it-shows").toEqual(
      view.simple ? "Just ask" : "Upkeep",
    );

    if (view.simple) {
      expect(view.addressed.view, "just-ask-is-at-its-own-address").toEqual(
        "simple",
      );
      expect(
        { toDashboard: view.toDashboard, signOut: view.signOut },
        "a-full-tokens-just-ask-leads-back-and-signs-nothing-out",
      ).toEqual({ toDashboard: true, signOut: false });

      if (view.prompt !== null)
        expect(view.prompt, "a-full-tokens-hint-is-its-own").toEqual(
          "Something to fix, add or remember?",
        );
    } else {
      // Asked for on a wider screen, it's the dashboard's sheet instead
      expect(
        view.addressed.view,
        "the-dashboard-is-not-at-just-asks-address",
      ).toEqual(null);

      if (view.addressed.sheet === "just-ask")
        expect(
          view.sheetOpen,
          "just-ask-is-a-sheet-over-the-dashboard",
        ).toEqual(true);
    }

    expect(
      view.shortcuts.slice(0, fullShortcuts.length),
      "a-full-app-has-the-manifests-shortcuts",
    ).toEqual(fullShortcuts);
    expect(
      view.shortcuts
        .slice(fullShortcuts.length)
        .every(({ path }) => path.startsWith("/?coordinator=")),
      "the-rest-share-with-coordinators",
    ).toEqual(true);
  },
});
