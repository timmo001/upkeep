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
 * shortcut leads), pressing Settings' Change address and its switch for this
 * phone's notifications (which the app can also refuse), switching the
 * page's light or dark mode, and pressing the chat box's way between typing
 * and voice or its Tap to speak, with words heard or none.
 * Invariants: the page asked the app for its token; until signed out the
 * token is in the page's storage, the server answers it (`page-authenticated`)
 * and the chat is loaded, with no skeleton and no pairing note, and the
 * service worker's copy of the token is kept; once the app
 * was told to clear its token, a reload leaves the page unpaired, with no
 * token and no worker copy, and its chat says so rather than showing skeleton
 * bars forever. The
 * launcher was given the manifest's four shortcuts, and once the chat has
 * loaded, one more sharing with each coordinator. A deep link lands in the
 * same document, on the sheet and coordinator it names, and one that names no
 * chat leaves the open one. Settings, inside the
 * app, shows Change address with the app's address and a notifications
 * switch that follows what the app reports, keeps its note when the app
 * refuses, and not the browser's subscribe
 * button. The system bars were told the page's scheme, and again whenever
 * its mode changes it. The loaded chat's box offers voice, words heard join
 * its draft and nothing is sent by them.
 */
import { expect } from "@anomaly/tear/mbt";
import * as Coordinators from "@upkeep/api/coordinators/Service";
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

const ViewSchema = Schema.Struct({
  /** The chat's title once it has loaded; empty before. */
  title: Schema.String,
  skeleton: Schema.Boolean,
  banner: Schema.NullOr(Schema.String),
  /** The sheet that is open. */
  sheet: Schema.NullOr(Schema.String),
  /** The sheet the address names. */
  addressed: Schema.NullOr(Schema.String),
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
    }),
  ),
  /** Whether the document the last deep link was sent to is still the one showing. */
  sameDocument: Schema.Boolean,
  /** The page's own `color-scheme`. */
  scheme: Schema.String,
  /** Whether the stand-in for the browser's caches holds the copy of the token the service worker answers from. */
  workerCopy: Schema.Boolean,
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
  { to: "./?sheet=decisions", sheet: "decisions" },
  { to: "./?sheet=work", sheet: "work" },
  { to: "./?sheet=settings", sheet: "settings" },
  { to: "./?sheet=settings&section=notifications", sheet: "settings" },
];

export default sheetTest<Action, never, typeof ViewSchema.Type>({
  id: "app",
  maxSteps: 8,
  initScript: `${appInitScript}\n  document.startViewTransition = undefined;\n`,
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
        did,
        sameDocument: root.dataset["tearMarker"] === "1",
        scheme: getComputedStyle(root).colorScheme,
        workerCopy: JSON.parse(
          sessionStorage.getItem("tear.caches") ?? "[]",
        ).includes("upkeep-worker-session"),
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
    switch (action.kind) {
      // Pressing the header's Sign out, then the popover's, as a person does
      case "sign-out":
        return page.evaluate(() => {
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
    ).toEqual([
      "/",
      "/?sheet=decisions",
      "/?sheet=work",
      "/?sheet=automations",
    ]);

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
      else if (view.did.before)
        expect(
          view.title,
          "a-deep-link-naming-no-chat-keeps-the-open-one",
        ).toEqual(view.did.before);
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

      return;
    }

    expect(snap.tokenStored, "the-apps-token-is-kept-by-the-page").toEqual(
      true,
    );

    expect(view.title !== "", "the-chat-loads").toEqual(true);
    expect(view.skeleton, "a-loaded-chat-shows-no-skeleton").toEqual(false);
    expect(view.banner, "a-paired-chat-has-no-banner").toEqual(null);
    expect(view.swap, "the-apps-chat-offers-voice").toEqual(true);

    if (view.press !== null) checkVoicePress(view.press);
    expect(
      view.workerCopy,
      "the-page-keeps-the-workers-copy-of-its-token",
    ).toEqual(true);
  },
});
