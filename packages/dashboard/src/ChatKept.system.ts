/**
 * How a chat opens, catches up and is kept on the device, as one trip in the
 * page on the real server with the stand-in worker (`chat/standin.ts`): the
 * newest messages first with the older after them and nothing moving, a cut
 * tool result read whole when it's opened, a chat switched back to catching
 * up, a socket that drops and returns, a page hidden and shown, a reload that
 * starts with what was kept, and nothing kept after signing out.
 *
 * What the page asks is held back by a socket of its own, so what stands there
 * while an answer is on its way can be seen. The trip stops where the runner
 * has to write something, and carries on once it has.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId, MachineId, SessionId } from "@upkeep/api/ids";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as SessionsService from "@upkeep/api/sessions/Service";
import { Effect, Schema } from "effect";
import { connect, type Line, read, write } from "./chat/standin.ts";
import { drive, sheetTest, step } from "./search/suite.ts";
import { initScript, serverView } from "./system-harness.ts";

/**
 * What the page asks, which under Tear goes over HTTP: this holds back what
 * contains `trip.mute`, answers a read of older messages with a defect while
 * `trip.fail` is set, fails every call while `trip.down` is set, cutting off
 * what was streaming, and notes the last follow asked for. Signing out waits
 * on `caches`, which is stood in too.
 */
const wireScript = `
  (() => {
    const sent = window.fetch;
    const held = [];
    const streams = new Set();
    const lost = () => new TypeError("Failed to fetch");
    window.addEventListener("trip-release", () => {
      sessionStorage.removeItem("trip.mute");
      for (const go of held.splice(0)) go();
    });
    window.addEventListener("trip-drop", () => {
      sessionStorage.setItem("trip.down", "1");
      for (const cut of streams) cut();
      streams.clear();
    });
    // The answer, which a drop cuts off part way
    const droppable = (response) => {
      if (response.body === null) return response;
      const reader = response.body.getReader();
      let cut;
      const body = new ReadableStream({
        start(controller) {
          cut = () => {
            controller.error(lost());
            reader.cancel().catch(() => {});
          };
          streams.add(cut);
        },
        async pull(controller) {
          const { done, value } = await reader.read();
          if (!streams.has(cut)) return;
          if (!done) return controller.enqueue(value);
          streams.delete(cut);
          controller.close();
        },
        cancel(reason) {
          streams.delete(cut);
          return reader.cancel(reason);
        },
      });
      return new Response(body, { status: response.status, headers: response.headers });
    };
    window.fetch = async (input, init) => {
      const body = init?.body;
      const said = typeof body === "string" ? body : body instanceof Uint8Array ? new TextDecoder().decode(body) : "";
      if (sessionStorage.getItem("trip.down") !== null) throw lost();
      const mute = sessionStorage.getItem("trip.mute");
      if (mute !== null && said.includes(mute))
        await new Promise((go, stop) => {
          held.push(go);
          init?.signal?.addEventListener("abort", () => stop(init.signal.reason));
        });
      if (sessionStorage.getItem("trip.fail") !== null && said.includes('"before":'))
        return new Response(
          said.split("\\n").filter(Boolean).flatMap((line) => JSON.parse(line)).map((asked) =>
            JSON.stringify({ _tag: "Exit", requestId: asked.id, exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: "broken" }] } }) + "\\n",
          ).join(""),
          { headers: { "content-type": "application/ndjson" } },
        );
      if (said.includes('"sessions.follow"'))
        sessionStorage.setItem("trip.followed", said);
      return droppable(await sent.call(window, input, init));
    };
    // Never answers the delete, so signing out stops short of its reload, which Tear can't wait out
    Object.defineProperty(globalThis, "caches", {
      value: {
        open: async () => ({ put: async () => {}, match: async () => undefined }),
        delete: () => new Promise(() => {}),
      },
    });
  })();
`;

const session = (id: string) => SessionId.make(id);

const long = (id: string, call: string): Line => ({
  id,
  role: "assistant",
  text: "",
  parts: [
    {
      type: "tool",
      id: call,
      name: "bash",
      state: {
        status: "completed",
        input: { command: "mise run check" },
        content: [
          {
            type: "text",
            text: `${"ok ".repeat(1000)}MIDDLE-OF-IT ${"ok ".repeat(1000)}`,
          },
        ],
      },
      time: { created: 1000, ran: 1000, completed: 2000 },
    },
  ],
});

const plain = (index: number): Line => ({
  id: `m${String(index).padStart(2, "0")}`,
  role: index % 2 === 1 ? "user" : "assistant",
  text: `Line ${index}`,
});

