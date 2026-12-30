/**
 * The App suite: the page as the Android app opens it. The app keeps the
 * token the phone was paired with in its own storage and answers the page's
 * `token` and `clearToken` over its bridge, so here `localStorage` starts
 * empty and a stand-in bridge (`appInitScript`) holds the token, as the app
 * does. The page must ask for it and keep it before it connects, which the
 * other suites, seeding `localStorage` themselves, can't show.
 *
 * Actions: resize, Sign out (which the page confirms and then reloads on),
 * a deep link (the app telling the page where a tapped notification or
 * shortcut leads), a cold start at a coordinator's shortcut, pressing Add to
 * home screen in a coordinator's ⋮ (its row's in the left column, or the
 * chat header's; the app can also refuse or fail), pressing Settings' Change
 * address and its switch for this phone's notifications (which the app can
 * also refuse), switching the page's light or dark mode, and pressing the
 * chat box's way between typing and voice or its Tap to speak, with words
 * heard or none.
 * Invariants: the page asked the app for its token; until signed out the
 * token is in the page's storage, the server answers it (`page-authenticated`)
 * and the chat is loaded, with no skeleton and no pairing note, and the
 * service worker's copy of the token is kept; once the app
 * was told to clear its token, a reload leaves the page unpaired, with no
 * token and no worker copy, and its chat says so rather than showing skeleton
 * bars forever. The
 * launcher was given the manifest's four shortcuts, and once the chat has
 * loaded, one more sharing with each coordinator, after a cold start too. A
 * deep link lands in the same document, on the sheet and coordinator it names,
 * and one that names no chat leaves the open one; only Just ask's sheet holds
 * its controls in the header. A cold start opens the coordinator its address
 * names. A coordinator's menus offer Add to home screen and a worker's don't;
 * pressing it asks the app to pin that coordinator's chat at its absolute
 * address, and only a refusal is said, in a toast. Settings, inside the
 * app, shows Change address with the app's address and a notifications
 * switch that follows what the app reports, keeps its note when the app
 * refuses, and not the browser's subscribe
 * button. The system bars were told the page's scheme, and again whenever
 * its mode changes it. The loaded chat's box offers voice, words heard join
 * its draft and nothing is sent by them.
 */
import { expect } from "@anomaly/tear/mbt";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { CoordinatorId, MachineId, SessionId } from "@upkeep/api/ids";
import * as SessionsService from "@upkeep/api/sessions/Service";
import * as WorkService from "@upkeep/api/work/Service";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";
import {
  appAddress,
  appInitScript,
  checkVoicePress,
  pickInMenu,
  pressVoice,
  serverView,
  signOutStage,
  VoicePress,
} from "./system-harness.ts";

/** The one worker, under Upkeep, and the session Kestrel's coordinator is, so a menu has both kinds to show. */
const worker = { id: "ses_app_worker", title: "Build the camera list" };

const seed = Effect.gen(function* () {
  const work = yield* (yield* WorkService.Service).create({
    kind: "task",
    title: "Camera list",
    stages: ["build"],
    coordinator: CoordinatorId.make("upkeep"),
  });

  const sessions = yield* SessionsService.Service;

  const link = {
    machine: MachineId.make("stand-in"),
    runner: "headless",
    directory: "/work",
  } as const;

  yield* sessions.link({
    ...link,
    session: SessionId.make(worker.id),
    title: worker.title,
    role: "builder",
    work: work.id,
  });
  yield* sessions.link({
    ...link,
    session: SessionId.make("ses_app_kestrel"),
    title: "Kestrel coordinator",
    role: "coordinator",
    coordinator: CoordinatorId.make("kestrel"),
  });
});

const ServerView = Schema.Struct({
  /** The active coordinators' names by id, which their chat is titled with. */
  names: Schema.Record(Schema.String, Schema.String),
});

const observe = Effect.gen(function* () {
  const coordinators = yield* (yield* Coordinators.Service).list();

  return {
    names: Object.fromEntries(
      coordinators.flatMap((found) =>
        found.state === "active" ? [[found.id, found.name]] : [],
      ),
    ),
  };
});

