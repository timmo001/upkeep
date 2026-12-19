/**
 * The Header suite: the one page as it opens and as the header and Search take
 * it somewhere, loaded from the server itself, which serves the built
 * dashboard, over a store holding a wiki page, a piece of work, a session and
 * a log row that Search should find, and some held items for the Decisions
 * count. Its actions load each shortcut the page's manifest lists, press a
 * header launcher, tap a drawer button, type a query, open a result, resize,
 * and (on the server) hold and answer items. It checks that every shortcut
 * opens its sheet over a chat that stays mounted, that the manifest lists
 * exactly the five shortcuts, that `/jobs` and `/attention` are a 404, that
 * Search finds each seeded item in its own group and opens it where it
 * lives, that a drawer button closes its open drawer and opens a closed one
 * and says which is showing, and that the header's held count is the
 * server's and Decisions'.
 *
 * Loading a shortcut starts a fresh document, which brings the page's streams
 * back, so the count checks hold again after it; they hold while `inputs` is 0.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId, MachineId, SessionId } from "@upkeep/api/ids";
import * as Held from "@upkeep/api/held/Service";
import * as Log from "@upkeep/api/log/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import * as Work from "@upkeep/api/work/Service";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { drive, sheetTest, step } from "./search/suite.ts";
import { launchers, serverView } from "./system-harness.ts";

const general = CoordinatorId.make("general");
const wikiPath = "notes/zebra";
const zebra = "zebra";

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const work = yield* Work.Service;
  const sessions = yield* Sessions.Service;
  const log = yield* Log.Service;
  const held = yield* Held.Service;
  const at = "2026-12-19T09:00:00.000Z";
  const markdown = "# Zebra notes\n\nAbout zebras.\n";

  yield* sql`INSERT INTO wiki_pages
    (path, title, kind, summary, coordinators, markdown, decisions, verified_at, updated_at)
    VALUES (${wikiPath}, ${"Zebra notes"}, ${"note"}, ${"About zebras"}, ${"[]"}, ${markdown}, ${"[]"}, ${null}, ${at})`;
  yield* sql`INSERT INTO wiki_search (path, title, summary, markdown)
    VALUES (${wikiPath}, ${"Zebra notes"}, ${"About zebras"}, ${markdown})`;

  const zebraWork = yield* work.create({
    kind: "task",
    title: "Zebra work",
    stages: ["build"],
    coordinator: general,
  });

  yield* sessions.link({
    session: SessionId.make("ses_zebra"),
    machine: MachineId.make("worker-a"),
    runner: "headless",
    directory: "/tmp/zebra",
    title: "Zebra session",
    work: zebraWork.id,
  });

  yield* log.append({
    kind: "system",
    text: "Zebra crossing logged",
    notable: true,
    level: "info",
  });

  for (const key of ["one", "two", "three"])
    yield* held.hold({
      key,
      kind: "decision",
      coordinator: general,
      title: `Held ${key}`,
      summary: "Held for the suite",
      choices: [
        { id: "yes", label: "Yes" },
        { id: "no", label: "No" },
      ],
      recommendation: "yes",
      about: {},
    });
}).pipe(Effect.orDie);

type Act = { readonly hold: number } | { readonly answer: number };

const act = (action: Act) =>
  Effect.gen(function* () {
    const held = yield* Held.Service;

    if ("hold" in action)
      return yield* held.hold({
        key: `more-${action.hold}`,
        kind: "decision",
        coordinator: general,
        title: `More ${action.hold}`,
        summary: "Held for the suite",
        choices: [{ id: "yes", label: "Yes" }],
        recommendation: "yes",
        about: {},
      });

    const open = yield* held.list({ states: ["open"] });
    const first = open[action.answer % Math.max(open.length, 1)];

    if (first === undefined) return;

    return yield* held.answer({
      held: first.id,
      from: "session",
      choice: "yes",
    });
  }).pipe(Effect.ignore);

const ServerView = Schema.Struct({
  open: Schema.Number,
  work: Schema.String,
  log: Schema.String,
});

const observe = Effect.gen(function* () {
  const open = yield* (yield* Held.Service).list({ states: ["open"] });
  const work = yield* (yield* Work.Service).list({});
  const log = yield* (yield* Log.Service).search({ text: zebra, limit: 5 });

  return {
    open: open.length,
    work: work.find((found) => found.title === "Zebra work")?.id ?? "",
    log: log[0]?.id ?? "",
  };
});

const ViewSchema = Schema.Struct({
  present: Schema.Boolean,
  chat: Schema.Boolean,
  sheet: Schema.NullOr(Schema.String),
  url: Schema.Struct({
    sheet: Schema.NullOr(Schema.String),
    coordinator: Schema.NullOr(Schema.String),
  }),
  query: Schema.NullOr(Schema.String),
  groups: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      busy: Schema.Boolean,
      hits: Schema.Array(Schema.String),
    }),
  ),
  decisions: Schema.Struct({
    count: Schema.NullOr(Schema.Number),
    split: Schema.NullOr(Schema.String),
  }),
  wikiText: Schema.NullOr(Schema.String),
  hit: Schema.NullOr(Schema.String),
  shortcuts: Schema.Array(Schema.String),
  statuses: Schema.Struct({
    jobs: Schema.Number,
    attention: Schema.Number,
  }),
  drawer: Schema.NullOr(Schema.String),
  expanded: Schema.Struct({ left: Schema.String, right: Schema.String }),
  tap: Schema.NullOr(
    Schema.Struct({
      side: Schema.String,
      taps: Schema.Array(
        Schema.Struct({ was: Schema.String, after: Schema.String }),
      ),
    }),
  ),
});

type DriveAct =
  | { readonly kind: "probe" }
  | { readonly kind: "goto"; readonly shortcut: string }
  | { readonly kind: "query"; readonly text: string }
  | { readonly kind: "hit"; readonly group: string; readonly id: string }
  | { readonly kind: "drawer"; readonly side: "left" | "right" };

const queries = [zebra, "kestrel", "nothing-matches-this"];

const expectedShortcuts = [
  "/",
  "/?sheet=decisions",
  "/?sheet=work",
  "/?sheet=search",
  "/?sheet=automations",
];

export default sheetTest<DriveAct, Act, typeof ViewSchema.Type>({
  id: "header",
  maxSteps: 14,
  seed,
  act,
  observe,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const app = document.querySelector("upkeep-app")?.shadowRoot;
      const search = app?.querySelector("upkeep-search")?.shadowRoot;
      const decisions = app?.querySelector("upkeep-decisions")?.shadowRoot;
      const wiki = app?.querySelector("upkeep-wiki")?.shadowRoot;
      const url = new URL(location.href);

      const text = (element: Element | null | undefined) =>
        element?.textContent?.trim() ?? null;

      const shortcuts: Array<string> = JSON.parse(
        document.documentElement.dataset["tearShortcuts"] ?? "[]",
      );

      const query: unknown = search?.querySelector("[data-query]");
      const count = text(decisions?.querySelector("[data-count]"));
      const header = app?.querySelector("upkeep-header")?.shadowRoot;

      const expanded = (side: string) =>
        header
          ?.querySelector(`button.drawer.${side}`)
          ?.getAttribute("aria-expanded") ?? "";

      const tap = document.documentElement.dataset["tearDrawer"];

      return {
        present: app != null,
        chat: app?.querySelector("upkeep-chat") != null,
        sheet:
          app?.querySelector("section.sheet")?.getAttribute("data-sheet") ??
          null,
        url: {
          sheet: url.searchParams.get("sheet"),
          coordinator: url.searchParams.get("coordinator"),
        },
        query:
          query instanceof HTMLElement && "value" in query
            ? String(query.value)
            : null,
        groups: [...(search?.querySelectorAll("[data-group]") ?? [])].map(
          (group) => ({
            key: group.getAttribute("data-group") ?? "",
            busy: group.getAttribute("aria-busy") === "true",
            hits: [...group.querySelectorAll("[data-hit]")].map(
              (hit) => hit.getAttribute("data-id") ?? "",
            ),
          }),
        ),
        decisions: {
          count: count === null ? null : Number(count),
          split:
            decisions
              ?.querySelector("[data-split][pressed]")
              ?.getAttribute("data-split") ?? null,
        },
        wikiText: text(wiki?.host),
        hit: document.documentElement.dataset["tearHit"] ?? null,
        shortcuts,
        statuses: {
          jobs: Number(document.documentElement.dataset["tearJobs"] ?? 0),
          attention: Number(
            document.documentElement.dataset["tearAttention"] ?? 0,
          ),
        },
        drawer:
          app?.host instanceof HTMLElement
            ? (app.host.dataset["drawer"] ?? null)
            : null,
        expanded: { left: expanded("left"), right: expanded("right") },
        tap: tap === undefined ? null : JSON.parse(tap),
      };
    }),
  drive: async (page, action) => {
    switch (action.kind) {
      case "probe":
        return page.evaluate(() => {
          const server =
            new URL(location.href).searchParams.get("server") ??
            location.origin;

          const root = document.documentElement;

          void fetch(new URL("/jobs", server)).then((reply) => {
            root.dataset["tearJobs"] = String(reply.status);
          });
          void fetch(new URL("/attention", server)).then((reply) => {
            root.dataset["tearAttention"] = String(reply.status);
          });
          void fetch("/manifest.webmanifest")
            .then((reply) => reply.json())
            .then((manifest: { shortcuts?: Array<{ url?: string }> }) => {
              root.dataset["tearShortcuts"] = JSON.stringify(
                (manifest.shortcuts ?? []).map((shortcut) => {
                  const resolved = new URL(
                    shortcut.url ?? "",
                    location.origin + "/",
                  );

                  return resolved.pathname + resolved.search;
                }),
              );
            });
        });

      case "goto": {
        const here = new URL(page.url());
        const target = new URL(action.shortcut, here);

        for (const name of ["server", "rpc"])
          target.searchParams.set(name, here.searchParams.get(name) ?? "");

        await page.goto(target.href, { waitUntil: "load" });

        return;
      }

      case "query":
        return page.evaluate((text) => {
          const field = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-search")
            ?.shadowRoot?.querySelector("[data-query]");

          if (field instanceof HTMLElement) {
            Object.assign(field, { value: text });
            field.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }, action.text);

      case "hit":
        return page.evaluate(
          ({ group, id }) => {
            const found = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-search")
              ?.shadowRoot?.querySelector(
                `[data-group="${group}"] [data-hit][data-id="${id}"]`,
              );

            if (found instanceof HTMLElement) {
              document.documentElement.dataset["tearHit"] =
                found.getAttribute("data-hit") ?? "";
              found.click();
            }
          },
          { group: action.group, id: action.id },
        );

      case "drawer":
        return page.evaluate(async (side) => {
          const app = document.querySelector("upkeep-app");

          const button = app?.shadowRoot
            ?.querySelector("upkeep-header")
            ?.shadowRoot?.querySelector(`button.drawer.${side}`);

          // Wide screens hide the drawer buttons; there's nothing to tap
          if (
            !(app instanceof HTMLElement) ||
            !(button instanceof HTMLElement) ||
            button.getClientRects().length === 0
          )
            return;

          // Tapped twice, so each tap both opens and closes the drawer
          const taps: Array<{ was: string; after: string }> = [];

          for (const _ of [1, 2]) {
            const was = button.getAttribute("aria-expanded") ?? "";

            button.click();

            // Lit renders in a microtask, so a frame later the page has
            await new Promise((painted) => requestAnimationFrame(painted));

            taps.push({ was, after: app.dataset["drawer"] ?? "" });
          }

          document.documentElement.dataset["tearDrawer"] = JSON.stringify({
            side,
            taps,
          });
        }, action.side);
    }
  },
  choices: (w, _snap, view) => {
    const server = serverView(w, ServerView);

    if (
      view.shortcuts.length === 0 ||
      view.statuses.jobs === 0 ||
      view.statuses.attention === 0
    )
      return [step(drive<DriveAct, Act>({ kind: "probe" }))];

    const out: Array<ReturnType<typeof step<DriveAct, Act>>> = [
      step({ page: { kind: "resize", to: "wide" } }),
      step({ page: { kind: "resize", to: "narrow" } }),
      step({ page: { kind: "resize", to: "phone" } }),
      step({ page: { kind: "close" } }),
      step({ server: { hold: server.open } }),
      step({ server: { answer: server.open } }),
      ...launchers.map((sheet) =>
        step<DriveAct, Act>({ page: { kind: "open", sheet } }),
      ),
      ...view.shortcuts.map((shortcut) =>
        step(drive<DriveAct, Act>({ kind: "goto", shortcut })),
      ),
      ...(["left", "right"] as const).map((side) =>
        step(drive<DriveAct, Act>({ kind: "drawer", side })),
      ),
    ];

    if (!view.present) return out;

    if (view.sheet === "search")
      out.push(
        ...queries.map((text) =>
          step(drive<DriveAct, Act>({ kind: "query", text })),
        ),
      );

    for (const group of view.groups)
      out.push(
        ...group.hits.map((id) =>
          step(drive<DriveAct, Act>({ kind: "hit", group: group.key, id })),
        ),
      );

    return out;
  },
  check: (w, snap, view) => {
    const server = serverView(w, ServerView);

    expect(view.present, "the-page-is-drawn").toEqual(true);
    expect(view.chat, "the-chat-stays-mounted-under-every-sheet").toEqual(true);

    if (view.shortcuts.length > 0)
      expect(view.shortcuts, "the-manifest-lists-the-five-shortcuts").toEqual(
        expectedShortcuts,
      );

    if (view.statuses.jobs > 0) {
      expect(view.statuses.jobs, "an-old-jobs-path-is-a-404").toEqual(404);
      expect(view.statuses.attention, "an-old-attention-path-is-a-404").toEqual(
        404,
      );
    }

    expect(view.sheet, "the-sheet-is-the-one-the-address-names").toEqual(
      view.url.sheet !== null && [...launchers, "wiki"].includes(view.url.sheet)
        ? view.url.sheet
        : null,
    );

    if (view.hit === "wiki") {
      expect(view.sheet, "a-wiki-result-opens-its-page-in-a-sheet").toEqual(
        "wiki",
      );
      expect(
        view.wikiText?.includes("Zebra notes"),
        "the-wiki-sheet-shows-the-page",
      ).toEqual(true);
    }

    if (view.hit === "work")
      expect(view.sheet, "a-work-result-opens-the-work-sheet").toEqual("work");

    if (view.hit === "session") {
      expect(
        view.sheet,
        "a-session-result-closes-the-sheet-onto-the-chat",
      ).toEqual(null);
      expect(
        view.url.coordinator,
        "a-session-result-selects-its-coordinator",
      ).toEqual("general");
    }

    if (view.hit === "log")
      expect(view.sheet, "a-log-result-leaves-the-sheet").toEqual(null);

    if (view.hit === "coordinator")
      expect(view.sheet, "a-coordinator-result-leaves-the-sheet").toEqual(null);

    const showing = view.sheet === null ? view.drawer : null;

    expect(
      view.expanded,
      "each-drawer-button-says-whether-its-drawer-is-showing",
    ).toEqual({
      left: String(showing === "left"),
      right: String(showing === "right"),
    });

    if (view.tap !== null) {
      const { side, taps } = view.tap;

      expect(
        taps.map((tap) => tap.after),
        "a-drawer-button-closes-its-open-drawer-and-opens-a-closed-one",
      ).toEqual(taps.map((tap) => (tap.was === "true" ? "" : side)));
    }

    const query = view.query ?? "";

    const settled =
      view.groups.length > 0 && view.groups.every((group) => !group.busy);

    const group = (key: string) =>
      view.groups.find((each) => each.key === key)?.hits ?? [];

    if (view.sheet === "search" && settled && query === zebra) {
      expect(group("wiki"), "search-finds-the-wiki-page").toEqual([wikiPath]);
      expect(group("work"), "search-finds-the-work").toEqual([server.work]);
      expect(group("sessions"), "search-finds-the-session").toEqual([
        "ses_zebra",
      ]);
      expect(group("log"), "search-finds-the-log-row").toEqual([server.log]);
      expect(group("coordinators"), "search-names-no-coordinator").toEqual([]);
    }

    if (view.sheet === "search" && settled && query === "kestrel")
      expect(
        group("coordinators"),
        "search-matches-coordinators-by-name",
      ).toEqual(["kestrel"]);

    if (view.sheet === "search" && settled && query === "nothing-matches-this")
      expect(
        view.groups.flatMap((each) => each.hits),
        "search-finds-nothing-for-nothing",
      ).toEqual([]);

    if (snap.inputs > 0) return;

    expect(snap.heldCount, "the-header-counts-the-servers-open-items").toEqual(
      server.open,
    );

    if (view.decisions.split === "all")
      expect(
        view.decisions.count,
        "decisions-shows-what-the-header-counts",
      ).toEqual(snap.heldCount);
  },
});