const lines: ReadonlyArray<Line> = [
  ...Array.from({ length: 47 }, (_, index) => plain(index + 1)),
  Object.assign(long("m48", "call_gone"), { lost: true as const }),
  plain(49),
  long("m50", "call_long"),
];

const link = (id: string, owner: string) =>
  Effect.gen(function* () {
    const sessions = yield* SessionsService.Service;
    const coordinators = yield* Coordinators.Service;

    yield* sessions.link({
      session: session(id),
      machine: MachineId.make("stand-in"),
      runner: "headless",
      directory: "/work",
      title: owner,
      role: "coordinator",
      coordinator: CoordinatorId.make(owner),
    });
    yield* coordinators.attachSession({
      coordinator: CoordinatorId.make(owner),
      session: session(id),
    });
  });

const seed = Effect.gen(function* () {
  yield* link("ses_gen", "general");
  yield* link("ses_up", "upkeep");
  yield* connect([
    [session("ses_gen"), [{ id: "g1", role: "user", text: "Hello" }]],
    [session("ses_up"), lines],
  ]);
});

interface Land {
  readonly id: string;
}

const Landed = Schema.Struct({ landed: Schema.Array(Schema.String) });

const View = Schema.Struct({
  running: Schema.Boolean,
  /** What the trip is waiting for the runner to write. */
  land: Schema.NullOr(Schema.String),
  done: Schema.Boolean,
  seen: Schema.Array(Schema.String),
});

type Kind = "go" | "wait";

const expected = [
  "newest: m36 to m50, skeletons above",
  "pressed back: m36 to m50, skeletons above",
  "older: m11 to m50, nothing moved",
  "long tool: read whole",
  "gone tool: says so, with Try again",
  "switched back: without late-1, catching up",
  "switched back: late-1, up to date",
  "socket back: late-2",
  "shown again: followed after late-2",
  "reloaded: up to late-2, catching up",
  "reloaded: late-3, up to date",
  "older failing: says so, with Try again",
  "tried again: m01 there",
  "signing out: chats kept",
  "signed out: none kept",
];

