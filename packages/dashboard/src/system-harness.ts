/**
 * The shared harness of the dashboard's Tear browser suites, one suite per
 * area (`Chat`, `Sessions`, `Now`, `Work`, `Decisions`, `Automations`,
 * `Log`, `GitHub`, `Settings`, `Header`, `App` and `Light`, as `<Area>.system.ts`), so a
 * change runs only its own area's suite with `mise run test:tear:dashboard
 * <Area>`.
 *
 * The page is the built dashboard in headless Chromium under
 * `@anomaly/tear-browser`, talking to the real server, the system harness's
 * `serverHost`, over a store the suite seeds through the real services
 * (`seed`): no fixture API. The page finds the server through `?server=` and
 * holds the dashboard token the server was seeded with, so every call it
 * makes is authenticated, as a paired page's are. Its `fetch` reaches the
 * server through Tear's network, not a socket.
 *
 * `checkEverywhere` holds in every area: no page errors, the page never
 * scrolling or growing past the window (only areas scroll, inside
 * themselves), the chat never redrawn whole, and the server answering the
 * page's token. Add a check there when it must hold everywhere, and to an
 * area's suite otherwise. The snapshot also counts the page's RPC calls by
 * tag (`rpcCalls`), for the checks that a change refetches nothing.
 *
 * Streams: under tear-browser 0.4.0, once the page has had a real key or
 * pointer press (a click or `keyboard.press`), chunks on a streamed RPC
 * answer it opened before (`held.changes`) stop reaching it, with no error,
 * while a resize leaves them flowing. The snapshot counts those presses
 * (`inputs`), so a suite that checks a stream's effect offers its server
 * actions only while `inputs` is 0.
 *
 * A suite is `dashboardTest({ id, choices, check })`: its area's actions and
 * invariants, on top of these. Every suite can resize the window and open
 * and close the header's sheets (`PageAction`).
 */
import { pathToFileURL } from "node:url";
import { expect, test, type Choice, type World } from "@anomaly/tear/mbt";
import { browser, type Page } from "@anomaly/tear-browser";
import {
  dashboardSecret,
  decodeServer,
  links as systemLinks,
  serverHost,
  services,
  type ServerOptions,
} from "@upkeep/system-test/harness";
import { Schema } from "effect";
import { areas } from "./shell/registry.ts";
import { tokenKey } from "./shell/token.ts";

/** The built dashboard: the run's own build folder when `test:tear:dashboard` set DASHBOARD_OUT. */
export const distDir =
  process.env.DASHBOARD_OUT === undefined
    ? new URL("../dist/", import.meta.url)
    : pathToFileURL(`${process.env.DASHBOARD_OUT}/`);

export type Viewport = "wide" | "narrow" | "phone";

const viewports: Record<Viewport, { width: number; height: number }> = {
  wide: { width: 1280, height: 800 },
  narrow: { width: 800, height: 800 },
  phone: { width: 390, height: 800 },
};

/** The sheets the header launches, which every suite can open over the chat. */
export const launchers = areas.flatMap((area) =>
  area.launcher ? [area.id] : [],
);

/** What every suite can do to the page; areas add their own. */
export type PageAction =
  | { kind: "resize"; to: Viewport }
  | { kind: "open"; sheet: (typeof launchers)[number] }
  | { kind: "close" };

