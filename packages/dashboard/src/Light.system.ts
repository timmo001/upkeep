/**
 * The Light suite: the page a light token gets, opened as the Android app
 * opens it, while its token is switched between light and full.
 *
 * Actions: switch the token's kind, reload (the only one offered until the
 * page has followed a switch), resize, store a request and its reply for this
 * token, start from scratch, tell the page the server's build changed, and
 * share a link with it: to the app (with and without a sharing shortcut's id)
 * or through the web app's share target.
 * Invariants: a reload draws the page the token now gets; a light page never
 * has the full shell defined around it, never says Upkeep (its title, its
 * thread, its box and its reload prompt), labels a reply `Reply` and gives the
 * launcher the one `Ask for help` shortcut; a connected one always has its row
 * of suggestions, and each link shared with it once in its box, and once
 * started from scratch never shows the stored thread again; a full page keeps
 * Upkeep's title and the manifest's four shortcuts, followed only by the ones
 * that share with a coordinator.
 */
import { expect } from "@anomaly/tear/mbt";
import * as Infra from "@upkeep/api/infra/Service";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { drive, sheetTest, step } from "./search/suite.ts";
import { appInitScript, serverView } from "./system-harness.ts";

const Scope = Schema.Literals(["light", "dashboard"]);

const ServerView = Schema.Struct({ scope: Scope });

const ViewSchema = Schema.Struct({
  /** Whether the page is still waiting for the server, so there's nothing to check yet. */
  asking: Schema.Boolean,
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
  suggestions: Schema.Int,
  messages: Schema.Int,
  startedFresh: Schema.Boolean,
  /** The box's text, and the links shared to the light page. */
  box: Schema.String,
  shared: Schema.Array(Schema.String),
  shortcuts: Schema.Array(
    Schema.Struct({ label: Schema.String, path: Schema.String }),
  ),
});

type Action =
  | { readonly kind: "reload"; readonly as: typeof Scope.Type }
  | { readonly kind: "start-fresh" }
  | { readonly kind: "new-build" }
  | {
      readonly kind: "share";
      readonly shortcutId?: string;
      /** Through the installed web app's share target, which loads the page with it. */
      readonly byAddress: boolean;
    };

type Act =
  | { readonly kind: "scope"; readonly scope: typeof Scope.Type }
  | { readonly kind: "thread" };

/** The page's own token: the one that's light or full, not a worker's. */
const paired = Effect.gen(function* () {
  const tokens = yield* (yield* Infra.Service).tokens();

  const found = tokens.find(
    (token) => token.scope === "light" || token.scope === "dashboard",
  );

  return found ?? (yield* Effect.die("The page's token is gone"));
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

    const sql = yield* SqlClient.SqlClient;

    for (const [n, author, text] of [
      [1, "person", "The porch light is off"],
      [2, "general", "It's back on."],
      [3, "person", "It's off again"],
    ] as const)
      yield* sql`INSERT OR IGNORE INTO requests (id, thread, author, text, at)
        VALUES (${`req_${n}`}, ${token.id}, ${author}, ${text}, ${`2026-01-01T12:0${n}:00.000Z`})`;
  });

const fullShortcuts = [
  { label: "Chat", path: "/" },
  { label: "Decisions", path: "/?sheet=decisions" },
  { label: "Work", path: "/?sheet=work" },
  { label: "Automations", path: "/?sheet=automations" },
];