/** Runs the trip's next stage in the page: it can use nothing from this file. */
const start = () => {
  const root = document.documentElement;
  const stage = sessionStorage.getItem("trip.stage") ?? "open";

  delete root.dataset["tripLand"];

  const seen: Array<string> = JSON.parse(
    sessionStorage.getItem("trip.seen") ?? "[]",
  );

  const note = (what: string) => {
    seen.push(what);
    sessionStorage.setItem("trip.seen", JSON.stringify(seen));
  };

  const next = (name: string, land?: string) => {
    sessionStorage.setItem("trip.stage", name);

    if (land !== undefined) root.dataset["tripLand"] = land;
  };

  // Tear only fires a timer due within its horizon, so a longer wait is a chain of short ones
  const wait = async (ms: number) => {
    for (let waited = 0; waited < ms; waited += 50)
      await new Promise((done) => {
        setTimeout(done, 50);
      });
  };

  const until = async (what: string, found: () => boolean) => {
    for (let tries = 0; tries < 150 && !found(); tries += 1) await wait(100);

    if (!found()) throw new Error(`no ${what}`);
  };

  const app = () => document.querySelector("upkeep-app");

  const chat = () =>
    app()?.querySelector("upkeep-chat") ??
    app()?.shadowRoot?.querySelector("upkeep-chat") ??
    undefined;

  /** The ids of every message the chat holds, drawn or not. */
  const ids = () => {
    const element = chat();

    const view =
      element !== undefined && "view" in element ? element.view : undefined;

    const transcript =
      view instanceof Object && "transcript" in view
        ? view.transcript
        : undefined;

    const messages =
      transcript instanceof Object && "messages" in transcript
        ? transcript.messages
        : undefined;

    return Array.isArray(messages)
      ? messages.map((message: { readonly id: string }) => message.id)
      : [];
  };

  const inChat = (selector: string) =>
    chat()?.shadowRoot?.querySelector(selector) ?? undefined;

  /** Whether the older messages' place is held above; its row is only drawn when near the window. */
  const filling = () => {
    const element = chat();

    const view =
      element !== undefined && "view" in element ? element.view : undefined;

    return view instanceof Object && "filling" in view && view.filling === true;
  };

  const catching = () => inChat("[data-catching]") !== undefined;

  /** The first element matching `selector` under `from`, through shadow roots. */
  const deep = (from: ParentNode, selector: string): Element | undefined => {
    const found = from.querySelector(selector);

    if (found !== null) return found;

    for (const each of from.querySelectorAll("*")) {
      const inside =
        each.shadowRoot === null ? undefined : deep(each.shadowRoot, selector);

      if (inside !== undefined) return inside;
    }

    return undefined;
  };

  const text = (node: Node): string =>
    (node instanceof Element && node.shadowRoot !== null
      ? text(node.shadowRoot)
      : "") +
    (node instanceof Text
      ? node.data
      : [...node.childNodes].map(text).join(" "));

  const press = (element: Element | undefined) => {
    if (element instanceof HTMLElement) element.click();
  };

  const pick = (coordinator: string) => {
    const shell = app()?.shadowRoot;

    shell
      ?.querySelector("upkeep-header")
      ?.shadowRoot?.querySelector("upkeep-search")
      ?.shadowRoot?.querySelector("gw-command-menu")
      ?.dispatchEvent(
        new CustomEvent("pick", {
          detail: { value: `coordinator:${coordinator}` },
        }),
      );
  };

  /** Opens a call's row, and whatever folds it's inside. */
  const open = async (call: string) => {
    const row = () => inChat(`[data-tool="${call}"]`);

    const unfold = (element: Element) =>
      press(element.shadowRoot?.querySelector("summary") ?? undefined);

    for (let tries = 0; tries < 5 && row() === undefined; tries += 1) {
      for (const fold of chat()?.shadowRoot?.querySelectorAll(
        "gw-expansion:not([open])",
      ) ?? [])
        unfold(fold);

      await wait(300);
    }

    const found = row();

    if (found === undefined) throw new Error(`no row for ${call}`);

    if (!found.hasAttribute("open")) unfold(found);

    return found;
  };

  const release = () => window.dispatchEvent(new Event("trip-release"));

  const drop = () => window.dispatchEvent(new Event("trip-drop"));

  const mute = (what: string) => sessionStorage.setItem("trip.mute", what);

  const kept = async () => {
    const all = await indexedDB.databases();

    if (all.every((each) => each.name !== "upkeep.chats")) return 0;

    return new Promise<number>((resolve, reject) => {
      const opening = indexedDB.open("upkeep.chats");

      opening.onerror = () => reject(opening.error);

      opening.onsuccess = () => {
        const database = opening.result;

        if (!database.objectStoreNames.contains("chats")) {
          database.close();
          resolve(0);

          return;
        }

        const count = database
          .transaction("chats")
          .objectStore("chats")
          .count();

        count.onsuccess = () => {
          database.close();
          resolve(count.result);
        };
      };
    });
  };

  const stages = {
    open: async () => {
      await until("the first chat", () => ids().includes("g1"));
      mute('"before":');
      pick("upkeep");
      await until(
        "the newest messages",
        () => ids().includes("m50") && filling(),
      );
      note(`newest: ${ids()[0]} to ${ids().at(-1)}, skeletons above`);

      // Left before the older ones arrived, with no transcript answered since
      pick("general");
      await until("the other chat", () => ids().includes("g1"));
      await wait(500);
      mute('"sessions.transcript"');
      pick("upkeep");
      await until("the chat as it was left", () => ids().includes("m50"));
      await wait(200);
      note(
        `pressed back: ${ids()[0]} to ${ids().at(-1)}, ${filling() ? "skeletons above" : "no skeletons"}`,
      );
      await wait(1000);

      const top = () =>
        inChat('.row[data-key="m49"]')?.getBoundingClientRect().top ?? 0;

      const before = top();

      release();
      await until("the older messages", () => ids().length > 15);
      await wait(1000);

      const moved = Math.round(top() - before);

      note(
        `older: ${ids()[0]} to ${ids().at(-1)}, ${Math.abs(moved) < 2 ? "nothing moved" : `moved ${moved}px`}`,
      );

      const whole = await open("call_long");

      await until("the whole result", () =>
        text(whole).includes("MIDDLE-OF-IT"),
      );
      note("long tool: read whole");

      const gone = await open("call_gone");
      const failed = () => deep(gone, "[data-unread]");

      await until("the failure", () => failed() !== undefined);

      const said = failed();

      if (said !== undefined && text(said).includes("Try again"))
        note("gone tool: says so, with Try again");

      pick("general");
      await until("the other chat", () => ids().includes("g1"));
      await wait(500);
      mute('"sessions.follow"');
      next("back", "late-1");
    },

    back: async () => {
      pick("upkeep");
      await until("the chat kept", () => ids().includes("m50"));
      await wait(1000);
      note(
        `switched back: ${ids().includes("late-1") ? "with" : "without"} late-1, ${catching() ? "catching up" : "up to date"}`,
      );
      release();
      await until("late-1", () => ids().includes("late-1") && !catching());
      note("switched back: late-1, up to date");
      drop();
      next("returned", "late-2");
    },

    returned: async () => {
      sessionStorage.removeItem("trip.down");
      await until("late-2", () => ids().includes("late-2"));
      note("socket back: late-2");

      let visibility = "hidden";

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibility,
      });
      document.dispatchEvent(new Event("visibilitychange"));
      await wait(500);
      sessionStorage.removeItem("trip.followed");
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      await until(
        "a follow after late-2",
        () =>
          sessionStorage
            .getItem("trip.followed")
            ?.includes('"after":"late-2"') === true,
      );
      note("shown again: followed after late-2");
      Reflect.deleteProperty(document, "visibilityState");
      drop();
      next("reload", "late-3");
    },

    reload: async () => {
      mute('"sessions.follow"');
      sessionStorage.removeItem("trip.down");
      next("reloaded");
      location.reload();
    },

    reloaded: async () => {
      await until("the kept messages", () => ids().includes("late-2"));
      await wait(1000);
      note(
        `reloaded: up to ${ids().at(-1)}, ${catching() ? "catching up" : "up to date"}`,
      );
      release();
      await until("late-3", () => ids().includes("late-3") && !catching());
      note("reloaded: late-3, up to date");

      // The older page of a held chat, answered with an error each time
      sessionStorage.setItem("trip.fail", "1");

      const scroller = inChat("[data-scroller]");

      if (scroller !== undefined) scroller.scrollTop = 0;

      await until(
        "the failure said",
        () => inChat("[data-older-failed]") !== undefined,
      );
      note("older failing: says so, with Try again");
      sessionStorage.removeItem("trip.fail");
      press(inChat("[data-older-failed] gw-button"));
      await until("the older messages", () => ids().includes("m01"));
      note("tried again: m01 there");

      pick("general");
      await until("the other chat", () => ids().includes("g1"));
      await wait(500);
      note(`signing out: ${(await kept()) > 0 ? "chats kept" : "none kept"}`);

      const header = app()?.shadowRoot?.querySelector("upkeep-header");

      press(header?.shadowRoot?.querySelector("[data-sign-out]") ?? undefined);
      await wait(500);
      press(
        header?.shadowRoot?.querySelector('[value="sign-out"]') ?? undefined,
      );

      let count = await kept();

      for (let tries = 0; tries < 50 && count > 0; tries += 1) {
        await wait(100);
        count = await kept();
      }

      note(`signed out: ${count === 0 ? "none kept" : `${count} kept`}`);
      next("done");
    },
  } satisfies Record<string, () => Promise<void>>;

  const run = Object.entries(stages).find(([name]) => name === stage)?.[1];

  root.dataset["tripRunning"] = "1";

  void (run?.() ?? Promise.resolve())
    .catch((error: Error) => {
      note(`${stage}: ${error.message}, with ${ids().join(" ")}`);
      next("done");
    })
    .then(() => delete root.dataset["tripRunning"]);
};