const SnapSchema = Schema.Struct({
  pageErrors: Schema.Array(Schema.String),
  docScrollTop: Schema.Number,
  docScrollHeight: Schema.Number,
  windowHeight: Schema.Number,
  /** The areas drawn, by element name. */
  areas: Schema.Array(Schema.String),
  /** How many chat elements the page has drawn so far: more than one means it was redrawn whole. */
  chatsSeen: Schema.Number,
  /** How many times a column has moved between its dock and its sheet: the areas in it start again each time, so the checks that nothing refetches allow one load more for each. */
  leftMoves: Schema.Number,
  rightMoves: Schema.Number,
  sheet: Schema.NullOr(Schema.String),
  /** Whether the server answers the page's token, as the header found: `connected` once it has. */
  remote: Schema.NullOr(Schema.String),
  /** The open held items the header counts. */
  heldCount: Schema.NullOr(Schema.Number),
  /** How many times the page has called each RPC (`sessions.list`), for the checks that nothing refetches on a change. */
  rpcCalls: Schema.Record(Schema.String, Schema.Number),
  /** How many real key and pointer presses the page has had (see the header comment on streams). */
  inputs: Schema.Number,
  /** The header's shown controls that run past either edge of the window, by label: none at any width. */
  headerClipped: Schema.Array(Schema.String),
  /** What the Android app's bridge stand-in (`appInitScript`) has been asked, in order, across reloads: nothing on a page without one. */
  bridgeCalls: Schema.Array(Schema.String),
  /** Whether the page's own storage holds a token. */
  tokenStored: Schema.Boolean,
});

export type Snap = typeof SnapSchema.Type;

export const decodeSnap = Schema.decodeUnknownSync(SnapSchema);

/**
 * Records page errors on the root element, where `observe` reads them back,
 * and counts each RPC the page sends by its tag, from the NDJSON request
 * lines in each `fetch` body, without changing what's sent. It also takes
 * `crypto.randomUUID` away, as a page that isn't a secure context (plain HTTP
 * on a LAN address) hasn't it, so every suite holds that nothing needs it.
 */
export const monitorScript = `
  Reflect.deleteProperty(Crypto.prototype, "randomUUID");
  const calls = {};
  const sent = window.fetch;
  const decoder = new TextDecoder();
  window.fetch = function (input, init) {
    try {
      const body = init && init.body;
      const text = typeof body === "string"
        ? body
        : body instanceof Uint8Array || body instanceof ArrayBuffer
          ? decoder.decode(body)
          : "";
      for (const line of text.split("\\n")) {
        if (line.trim() === "") continue;
        const message = JSON.parse(line);
        if (message && message._tag === "Request" && typeof message.tag === "string")
          calls[message.tag] = (calls[message.tag] || 0) + 1;
      }
      document.documentElement.dataset.tearRpcCalls = JSON.stringify(calls);
    } catch {}
    return sent.call(this, input, init);
  };
  const errors = [];
  let inputs = 0;
  const pressed = (event) => {
    if (!event.isTrusted) return;
    inputs += 1;
    document.documentElement.dataset.tearInputs = String(inputs);
  };
  window.addEventListener("keydown", pressed, true);
  window.addEventListener("pointerdown", pressed, true);
  const record = (message) => {
    errors.push(message);
    document.documentElement.dataset.tearPageErrors = JSON.stringify(errors);
  };
  window.addEventListener("error", (event) => {
    if (String(event.message).startsWith("ResizeObserver loop")) return;
    record(String(event.message ?? event.error));
  }, true);
  window.addEventListener("unhandledrejection", (event) => {
    record(String(event.reason));
  });
  window.addEventListener("DOMContentLoaded", () => {
    // Tear holds frames while an action runs, so a View Transition would wait for one and freeze the page: Groundwork's own fallback is to change the view straight away
    Document.prototype.startViewTransition = undefined;
    const still = document.createElement("style");
    still.textContent =
      ":root { --gw-motion-normal: 0ms; --gw-motion-fast: 0ms; --gw-motion-slow: 0ms; }";
    document.head.append(still);
  });
`;

/**
 * The page's own initial script: the monitor, and the dashboard token the
 * server was seeded with in its `localStorage`, as pairing leaves it in a
 * browser, so its calls are authenticated from the first one.
 */
export const initScript = `
  localStorage.setItem(${JSON.stringify(tokenKey)}, ${JSON.stringify(dashboardSecret)});
  ${monitorScript}
`;

/** The server address the app stand-in answers for `address`. */
export const appAddress = "https://upkeep.test/";