/** A press of Add to home screen: whether the menu was there to open, whether it offered it, what the app was asked and what was said. */
const HomeScreen = Schema.Struct({
  worker: Schema.Boolean,
  answer: Schema.String,
  opened: Schema.Boolean,
  offered: Schema.Boolean,
  asked: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      url: Schema.String,
      icon: Schema.optional(Schema.String),
    }),
  ),
  /** The coordinator's chat as an absolute address on this page's server. */
  url: Schema.String,
  toast: Schema.NullOr(Schema.String),
});

const ViewSchema = Schema.Struct({
  /** The chat's title once it has loaded; empty before. */
  title: Schema.String,
  skeleton: Schema.Boolean,
  banner: Schema.NullOr(Schema.String),
  /** The sheet that is open. */
  sheet: Schema.NullOr(Schema.String),
  /** The sheet the address names. */
  addressed: Schema.NullOr(Schema.String),
  /** How many controls the open sheet's header holds of the area's own. */
  sheetActions: Schema.Number,
  /** What the last action was, when it was one the checks follow. */
  did: Schema.NullOr(
    Schema.Struct({
      kind: Schema.String,
      sheet: Schema.NullOr(Schema.String),
      coordinator: Schema.NullOr(Schema.String),
      /** The title of the chat that was open when a deep link was sent. */
      before: Schema.optional(Schema.String),
      /** Whether the app's stand-in refused the press the action made. */
      refused: Schema.optional(Schema.Boolean),
      /** Whether a deep link named a worker's chat. */
      worker: Schema.optional(Schema.Boolean),
      /** The left column row whose menu was opened; null for the header's ⋮. */
      row: Schema.optional(Schema.NullOr(Schema.String)),
      homeScreen: Schema.optional(HomeScreen),
    }),
  ),
  /** The coordinator the page was last cold started at, until another action. */
  cold: Schema.NullOr(Schema.String),
  /** The coordinator the address names. */
  chatAddressed: Schema.NullOr(Schema.String),
  /** Whether the document the last deep link was sent to is still the one showing. */
  sameDocument: Schema.Boolean,
  /** The page's own `color-scheme`. */
  scheme: Schema.String,
  /** Whether the stand-in for the browser's caches holds the copy of the token the service worker answers from. */
  workerCopy: Schema.Boolean,
  /** Whether the reply whose ideas Just ask had opened is still kept. */
  ideasKept: Schema.Boolean,
  /** What the app's stand-in was told: each scheme, the launcher's shortcut addresses and where it says this phone's pushes stand. */
  bridge: Schema.Struct({
    bars: Schema.Array(Schema.String),
    shortcuts: Schema.Array(Schema.String),
    push: Schema.String,
  }),
  /** The chat box's way between typing and voice, when it can be pressed, and whether it's by voice. */
  swap: Schema.Boolean,
  voice: Schema.Boolean,
  listening: Schema.Boolean,
  /** The last press of a voice button. */
  press: Schema.NullOr(VoicePress),
  /** Settings' app controls, once it has loaded. */
  settings: Schema.NullOr(
    Schema.Struct({
      address: Schema.String,
      changeAddress: Schema.Boolean,
      browserSubscribe: Schema.Boolean,
      push: Schema.NullOr(
        Schema.Struct({ label: Schema.String, loading: Schema.Boolean }),
      ),
      /** The tone of the note under the notifications, when there is one. */
      note: Schema.NullOr(Schema.String),
    }),
  ),
});

type Action =
  | { readonly kind: "sign-out" }
  | {
      readonly kind: "deep-link";
      readonly to: string;
      readonly sheet: string | null;
      readonly coordinator: string | null;
    }
  | { readonly kind: "cold-start"; readonly coordinator: string }
  | {
      readonly kind: "home-screen";
      /** The coordinator's row or the worker's in the left column, or the header's ⋮ for the open chat. */
      readonly row: string | null;
      readonly answer: "pinned" | "refused" | "failed";
    }
  | { readonly kind: "change-address" }
  | { readonly kind: "phone-push" }
  | { readonly kind: "phone-push-refused" }
  | { readonly kind: "mode"; readonly to: "light" | "dark" }
  | {
      readonly kind: "voice";
      readonly press: "swap" | "speak";
      readonly heard: string | null;
    };