/** Where the trip has got to, and what it saw. */
const look = () => ({
  running: document.documentElement.dataset["tripRunning"] === "1",
  land: document.documentElement.dataset["tripLand"] ?? null,
  done: sessionStorage.getItem("trip.stage") === "done",
  seen: JSON.parse(sessionStorage.getItem("trip.seen") ?? "[]"),
});

export default sheetTest<Kind, Land, typeof View.Type>({
  id: "chat-kept",
  maxSteps: 200,
  horizonMs: 500,
  initScript: `${wireScript}\n${initScript}`,
  // The socket is down and the page signed out for part of the trip
  signedOut: true,
  seed,
  act: (change) => write(session("ses_up"), "assistant", change.id, change.id),
  observe: Effect.map(read(session("ses_up")), (messages) => ({
    landed: messages
      .map((message) => message.id)
      .filter((id) => id.startsWith("late-")),
  })),
  view: View,
  settling: (view) => view.running,
  look: (page) => page.evaluate(look),
  drive: async (page, kind) => {
    if (kind === "wait") return;

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(start);
  },
  choices: (w, _, view) => [
    view.land !== null && !serverView(w, Landed).landed.includes(view.land)
      ? step<Kind, Land>({ server: { id: view.land } })
      : step(drive<Kind, Land>(view.running || view.done ? "wait" : "go")),
  ],
  check: (_, __, view) => {
    if (view.done)
      expect(view.seen, "a-chat-opens-and-is-kept").toEqual(expected);
  },
});