/**
 * The Android app's side of the bridge, as the app answers it: a stand-in for
 * `groundworkShell` which holds the dashboard token the server was seeded
 * with in its own store (`sessionStorage`, which a reload keeps, as the
 * app's preferences outlive one) and gives it for `token` until `clearToken`
 * forgets it. The page's own `localStorage` starts empty. The requests it
 * has seen are kept for `observe` (`bridgeCalls`), with what it was told by
 * `systemBars` (`bars`, the page's scheme each time), `setShortcuts`
 * (`shortcuts`) and `pinShortcut` (`pinned`, which answers false or fails
 * when `tear.pin` is `refused` or `failed`), and this phone's push state, which `subscribePush` and
 * `unsubscribePush` change, unless the next of them is to be refused
 * (`tear.refuse`), as the app does when it can't change the phone's pushes.
 * Its speech prompt hears what `tear.heard` holds, or nothing, and keeps
 * what each was asked (`prompts`). With `tear.old-app` set it is an app built
 * before speech, which answers `speechAvailable` as `Bridge.kt` answers a
 * request it has no handler for.
 *
 * It also stands in for `caches`, where the page keeps the copy of its token
 * a service worker answers notifications from (`worker-session.ts`), because
 * the browser's own CacheStorage runs outside Tear's clock: signing out waits
 * for `caches.delete` before it reloads, and under Tear that promise never
 * settles, so the reload never came and the host timed out. The stand-in
 * answers at once and keeps which caches hold something (`tear.caches`, as
 * the bridge's state is kept, across the reload), for `observe`.
 */
export const appInitScript = `
  const held = new Set(JSON.parse(sessionStorage.getItem("tear.caches") ?? "[]"));
  const keepHeld = () => sessionStorage.setItem("tear.caches", JSON.stringify([...held]));
  Object.defineProperty(globalThis, "caches", {
    value: {
      open: async (name) => ({
        put: async () => {
          held.add(name);
          keepHeld();
        },
        match: async () => undefined,
      }),
      delete: async (name) => {
        const had = held.delete(name);
        keepHeld();
        return had;
      },
    },
  });
  const bridge = JSON.parse(
    sessionStorage.getItem("tear.bridge") ??
      JSON.stringify({
        token: ${JSON.stringify(dashboardSecret)},
        calls: [],
        bars: [],
        shortcuts: [],
        pinned: [],
        push: "default",
        refused: 0,
        prompts: [],
      }),
  );
  const keep = () => sessionStorage.setItem("tear.bridge", JSON.stringify(bridge));
  const refuse = () => {
    if (sessionStorage.getItem("tear.refuse") !== "1") return;
    sessionStorage.removeItem("tear.refuse");
    bridge.refused += 1;
    throw new Error("The app refused.");
  };
  const answers = {
    info: () => ({ dev: false, version: "tear" }),
    token: () => ({ token: bridge.token }),
    clearToken: () => {
      bridge.token = null;
      return true;
    },
    address: () => ({ url: ${JSON.stringify(appAddress)} }),
    systemBars: (params) => {
      bridge.bars.push(params.scheme);
      return true;
    },
    setShortcuts: (params) => {
      bridge.shortcuts = params.shortcuts.map(({ label, url }) => ({ label, url }));
      return params.shortcuts.length;
    },
    pinShortcut: (params) => {
      const answer = sessionStorage.getItem("tear.pin");
      if (answer === "failed") throw new Error("The app refused.");
      bridge.pinned.push(params);
      return answer !== "refused";
    },
    pushState: () => bridge.push,
    subscribePush: () => {
      refuse();
      bridge.push = "subscribed";
      return bridge.push;
    },
    unsubscribePush: () => {
      refuse();
      bridge.push = "default";
      return true;
    },
    speechAvailable: () => {
      if (sessionStorage.getItem("tear.old-app") === "1")
        throw new Error("The shell has no request named speechAvailable");
      return true;
    },
    recognizeSpeech: (params) => {
      bridge.prompts.push(params.prompt ?? "");
      return JSON.parse(sessionStorage.getItem("tear.heard") ?? "null");
    },
  };
  globalThis.groundworkShell = {
    onmessage: null,
    postMessage(text) {
      const { id, name, params } = JSON.parse(text);
      bridge.calls.push(name);
      let reply;
      try {
        reply = { ok: true, value: (answers[name] ?? (() => true))(params) };
      } catch (error) {
        reply = { ok: false, error: String(error.message) };
      }
      keep();
      queueMicrotask(() =>
        globalThis.groundworkShell.onmessage?.({
          data: JSON.stringify({ type: "reply", id, ...reply }),
        }),
      );
    },
  };
  keep();
  ${monitorScript}
`;