export default sheetTest<Action, Act, typeof ViewSchema.Type>({
  id: "light",
  maxSteps: 10,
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
  window.fetch = function (...args) {
    const before = counted();
    const reply = monitored.apply(this, args);
    if (counted() > before) {
      document.documentElement.dataset.tearAsking = "1";
      reply
        .then((response) => response.clone().text())
        .catch(() => undefined)
        .finally(() => delete document.documentElement.dataset.tearAsking);
    }
    return reply;
  };
`,
  settling: (view) => view.asking,
  act,
  observe: Effect.map(paired, (token) => ({ scope: token.scope })),
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const light = document.querySelector("upkeep-light")?.shadowRoot;
      const composer = light?.querySelector("upkeep-composer")?.shadowRoot;
      const reload = light?.querySelector("upkeep-reload")?.shadowRoot;

      const bridge: {
        shortcuts?: Array<{ label: string; url: string }>;
      } = JSON.parse(sessionStorage.getItem("tear.bridge") ?? "{}");

      const shown: "light" | "dashboard" | null =
        light != null
          ? "light"
          : document.querySelector("upkeep-app") === null
            ? null
            : "dashboard";

      const reloadedAs: "light" | "dashboard" | null = JSON.parse(
        sessionStorage.getItem("tear.reloaded") ?? "null",
      );

      return {
        asking:
          document.documentElement.dataset["tearAsking"] === "1" ||
          light?.querySelector("gw-spinner") != null,
        shown,
        reloadedAs,
        shellDrawn: document.documentElement.dataset["tearShell"] === "drawn",
        title: document.title,
        text: [
          light?.textContent,
          composer?.textContent,
          composer?.querySelector("textarea")?.placeholder,
          reload?.textContent,
        ].join(" "),
        replyLabels: [
          ...(light?.querySelectorAll('li[data-from="general"] strong') ?? []),
        ].map((each) => each.textContent?.trim() ?? ""),
        connected: light?.querySelector("[data-fresh]:not([disabled])") != null,
        suggestions:
          light?.querySelectorAll("gw-row [data-suggestion]").length ?? 0,
        messages: light?.querySelectorAll("li.message").length ?? 0,
        startedFresh: sessionStorage.getItem("tear.fresh") !== null,
        box: composer?.querySelector("textarea")?.value ?? "",
        shared: JSON.parse(sessionStorage.getItem("tear.shared") ?? "[]"),
        shortcuts: (bridge.shortcuts ?? []).map(({ label, url }) => {
          const address = new URL(url);

          return { label, path: address.pathname + address.search };
        }),
      };
    }),
  drive: async (page, action) => {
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
      await page.evaluate((as) => {
        sessionStorage.setItem("tear.reloaded", JSON.stringify(as));
      }, action.as);
      await page.reload({ waitUntil: "load" });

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

        for (
          let tries = 0;
          tries < 100 && light?.querySelector("li.message") != null;
          tries++
        )
          await new Promise((resolve) => setTimeout(resolve, 50));

        sessionStorage.setItem("tear.fresh", "1");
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
    const { scope } = serverView(w, ServerView);
    const reload = step(drive<Action, Act>({ kind: "reload", as: scope }));

    const resize = [
      step<Action, Act>({ page: { kind: "resize", to: "phone" } }),
      step<Action, Act>({ page: { kind: "resize", to: "wide" } }),
    ];

    // Something to do while the server's answer is on its way
    if (view.asking) return resize;

    if (view.shown !== scope) return [reload];

    return [
      reload,
      step<Action, Act>({
        server: {
          kind: "scope",
          scope: scope === "light" ? "dashboard" : "light",
        },
      }),
      step<Action, Act>({ server: { kind: "thread" } }),
      ...resize,
      ...(scope === "light"
        ? [
            step(drive<Action, Act>({ kind: "new-build" })),
            ...(view.connected
              ? [
                  step(drive<Action, Act>({ kind: "start-fresh" })),
                  step(drive<Action, Act>({ kind: "share", byAddress: false })),
                  step(
                    drive<Action, Act>({
                      kind: "share",
                      shortcutId: "share:general",
                      byAddress: false,
                    }),
                  ),
                  step(drive<Action, Act>({ kind: "share", byAddress: true })),
                ]
              : []),
          ]
        : []),
    ];
  },
  check: (_w, _snap, view) => {
    if (view.reloadedAs !== null)
      expect(view.shown, "a-reload-follows-the-tokens-kind").toEqual(
        view.reloadedAs,
      );

    if (view.shown === "light") {
      expect(view.shellDrawn, "a-light-page-never-draws-the-shell").toEqual(
        false,
      );
      expect(view.title, "a-light-page-has-its-own-title").toEqual(
        "Ask for help",
      );
      expect(
        /upkeep/i.test(view.text),
        "a-light-page-never-says-upkeep",
      ).toEqual(false);
      expect(
        view.replyLabels.every((label) => label === "Reply"),
        "a-reply-is-labelled-plainly",
      ).toEqual(true);
      expect(view.shortcuts, "a-light-app-has-one-shortcut").toEqual([
        { label: "Ask for help", path: "/" },
      ]);

      if (view.connected)
        expect(
          view.suggestions >= 4,
          "a-connected-light-page-has-its-suggestions",
        ).toEqual(true);

      if (view.startedFresh)
        expect(view.messages, "started-from-scratch-stays-clear").toEqual(0);

      // Each share is in the box, unsent, exactly once, however it arrived
      if (view.connected)
        for (const link of view.shared)
          expect(
            view.box.split("\n").filter((line) => line === link).length,
            "a-share-lands-in-the-box-once",
          ).toEqual(1);

      return;
    }

    expect(view.title, "a-full-page-keeps-its-title").toEqual("Upkeep");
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