const links: ReadonlyArray<{
  readonly to: string;
  readonly sheet: string | null;
}> = [
  { to: "./", sheet: null },
  { to: "./?sheet=just-ask", sheet: "just-ask" },
  { to: "./?sheet=decisions", sheet: "decisions" },
  { to: "./?sheet=work", sheet: "work" },
  { to: "./?sheet=settings", sheet: "settings" },
  { to: "./?sheet=settings&section=notifications", sheet: "settings" },
  { to: `./?coordinator=upkeep&session=${worker.id}`, sheet: null },
];

export default sheetTest<Action, never, typeof ViewSchema.Type>({
  id: "app",
  maxSteps: 8,
  initScript: `${appInitScript}\n  document.startViewTransition = undefined;\n`,
  seed,
  observe,
  view: ViewSchema,
  settling: (view) => view.listening,
  look: (page) =>
    page.evaluate(() => {
      const app = document.querySelector("upkeep-app")?.shadowRoot;
      const chat = app?.querySelector("upkeep-chat")?.shadowRoot;
      const settings = app?.querySelector("upkeep-settings")?.shadowRoot;
      const sheet = app?.querySelector("gw-sheet[data-name=sheet]");
      const root = document.documentElement;

      const bridge: {
        bars?: Array<string>;
        shortcuts?: Array<{ url: string }>;
        push?: string;
      } = JSON.parse(sessionStorage.getItem("tear.bridge") ?? "{}");

      const did: {
        kind: string;
        sheet: string | null;
        coordinator: string | null;
        before?: string;
        refused?: boolean;
        worker?: boolean;
        row?: string | null;
        homeScreen?: typeof HomeScreen.Type;
      } | null = JSON.parse(root.dataset["tearHit"] ?? "null");

      const push = settings?.querySelector("[data-phone-push]");
      const composer = chat?.querySelector("upkeep-composer")?.shadowRoot;

      const press: typeof VoicePress.Type | null = JSON.parse(
        root.dataset["tearVoice"] ?? "null",
      );

      return {
        swap: composer?.querySelector("[data-swap]:not([disabled])") != null,
        voice: composer?.querySelector("[data-speak]") != null,
        listening: composer?.querySelector("[data-speak][loading]") != null,
        press,
        cold: sessionStorage.getItem("tear.cold"),
        chatAddressed: new URL(location.href).searchParams.get("coordinator"),
        title:
          app?.querySelector("[data-session-bar] h2")?.textContent?.trim() ??
          "",
        skeleton: chat?.querySelector("[data-skeleton]") != null,
        banner:
          chat?.querySelector("[data-banner]")?.getAttribute("data-banner") ??
          null,
        sheet:
          sheet instanceof HTMLElement && "open" in sheet && sheet.open === true
            ? sheet.getAttribute("data-sheet")
            : null,
        addressed: new URL(location.href).searchParams.get("sheet"),
        sheetActions:
          sheet?.querySelector("[data-sheet-actions]")?.childElementCount ?? 0,
        did,
        sameDocument: root.dataset["tearMarker"] === "1",
        scheme: getComputedStyle(root).colorScheme,
        workerCopy: JSON.parse(
          sessionStorage.getItem("tear.caches") ?? "[]",
        ).includes("upkeep-worker-session"),
        ideasKept: localStorage.getItem("upkeep.light.ideas") !== null,
        bridge: {
          bars: bridge.bars ?? [],
          // As addresses on this page's own server, so they read as the manifest's do
          shortcuts: (bridge.shortcuts ?? []).map((shortcut) => {
            const url = new URL(shortcut.url);

            return (
              (url.origin === location.origin ? "" : url.origin) +
              url.pathname +
              url.search
            );
          }),
          push: bridge.push ?? "",
        },
        settings:
          settings?.querySelector('[data-section="notifications"]') == null
            ? null
            : {
                address:
                  settings
                    .querySelector("[data-app-address] .muted")
                    ?.textContent?.trim() ?? "",
                changeAddress:
                  settings.querySelector("[data-change-address]") != null,
                browserSubscribe:
                  settings.querySelector("[data-subscribe-here]") != null,
                push:
                  push == null
                    ? null
                    : {
                        label: push.textContent?.trim() ?? "",
                        loading: push.hasAttribute("loading"),
                      },
                note:
                  settings
                    .querySelector('[data-note="notifications"]')
                    ?.getAttribute("data-tone") ?? null,
              },
      };
    }),
  drive: async (page, action) => {
    // A cold start is remembered only until the next thing done to the page
    await page.evaluate(() => sessionStorage.removeItem("tear.cold"));

    switch (action.kind) {
      // The app opening the page at a pinned shortcut's address, with the launcher's list emptied first so only this load can fill it
      case "cold-start": {
        const url = await page.evaluate((coordinator) => {
          const bridge = JSON.parse(
            sessionStorage.getItem("tear.bridge") ?? "{}",
          );

          sessionStorage.setItem(
            "tear.bridge",
            JSON.stringify({ ...bridge, shortcuts: [] }),
          );
          sessionStorage.setItem("tear.cold", coordinator);

          const here = new URL(location.href);
          const target = new URL("./", here);

          for (const name of ["server", "rpc"])
            target.searchParams.set(name, here.searchParams.get(name) ?? "");

          target.searchParams.set("coordinator", coordinator);

          return target.href;
        }, action.coordinator);

        await page.goto(url);

        return;
      }

      // Opening a ⋮ and pressing Add to home screen in it, as a person does
      case "home-screen":
        return page.evaluate(
          async ({ row, answer }) => {
            const app = document.querySelector("upkeep-app")?.shadowRoot;
            const column = app?.querySelector("upkeep-sessions")?.shadowRoot;

            const header = app?.querySelector(
              "[data-session-bar] upkeep-session-menu",
            );

            const drawn = async (element: Element | null | undefined) => {
              if (element != null && "updateComplete" in element)
                await element.updateComplete;
            };

            const opened = new URL(location.href).searchParams;

            const link = [
              ...(column?.querySelectorAll("gw-nav-list.agents") ?? []),
            ]
              .map((list) =>
                list.shadowRoot?.querySelector(
                  `button.link[data-key="${row}"]`,
                ),
              )
              .find((found) => found != null);

            const menu =
              row === null
                ? header?.shadowRoot?.querySelector("gw-menu-button")
                : column?.querySelector("gw-context-menu");

            const worker =
              row === null ? opened.has("session") : row.startsWith("session:");

            const coordinator =
              row?.replace(/^coordinator:/, "") ??
              opened.get("coordinator") ??
              "general";

            sessionStorage.setItem("tear.pin", answer);
            document.querySelector("body > gw-toaster")?.remove();

            const asked = () =>
              JSON.parse(sessionStorage.getItem("tear.bridge") ?? "{}").pinned;

            const before = asked().length;

            if (row === null)
              menu?.shadowRoot?.querySelector("button")?.click();
            else
              link?.dispatchEvent(
                new MouseEvent("contextmenu", {
                  bubbles: true,
                  cancelable: true,
                  composed: true,
                }),
              );

            await drawn(menu);
            await drawn(menu);

            const items = [
              ...(menu?.shadowRoot?.querySelectorAll("[role=menuitem]") ?? []),
            ];

            const item = items.find(
              (each) => each.getAttribute("value") === "pin",
            );

            if (item instanceof HTMLElement) item.click();

            // The app answers in a microtask, and the toast draws after it
            for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();

            if (menu != null && "close" in menu) menu.close();

            await drawn(menu);

            const toaster = document.querySelector("body > gw-toaster");

            await drawn(toaster);

            const url = new URL(
              `./?coordinator=${coordinator}`,
              document.baseURI,
            );

            document.documentElement.dataset["tearHit"] = JSON.stringify({
              kind: "home-screen",
              sheet: null,
              coordinator,
              row,
              homeScreen: {
                worker,
                answer,
                opened: items.length > 0,
                offered: item !== undefined,
                asked: asked().slice(before),
                url: url.href,
                toast:
                  toaster?.shadowRoot
                    ?.querySelector(".toast")
                    ?.textContent?.trim() ?? null,
              },
            });
          },
          { row: action.row, answer: action.answer },
        );

      // Pressing the header's Sign out, then the popover's, as a person does
      case "sign-out":
        return page.evaluate(() => {
          // As Just ask on this device would have left it
          localStorage.setItem("upkeep.light.ideas", '"req_opened"');

          const header = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-header")?.shadowRoot;

          const press = (selector: string) => {
            const button = header?.querySelector(selector);

            if (button instanceof HTMLElement) button.click();
          };

          press("[data-sign-out]");
          press("gw-popover gw-button[value='sign-out']");
        });

      // What the app sends when a tapped notification or shortcut leads somewhere: the address, on this page's own server
      case "deep-link":
        return page.evaluate(async (link) => {
          const root = document.documentElement;
          const here = new URL(location.href);
          const target = new URL(link.to, here);

          for (const name of ["server", "rpc"])
            target.searchParams.set(name, here.searchParams.get(name) ?? "");

          root.dataset["tearMarker"] = "1";
          root.dataset["tearHit"] = JSON.stringify({
            kind: "deep-link",
            sheet: link.sheet,
            coordinator: link.coordinator,
            worker: target.searchParams.has("session"),
            before:
              document
                .querySelector("upkeep-app")
                ?.shadowRoot?.querySelector("[data-session-bar] h2")
                ?.textContent?.trim() ?? "",
          });
          globalThis.groundworkShell?.onmessage?.({
            data: JSON.stringify({
              type: "message",
              name: "deepLink",
              data: { url: target.href },
            }),
          });

          // Lit renders in a microtask; tear holds frames and timers while this runs
          const app = document.querySelector("upkeep-app");
          const chat = app?.shadowRoot?.querySelector("upkeep-chat");

          for (const element of [app, chat])
            if (element != null && "updateComplete" in element)
              await element.updateComplete;
        }, action);

      case "change-address":
      case "phone-push":
      case "phone-push-refused":
        return page.evaluate(async (kind) => {
          const root = document.documentElement;

          const refusals = () =>
            JSON.parse(sessionStorage.getItem("tear.bridge") ?? "{}").refused ??
            0;

          const before = refusals();
          const hit = { kind, sheet: null, coordinator: null };

          root.dataset["tearHit"] = JSON.stringify(hit);

          if (kind === "phone-push-refused")
            sessionStorage.setItem("tear.refuse", "1");

          const app = document.querySelector("upkeep-app");

          const button = app?.shadowRoot
            ?.querySelector("upkeep-settings")
            ?.shadowRoot?.querySelector(
              kind === "change-address"
                ? "[data-change-address]"
                : "[data-phone-push]",
            );

          if (button instanceof HTMLElement) button.click();

          // The app answers in a microtask, and the page redraws after it
          for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();

          if (app != null && "updateComplete" in app) await app.updateComplete;

          // A press that never reached the switch leaves nothing to refuse
          sessionStorage.removeItem("tear.refuse");
          root.dataset["tearHit"] = JSON.stringify({
            ...hit,
            refused: refusals() > before,
          });
        }, action.kind);

      case "mode":
        return page.evaluate(pickInMenu, `mode:${action.to}`);

      case "voice":
        return page.evaluate(pressVoice, {
          light: false,
          press: action.press,
          heard: action.heard,
        });
    }
  },
  choices: (w, snap, view) => {
    const server = serverView(w, ServerView);
    const paired = signOutStage(snap) === "none";

    const speech = (press: "swap" | "speak", heard: string | null) =>
      step(drive<Action, never>({ kind: "voice", press, heard }));

    return [
      ...(paired && view.swap
        ? [
            speech("swap", "check the gate"),
            ...(view.voice
              ? [speech("speak", "and the light"), speech("speak", null)]
              : []),
          ]
        : []),
      step({ page: { kind: "resize", to: "phone" } }),
      step({ page: { kind: "resize", to: "wide" } }),
      step(drive<Action, never>({ kind: "mode", to: "light" })),
      step(drive<Action, never>({ kind: "mode", to: "dark" })),
      step(drive<Action, never>({ kind: "change-address" })),
      step(drive<Action, never>({ kind: "phone-push" })),
      step(drive<Action, never>({ kind: "phone-push-refused" })),
      ...(paired
        ? [
            step(drive<Action, never>({ kind: "sign-out" })),
            ...links.map((link) =>
              step(
                drive<Action, never>({
                  kind: "deep-link",
                  ...link,
                  coordinator: null,
                }),
              ),
            ),
            ...Object.keys(server.names).map((coordinator) =>
              step(
                drive<Action, never>({
                  kind: "deep-link",
                  to: `./?coordinator=${coordinator}`,
                  sheet: null,
                  coordinator,
                }),
              ),
            ),
            step(
              drive<Action, never>({
                kind: "cold-start",
                coordinator: "kestrel",
              }),
            ),
            ...(["pinned", "refused", "failed"] as const).flatMap((answer) =>
              [
                null,
                "coordinator:upkeep",
                "coordinator:kestrel",
                `session:${worker.id}`,
              ].map((row) =>
                step(
                  drive<Action, never>({ kind: "home-screen", row, answer }),
                ),
              ),
            ),
          ]
        : []),
    ];
  },
  check: (w, snap, view) => {
    const server = serverView(w, ServerView);

    expect(
      snap.bridgeCalls.includes("token"),
      "the-page-asks-the-app-for-its-token",
    ).toEqual(true);

    // The manifest's four, then, once the chat has listed them, one sharing with each coordinator
    expect(
      view.bridge.shortcuts.slice(0, 4),
      "the-launcher-gets-the-manifests-shortcuts",
    ).toEqual(["/", "/?view=simple", "/?sheet=decisions", "/?sheet=work"]);

    // The Work sheet has one of its own, New work
    if (view.sheet !== null && view.sheet !== "just-ask")
      expect(
        view.sheetActions <= (view.sheet === "work" ? 1 : 0),
        "only-just-ask-holds-its-sheets-controls",
      ).toEqual(true);

    const signedOut = signOutStage(snap);

    if (signedOut === "reloaded")
      expect(
        view.bridge.shortcuts.slice(4),
        "signing-out-takes-back-the-sharing-shortcuts",
      ).toEqual([]);
    else if (signedOut === "none" && view.title !== "")
      expect(
        view.bridge.shortcuts.slice(4).toSorted(),
        "the-launcher-offers-each-coordinator-to-share-with",
      ).toEqual(
        Object.keys(server.names)
          .map((id) => `/?coordinator=${id}`)
          .toSorted(),
      );

    // Told once the page connected, and again with each change of its mode
    if (view.scheme === "light" || view.scheme === "dark")
      expect(
        view.bridge.bars.at(-1),
        "the-system-bars-follow-the-pages-scheme",
      ).toEqual(view.scheme);

    if (view.did?.kind === "deep-link") {
      expect(view.sameDocument, "a-deep-link-lands-without-a-reload").toEqual(
        true,
      );
      expect(
        view.addressed,
        "a-deep-link-puts-its-sheet-in-the-address",
      ).toEqual(view.did.sheet);
      expect(view.sheet, "a-deep-link-opens-the-sheet-it-names").toEqual(
        view.did.sheet,
      );

      if (view.did.coordinator !== null)
        expect(view.title, "a-deep-link-shows-the-coordinators-chat").toEqual(
          server.names[view.did.coordinator] ?? "",
        );
      else if (view.did.worker === true)
        expect(view.title, "a-deep-link-shows-the-workers-chat").toEqual(
          worker.title,
        );
      else if (view.did.before)
        expect(
          view.title,
          "a-deep-link-naming-no-chat-keeps-the-open-one",
        ).toEqual(view.did.before);
    }

    if (view.cold !== null) {
      expect(view.title, "a-cold-start-opens-the-coordinator").toEqual(
        server.names[view.cold] ?? "",
      );
      expect(view.chatAddressed, "a-cold-start-keeps-its-address").toEqual(
        view.cold,
      );
    }

    const press = view.did?.homeScreen;
    const pinned = view.did?.coordinator ?? "";

    // The header's ⋮ is there for a coordinator whether or not it has a session; a row may be folded away
    if (press !== undefined && view.did?.row === null && !press.worker)
      expect(press.opened, "the-coordinators-chat-has-a-menu").toEqual(true);

    if (press?.opened === true) {
      const name = server.names[pinned] ?? "";

      expect(
        press.offered,
        "only-a-coordinators-menu-offers-the-home-screen",
      ).toEqual(!press.worker);
      expect(
        press.asked.map(({ icon, ...shortcut }) => ({
          ...shortcut,
          drawn: icon !== undefined,
        })),
        "the-app-is-asked-to-pin-that-coordinators-chat",
      ).toEqual(
        press.worker || press.answer === "failed"
          ? []
          : [
              {
                id: `coordinator-${pinned}`,
                label: name,
                url: press.url,
                drawn: true,
              },
            ],
      );
      expect(press.toast, "only-a-refusal-to-pin-is-said").toEqual(
        press.worker || press.answer === "pinned"
          ? null
          : `Couldn't add ${name} to the home screen`,
      );
    }

    // Pressed with Settings open; with it closed there is nothing to press
    if (view.did?.kind === "change-address" && view.settings !== null)
      expect(
        snap.bridgeCalls.includes("changeAddress"),
        "change-address-asks-the-app-for-its-address-screen",
      ).toEqual(true);

    // The app can't change the phone's pushes: the note that says so stays up
    if (view.did?.kind === "phone-push-refused" && view.did.refused === true)
      expect(
        view.settings?.note ?? null,
        "a-refused-phone-switch-keeps-its-note",
      ).toEqual("bad");

    if (view.settings !== null) {
      expect(
        view.settings.changeAddress,
        "settings-shows-change-address-inside-the-app",
      ).toEqual(true);
      expect(view.settings.address, "settings-shows-the-apps-address").toEqual(
        appAddress,
      );
      expect(
        view.settings.browserSubscribe,
        "settings-leaves-the-browsers-subscribe-to-a-browser",
      ).toEqual(false);

      expect(
        view.settings.push !== null,
        "settings-switches-this-phones-notifications-through-the-app",
      ).toEqual(true);

      if (view.settings.push !== null && !view.settings.push.loading)
        expect(
          view.settings.push.label.startsWith("Turn off"),
          "the-switch-says-what-the-app-reports",
        ).toEqual(view.bridge.push === "subscribed");
    }

    const stage = signOutStage(snap);

    if (stage !== "none") {
      expect(snap.tokenStored, "signing-out-leaves-no-token").toEqual(false);

      // Until the page has reloaded it is still what it was
      if (stage === "pending") return;

      expect(view.banner, "an-unpaired-chat-says-so").toEqual("unpaired");
      expect(view.skeleton, "an-unpaired-chat-shows-no-skeleton").toEqual(
        false,
      );
      expect(
        view.workerCopy,
        "signing-out-takes-back-the-workers-copy",
      ).toEqual(false);
      expect(view.ideasKept, "signing-out-takes-back-the-opened-ideas").toEqual(
        false,
      );

      return;
    }

    expect(snap.tokenStored, "the-apps-token-is-kept-by-the-page").toEqual(
      true,
    );

    expect(view.title !== "", "the-chat-loads").toEqual(true);
    expect(view.skeleton, "a-loaded-chat-shows-no-skeleton").toEqual(false);

    // Nothing runs on the worker's machine, so its chat may say it can't be reached
    if (view.title !== worker.title || view.banner !== "unreachable")
      expect(view.banner, "a-paired-chat-has-no-banner").toEqual(null);
    expect(view.swap, "the-apps-chat-offers-voice").toEqual(true);

    if (view.press !== null) checkVoicePress(view.press);
    expect(
      view.workerCopy,
      "the-page-keeps-the-workers-copy-of-its-token",
    ).toEqual(true);
  },
});