/**
 * The page's address on the suites' server: `?server=`, and `rpc=http`
 * because Tear's hosts carry no WebSockets, so the page speaks plain HTTP
 * and every call shows in `rpcCalls`.
 */
export const pageUrl = (server: string | undefined, sheet?: string) =>
  `/?server=${encodeURIComponent(server ?? "")}&rpc=http${
    sheet === undefined ? "" : `&sheet=${sheet}`
  }`;

/** What a press of the chat box's voice buttons did, as `pressVoice` keeps it. */
export const VoicePress = Schema.Struct({
  /** What the box held before and after. */
  before: Schema.String,
  after: Schema.String,
  /** What the app's prompt was set to hear. */
  heard: Schema.NullOr(Schema.String),
  /** How many times the prompt opened, and how many messages were sent. */
  asked: Schema.Int,
  sent: Schema.Int,
  /** Whether the box is by voice afterwards. */
  voice: Schema.Boolean,
});

/**
 * Presses the chat box's way between typing and voice (`swap`) or its Tap to
 * speak (`speak`), with the app's prompt set to hear `heard`, and keeps what
 * that did on the document (`tearVoice`). Runs in the page, so it references
 * nothing outside itself.
 */
export const pressVoice = async ({
  light,
  press,
  heard,
}: {
  readonly light: boolean;
  readonly press: "swap" | "speak";
  readonly heard: string | null;
}) => {
  const host = light
    ? document.querySelector("upkeep-light")
    : document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat");

  const composer = host?.shadowRoot?.querySelector("upkeep-composer");
  const root = composer?.shadowRoot;
  const button = root?.querySelector(`[data-${press}]`);

  if (
    composer == null ||
    root == null ||
    !(button instanceof HTMLElement) ||
    !("updateComplete" in composer)
  )
    return;

  const box = () =>
    root.querySelector("textarea")?.value ??
    root.querySelector("[data-heard]")?.textContent ??
    "";

  const asked = (): number =>
    JSON.parse(sessionStorage.getItem("tear.bridge") ?? "{}").prompts.length;

  let sent = 0;

  const count = () => {
    sent += 1;
  };

  const before = box();
  const askedBefore = asked();

  composer.addEventListener("composer-send", count);
  sessionStorage.setItem("tear.heard", JSON.stringify(heard));
  button.click();

  // The app answers in a microtask, and the page redraws after it
  for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();

  await composer.updateComplete;
  composer.removeEventListener("composer-send", count);

  document.documentElement.dataset["tearVoice"] = JSON.stringify({
    before,
    after: box(),
    heard,
    asked: asked() - askedBefore,
    sent,
    voice: root.querySelector("[data-speak]") !== null,
  });
};

/** A press opens the prompt only on the way to voice, adds what it heard after the draft, and sends nothing. */
export const checkVoicePress = (press: typeof VoicePress.Type) => {
  expect(press.sent, "speaking-never-sends").toEqual(0);
  expect(press.asked, "only-voice-opens-the-prompt").toEqual(
    press.voice ? 1 : 0,
  );

  const spoken =
    press.voice && press.heard !== null
      ? `${press.before}${press.before === "" || /\s$/.test(press.before) ? "" : " "}${press.heard}`
      : press.before;

  expect(press.after, "heard-words-join-the-draft").toEqual(spoken);
};

/**
 * Opens a row's menu as a person would, by right-click, the menu key or a press
 * held on a touch screen, with events from script. It throws unless the menu
 * shows and opening it picks no row.
 */
export const openRowMenu = (
  row: ReturnType<Page["locator"]>,
  via: "right" | "key" | "hold",
) =>
  row.evaluate(
    async (element, via) => {
      const root = element.getRootNode();
      const menu = element.closest("gw-context-menu");

      if (
        !(element instanceof HTMLElement) ||
        !(root instanceof ShadowRoot) ||
        menu === null
      )
        return;

      const picked = () =>
        root.querySelector(
          ":is(li, button.cell, .item, tr)[aria-current=true]",
        );

      const before = picked();
      const at = element.getBoundingClientRect();
      const point = { clientX: at.x + 8, clientY: at.y + 8 };
      const bubbles = { bubbles: true, cancelable: true, composed: true };

      if (via === "right")
        element.dispatchEvent(
          new MouseEvent("contextmenu", { ...bubbles, ...point }),
        );
      else if (via === "key") {
        // A table's row has its button in a cell of its own
        const focus =
          element.querySelector("[data-open]") ??
          element.closest("tr")?.querySelector("button.press") ??
          element;

        if (focus instanceof HTMLElement) focus.focus();

        focus.dispatchEvent(
          new KeyboardEvent("keydown", { ...bubbles, key: "ContextMenu" }),
        );
      } else {
        const touch = {
          ...bubbles,
          ...point,
          pointerType: "touch",
          isPrimary: true,
        };

        // Tear holds timers while an action runs, so the long press's is fired by hand
        const wait = window.setTimeout;
        let fire = () => {};

        Reflect.set(window, "setTimeout", (held: () => void) => {
          fire = held;

          return 0;
        });
        element.dispatchEvent(new PointerEvent("pointerdown", touch));
        Reflect.set(window, "setTimeout", wait);
        fire();
        element.dispatchEvent(new PointerEvent("pointerup", touch));
        element.click();
      }

      // The menu's items render, then it shows
      for (let turn = 0; turn < 3; turn += 1)
        if ("updateComplete" in menu) await menu.updateComplete;

      if (menu.shadowRoot?.querySelector(":popover-open") == null)
        throw new Error(`a-rows-menu-opens-by-${via}`);

      if (picked() !== before)
        throw new Error(`opening-a-rows-menu-by-${via}-picks-nothing`);
    },
    via,
    { timeout: 3000 },
  );

/** Presses an entry of the menu `openRowMenu` left open on a row, by its value: false when it has none. */
export const chooseInRowMenu = (
  row: ReturnType<Page["locator"]>,
  value: string,
) =>
  row.evaluate(
    (element, value) => {
      const item = element
        .closest("gw-context-menu")
        ?.shadowRoot?.querySelector(
          `[role^=menuitem][value="${CSS.escape(value)}"]`,
        );

      if (!(item instanceof HTMLElement)) return false;

      item.click();

      return true;
    },
    value,
    { timeout: 3000 },
  );

/**
 * Picks an option of the header's command menu, as a press on it does, from
 * the page itself: an untrusted event, so it never counts as a real press (see
 * Streams above) and works with the menu shut. Runs in the page, so it
 * references nothing outside itself.
 */
export const pickInMenu = (value: string) => {
  const menu = document
    .querySelector("upkeep-app")
    ?.shadowRoot?.querySelector("upkeep-header")
    ?.shadowRoot?.querySelector("upkeep-search")
    ?.shadowRoot?.querySelector("gw-command-menu");

  menu?.dispatchEvent(new CustomEvent("pick", { detail: { value } }));
};

export const page = browser<void, PageAction, Snap>({
  dir: distDir,
  url: (ctx) => pageUrl(ctx.urls["server"]),
  viewport: viewports.wide,
  serviceWorkers: "stub",
  failOnPageError: false,
  initScript,
  act: async (page, action) => {
    switch (action.kind) {
      case "resize":
        await page.setViewportSize(viewports[action.to]);

        return;
      case "open":
        await page.evaluate(pickInMenu, `sheet:${action.sheet}`);

        return;
      case "close":
        await page.keyboard.press("Escape");

        return;
    }
  },
  observe: async (page) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return decodeSnap(
          await page.evaluate((tokenKeyInPage) => {
            const root = document.documentElement;

            if (root === null) throw new Error("no document yet");

            const app = document.querySelector("upkeep-app")?.shadowRoot;
            const chat = app?.querySelector("upkeep-chat");

            // Each chat element drawn is marked once, so a second one shows the
            // chat was thrown away and drawn again
            if (chat != null && chat.getAttribute("data-tear-seen") === null) {
              chat.setAttribute("data-tear-seen", "");
              root.dataset["tearChatsSeen"] = String(
                Number(root.dataset["tearChatsSeen"] ?? "0") + 1,
              );
            }

            // The page is looked at after every step, so each column that moved
            // between its dock and its sheet is counted once
            const drawers = (app?.host.getAttribute("data-drawers") ?? "")
              .split(" ")
              .filter((side) => side !== "");

            const before = root.dataset["tearDrawers"];

            if (before !== undefined && before !== drawers.join(" ")) {
              const was = before.split(" ");

              for (const side of ["left", "right"]) {
                if (was.includes(side) === drawers.includes(side)) continue;

                const key =
                  side === "left" ? "tearLeftMoves" : "tearRightMoves";

                root.dataset[key] = String(
                  Number(root.dataset[key] ?? "0") + 1,
                );
              }
            }

            root.dataset["tearDrawers"] = drawers.join(" ");

            const rawErrors: unknown = JSON.parse(
              root.dataset["tearPageErrors"] ?? "[]",
            );

            const rawCalls: unknown = JSON.parse(
              root.dataset["tearRpcCalls"] ?? "{}",
            );

            const header = app?.querySelector("upkeep-header");

            // A light token's page has no header: its thread drawn says the server answered
            const lightThread = document
              .querySelector("upkeep-light")
              ?.shadowRoot?.querySelector("[data-empty], li[data-from]");

            const count = header?.shadowRoot
              ?.querySelector("upkeep-search")
              ?.shadowRoot?.querySelector("[data-held-count]");

            return {
              pageErrors: Array.isArray(rawErrors)
                ? rawErrors.map((item) => String(item))
                : [],
              docScrollTop: document.scrollingElement?.scrollTop ?? 0,
              docScrollHeight: root.scrollHeight,
              windowHeight: window.innerHeight,
              areas: [...(app?.querySelectorAll("[data-place] > *") ?? [])].map(
                (element) => element.localName,
              ),
              chatsSeen: Number(root.dataset["tearChatsSeen"] ?? "0"),
              leftMoves: Number(root.dataset["tearLeftMoves"] ?? "0"),
              rightMoves: Number(root.dataset["tearRightMoves"] ?? "0"),
              sheet: new URL(location.href).searchParams.get("sheet"),
              remote:
                header?.getAttribute("data-remote") ??
                (lightThread == null ? null : "connected"),
              heldCount:
                count?.textContent == null ? null : Number(count.textContent),
              rpcCalls: rawCalls,
              inputs: Number(root.dataset["tearInputs"] ?? "0"),
              bridgeCalls: JSON.parse(
                sessionStorage.getItem("tear.bridge") ?? '{"calls":[]}',
              ).calls,
              tokenStored: localStorage.getItem(tokenKeyInPage) !== null,
              headerClipped: [
                ...(header?.shadowRoot?.querySelectorAll(
                  "gw-button, upkeep-search",
                ) ?? []),
              ].flatMap((control) => {
                const box = control.getBoundingClientRect();

                return box.width > 0 &&
                  (box.left < 0 || box.right > window.innerWidth)
                  ? [control.getAttribute("label") ?? control.localName]
                  : [];
              }),
            };
          }, tokenKey),
        );
      } catch (error) {
        // A page reloading itself (signing out) is read between documents: try again once the next has loaded
        if (
          attempt >= 5 ||
          !/no document yet|Execution context was destroyed/.test(String(error))
        )
          throw error;

        await page.waitForLoadState("load");
      }
    }
  },
});

const hosts = <S>(options: ServerOptions<S>) => ({
  page,
  server: serverHost(options),
});

export type DashboardWorld = World;

/**
 * Where the page stands on signing out, from what the app's bridge stand-in
 * was asked: `none` before it, `pending` once told to clear its token but
 * before the page has reloaded (which asks for the token again), `reloaded`
 * after.
 */
export const signOutStage = (snap: Snap) => {
  const cleared = snap.bridgeCalls.lastIndexOf("clearToken");

  if (cleared < 0) return "none";

  return snap.bridgeCalls.includes("token", cleared) ? "reloaded" : "pending";
};

/** The invariants that hold whichever area a suite drives. */
export const checkEverywhere = (snap: Snap, signedOut = false) => {
  expect(snap.pageErrors, "no-page-errors").toEqual([]);
  expect(snap.docScrollTop, "page-never-scrolls").toEqual(0);
  expect(snap.docScrollHeight <= snap.windowHeight, "page-fits-window").toEqual(
    true,
  );
  expect(snap.chatsSeen <= 1, "chat-never-redrawn-whole").toEqual(true);
  expect(snap.headerClipped, "every-header-control-fits-the-width").toEqual([]);
  const stage = signOutStage(snap);

  if (stage !== "pending" && !signedOut)
    expect(snap.remote, "page-authenticated").toEqual(
      stage === "reloaded" ? "unpaired" : "connected",
    );
};

/** A step: something done to the page, or to the server's services. */
export type Action<A = never, S = never> =
  { page: PageAction | A } | { server: S };

/** What the suite's `observe` read from the server's services at this step, parsed as `schema`. */
export const serverView = <S extends Schema.ConstraintDecoder<unknown>>(
  w: DashboardWorld,
  schema: S,
): S["Type"] =>
  Schema.decodeUnknownSync(schema)(decodeServer(w.snapshots["server"]).view);

/** One area's suite: its actions once the page has settled, and its invariants. */
export interface AreaSuite<A = never, S = never> {
  readonly id: string;
  readonly maxSteps: number;
  /** Rows the server's store starts with, written through its services. */
  readonly seed?: ServerOptions<S>["seed"];
  /** The suite's server actions, run on its services mid-trial. */
  readonly act?: ServerOptions<S>["act"];
  /** What to read from the server's services at each step, for `serverView`. */
  readonly observe?: ServerOptions<S>["observe"];
  readonly choices: (
    w: DashboardWorld,
    snap: Snap,
  ) => Array<Choice<Action<A, S>>>;
  readonly check: (w: DashboardWorld, snap: Snap) => void;
}

/** Declares an area's suite on the shared page and server, checking `checkEverywhere` first at every step. */
export const dashboardTest = <A = never, S = never>(suite: AreaSuite<A, S>) =>
  test<Action<A, S>>({
    id: suite.id,
    maxSteps: suite.maxSteps,
    horizonMs: 60,
    hosts: hosts<S>({
      ...(suite.seed !== undefined && { seed: suite.seed }),
      ...(suite.act !== undefined && { act: suite.act }),
      ...(suite.observe !== undefined && { observe: suite.observe }),
    }),
    services,
    links: { server: systemLinks.server, page: ["server"] },
    choices: (w) => suite.choices(w, decodeSnap(w.snapshots["page"])),
    check(w) {
      const snap = decodeSnap(w.snapshots["page"]);

      checkEverywhere(snap);
      suite.check(w, snap);
    },
  });
