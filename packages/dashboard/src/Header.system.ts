/**
 * The Header suite: the one page as it opens and as the header and its
 * command menu take it somewhere, loaded from the server itself, which serves
 * the built dashboard, over a store holding a wiki page, a piece of work, a
 * session and a log row that the menu should find, and some held items for
 * the Decisions count. Its actions load each shortcut the page's manifest
 * lists, open the menu on Ctrl+K, tell the page the server runs another build
 * (its Reload prompt must then stay pressable over any open sheet and clear of
 * the header), type a query, pick an option, tap a
 * column's button, open or shut the right column's notes, open Just ask from
 * its button, resize, and (on the server) hold and answer items. It checks that
 * every shortcut opens its sheet over a chat that stays mounted (Just ask's as a
 * sheet on a wider screen), with its box and Start from scratch,
 * that the manifest lists exactly the four shortcuts, that `/jobs` and
 * `/attention` are a 404, that the menu offers each seeded item and opens it
 * where it lives, that a column's button collapses and expands a docked
 * column or closes and opens a drawer and says which is showing, that the
 * header is one row across the window (the column buttons at its ends, no logo,
 * no header in the chat) whose theme button opens the modes and themes, and that the
 * header's held count is the server's and Decisions'. The right column shows
 * General's standard Status rows and its own note, open unless it was shut,
 * after a reload too. A machine that reports itself short of memory is named
 * in the right column's Machines card, and in the strip under the header while
 * that column isn't showing, until it recovers.
 *
 * Loading a shortcut starts a fresh document, which brings the page's streams
 * back, so the count checks hold again after it; they hold while `inputs` is 0.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId, MachineId, SessionId } from "@upkeep/api/ids";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Held from "@upkeep/api/held/Service";
import { defaultLoadLimits } from "@upkeep/api/infra/Schema";
import * as Log from "@upkeep/api/log/Service";
import * as Machines from "@upkeep/api/machines/Service";
import { protocol } from "@upkeep/api/protocol";
import * as Sessions from "@upkeep/api/sessions/Service";
import * as Work from "@upkeep/api/work/Service";
import { Connections, type WorkerClient } from "@upkeep/system-test/harness";
import { Clock, DateTime, Effect, Option, Schema } from "effect";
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

  // A handover nobody has read: it counts beside the held items everywhere
  yield* Coordinators.Service.use((service) =>
    service.send({
      kind: "handover",
      from: general,
      to: CoordinatorId.make("upkeep"),
      body: "A handover for the count",
    }),
  );

  // General's chat is the one the page opens on, so the right column shows these
  yield* Coordinators.Service.use((service) =>
    service.status({
      coordinator: general,
      tiles: [
        { label: "Zebra deploy", value: "held", state: "warn" },
        {
          label: "Zebra sweep",
          value: "going",
          state: "ok",
          kind: "running",
        },
      ],
    }),
  );
}).pipe(Effect.orDie);

type Act =
  | { readonly hold: number }
  | { readonly answer: number }
  | { readonly load: "stressed" | "calm" };

const strained = MachineId.make("worker-b");

/** A connected machine whose readings are spread over the last minute, so the server settles on a state at once. */
const report = (short: boolean) =>
  Effect.gen(function* () {
    const connections = yield* Connections;

    if (Option.isNone(yield* connections.get(strained))) {
      yield* (yield* Machines.Service).hello({
        machine: strained,
        protocol,
        version: "1.0.0",
        instance: "suite",
        capabilities: {
          os: "linux",
          arch: "x64",
          runners: [],
          tools: [],
          steps: [],
        },
      });

      yield* connections.ready(
        {
          number: yield* connections.next,
          machine: strained,
          // Nothing calls this worker: it only reports
          get client(): WorkerClient {
            throw new Error("This worker only reports its load");
          },
          close: Effect.void,
          isOpen: () => true,
        },
        Effect.void,
      );
    }

    const connection = yield* connections.get(strained);

    if (Option.isNone(connection)) return;

    const real = yield* Clock.Clock;

    for (const seconds of [62, 31, 0]) {
      const now = real.currentTimeMillisUnsafe() - seconds * 1000;

      yield* connections
        .report(
          connection.value,
          {
            at: DateTime.makeUnsafe(now),
            memory: { used: short ? 91 : 40, total: 100 },
            swap: { used: short ? 88 : 5, total: 100 },
            processor: 20,
            loadAverage: 1,
            threads: 8,
          },
          defaultLoadLimits,
        )
        .pipe(
          Effect.provideService(Clock.Clock, {
            currentTimeMillisUnsafe: () => now,
            currentTimeMillis: Effect.succeed(now),
            currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
            currentTimeNanos: Effect.succeed(BigInt(now) * 1_000_000n),
            monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: real.monotonicTimeNanos,
            sleep: (duration) => real.sleep(duration),
          }),
        );
    }
  });

const act = (action: Act) =>
  Effect.gen(function* () {
    if ("load" in action) return yield* report(action.load === "stressed");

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
  handovers: Schema.Number,
  work: Schema.String,
  log: Schema.String,
  /** The reporting machine's state, `none` before it has reported. */
  load: Schema.String,
});

const observe = Effect.gen(function* () {
  const machines = yield* (yield* Machines.Service).list();
  const open = yield* (yield* Held.Service).list({ states: ["open"] });
  const work = yield* (yield* Work.Service).list({});
  const log = yield* (yield* Log.Service).search({ text: zebra, limit: 5 });

  // The handover goes unread until its coordinator's chat is opened
  const unread = yield* (yield* Coordinators.Service).messages({
    coordinator: CoordinatorId.make("upkeep"),
    unreadOnly: true,
  });

  return {
    open: open.length,
    handovers: unread.filter(
      (message) =>
        message.kind === "handover" &&
        !message.read &&
        message.state === "open",
    ).length,
    work: work.find((found) => found.title === "Zebra work")?.id ?? "",
    log: log[0]?.id ?? "",
    load: machines.find((each) => each.id === strained)?.load?.state ?? "none",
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
  query: Schema.String,
  menuOpen: Schema.Boolean,
  options: Schema.Array(Schema.String),
  decisions: Schema.Struct({
    count: Schema.NullOr(Schema.Number),
    split: Schema.NullOr(Schema.String),
  }),
  wikiText: Schema.NullOr(Schema.String),
  /** How many headings of its own the wiki sheet draws above the page: none when the page opens with its own H1. */
  wikiHeadings: Schema.Number,
  /** The row the wiki list marks as the page open, and what the address names. */
  wikiPicked: Schema.NullOr(Schema.String),
  wikiAddressed: Schema.NullOr(Schema.String),
  /** The window, so a column's drawer is checked against the width that decides it. */
  viewport: Schema.Struct({ width: Schema.Number, height: Schema.Number }),
  /** The chip on the menu's Decisions row. */
  decisionsChip: Schema.NullOr(Schema.String),
  /** The reporting machine's line in the Machines card, and the strip while it's open. */
  machines: Schema.Struct({
    row: Schema.NullOr(Schema.String),
    strip: Schema.NullOr(Schema.String),
  }),
  /** The element that carries the jump button's held count: its own Groundwork button beside the jump button. */
  badge: Schema.NullOr(Schema.String),
  /** The same count where else it shows, when that's drawn: the Needs-you heading. */
  counts: Schema.Struct({
    needs: Schema.NullOr(Schema.Number),
  }),
  /** What pressing the count did, when it was pressed: the sheet it opened, and whether it opened the menu. */
  count: Schema.NullOr(
    Schema.Struct({
      sheet: Schema.NullOr(Schema.String),
      menuOpened: Schema.Boolean,
      name: Schema.String,
    }),
  ),
  /** Whether an Activity button of its own is anywhere in the header. Never. */
  activity: Schema.Struct({ button: Schema.Boolean }),
  hit: Schema.NullOr(Schema.String),
  shortcuts: Schema.Array(Schema.String),
  statuses: Schema.Struct({
    jobs: Schema.Number,
    attention: Schema.Number,
  }),
  drawer: Schema.NullOr(Schema.String),
  drawers: Schema.Array(Schema.String),
  collapsed: Schema.Array(Schema.String),
  expanded: Schema.Struct({ left: Schema.String, right: Schema.String }),
  tap: Schema.NullOr(
    Schema.Struct({
      side: Schema.String,
      taps: Schema.Array(
        Schema.Struct({ was: Schema.String, after: Schema.String }),
      ),
    }),
  ),
  /** What the theme button's popover held when it was pressed, when it was. */
  /** The Just ask sheet's box and its header's Start from scratch, once it has loaded. */
  justAsk: Schema.NullOr(
    Schema.Struct({ box: Schema.Boolean, startFresh: Schema.Boolean }),
  ),
  theme: Schema.NullOr(
    Schema.Struct({
      opened: Schema.Boolean,
      mode: Schema.Boolean,
      themes: Schema.Boolean,
    }),
  ),
  /** A folded Sign out, worked from the menu that holds it: offered there, asking first, and the focus back on the menu's button after Escape. */
  folded: Schema.NullOr(
    Schema.Struct({
      offered: Schema.Boolean,
      asked: Schema.Boolean,
      back: Schema.Boolean,
    }),
  ),
  /** The header as one row: across the window, its parts in order and on one line with the column buttons at its ends, no logo, no second header in the chat, and the theme as one button. */
  layout: Schema.Struct({
    fullWidth: Schema.Boolean,
    ordered: Schema.Boolean,
    oneRow: Schema.Boolean,
    atEnds: Schema.Boolean,
    brand: Schema.Boolean,
    chatHeader: Schema.Boolean,
    pickerLayout: Schema.NullOr(Schema.String),
  }),
  /** The right column's Status rows and Notes fold, once it has read them; and whether the fold should be open, after any press. */
  column: Schema.NullOr(
    Schema.Struct({
      status: Schema.Array(Schema.String),
      running: Schema.NullOr(Schema.String),
      notes: Schema.Array(Schema.String),
      open: Schema.NullOr(Schema.Boolean),
      wanted: Schema.Boolean,
    }),
  ),
  /** The Reload prompt once the page has been told the server runs another build; null before. */
  reload: Schema.NullOr(
    Schema.Struct({
      pressable: Schema.Boolean,
      belowHeader: Schema.Boolean,
      inLowerHalf: Schema.Boolean,
      inWindow: Schema.Boolean,
    }),
  ),
});

type DriveAct =
  | { readonly kind: "probe" }
  | { readonly kind: "reload" }
  | { readonly kind: "goto"; readonly shortcut: string }
  | { readonly kind: "menu" }
  | { readonly kind: "query"; readonly text: string }
  | { readonly kind: "hit"; readonly value: string }
  | { readonly kind: "count" }
  | { readonly kind: "theme" }
  | { readonly kind: "folded" }
  | { readonly kind: "just-ask" }
  | { readonly kind: "drawer"; readonly side: "left" | "right" }
  | { readonly kind: "fold" };

const queries = [zebra, "kestrel", "nothing-matches-this"];

const expectedShortcuts = [
  "/",
  "/?view=simple",
  "/?sheet=decisions",
  "/?sheet=work",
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

      const search = app
        ?.querySelector("upkeep-header")
        ?.shadowRoot?.querySelector("upkeep-search")?.shadowRoot;

      const menu = search?.querySelector("gw-command-menu");
      const decisions = app?.querySelector("upkeep-decisions")?.shadowRoot;
      const wiki = app?.querySelector("upkeep-wiki")?.shadowRoot;
      const url = new URL(location.href);

      const text = (element: Node | null | undefined) =>
        element?.textContent?.trim() ?? null;

      // What a person reads of the page in the wiki sheet: its title and the page's Markdown, which Groundwork draws inside its own shadow root
      const wikiRead =
        wiki == null
          ? null
          : [
              text(wiki.querySelector("article")),
              ...[...wiki.querySelectorAll("gw-markdown")].map((markdown) =>
                text(markdown.shadowRoot),
              ),
            ].join(" ");

      const shortcuts: Array<string> = JSON.parse(
        document.documentElement.dataset["tearShortcuts"] ?? "[]",
      );

      const count = text(decisions?.querySelector("[data-count]"));
      const header = app?.querySelector("upkeep-header")?.shadowRoot;
      const sheet = app?.querySelector("gw-sheet[data-name=sheet]");

      // A docked column's header button says whether it's open; a column that is a drawer has its button pressed while it shows
      const expanded = (side: string) =>
        header
          ?.querySelector(`gw-button[data-drawer=${side}]`)
          ?.getAttribute("aria-expanded") ?? "";

      const tap = document.documentElement.dataset["tearDrawer"];
      const host = app?.host;

      // The Reload prompt, once the version watch has told the page: is its button what a press at its middle reaches, and does it keep to the bottom, clear of the header and of a sheet's own heading at the top
      const prompt = app?.querySelector("upkeep-reload")?.shadowRoot;
      const reloadButton = prompt?.querySelector("[data-reload]");

      const reloadBox = reloadButton?.getBoundingClientRect();

      const headerBox = app
        ?.querySelector("upkeep-header")
        ?.getBoundingClientRect();

      const reloadHit =
        reloadBox === undefined
          ? null
          : prompt?.elementFromPoint(
              reloadBox.x + reloadBox.width / 2,
              reloadBox.y + reloadBox.height / 2,
            );

      const reload =
        reloadBox === undefined || headerBox === undefined
          ? null
          : {
              pressable:
                reloadHit != null &&
                (reloadHit === reloadButton ||
                  reloadHit.closest("gw-button") === reloadButton),
              belowHeader: reloadBox.top >= headerBox.bottom,
              inLowerHalf: reloadBox.top >= innerHeight / 2,
              inWindow: reloadBox.bottom <= innerHeight,
            };

      const listed = (name: string) =>
        host instanceof HTMLElement
          ? (host.dataset[name] ?? "").split(" ").filter((each) => each !== "")
          : [];

      const options: unknown =
        menu !== null && menu !== undefined && "options" in menu
          ? menu.options
          : [];

      return {
        present: app != null,
        chat: app?.querySelector("upkeep-chat") != null,
        sheet:
          sheet instanceof HTMLElement && "open" in sheet && sheet.open === true
            ? sheet.getAttribute("data-sheet")
            : null,
        url: {
          sheet: url.searchParams.get("sheet"),
          coordinator: url.searchParams.get("coordinator"),
        },
        query: document.documentElement.dataset["tearQuery"] ?? "",
        menuOpen: menu?.hasAttribute("open") === true,
        options: Array.isArray(options)
          ? options.map((option: { value?: unknown }) => String(option.value))
          : [],
        decisions: {
          count: count === null ? null : Number(count),
          split:
            decisions
              ?.querySelector("[data-area-menu]")
              ?.getAttribute("data-split") ?? null,
        },
        wikiText: wikiRead,
        wikiHeadings: wiki?.querySelectorAll("article > h2").length ?? 0,
        wikiPicked:
          wiki
            ?.querySelector("[data-wiki-row][aria-current=true]")
            ?.getAttribute("data-wiki-row") ?? null,
        wikiAddressed: url.searchParams.get("path"),
        viewport: { width: innerWidth, height: innerHeight },
        decisionsChip: Array.isArray(options)
          ? (options.find(
              (option: { value?: unknown }) =>
                option.value === "sheet:decisions",
            )?.chip ?? null)
          : null,
        machines: {
          row:
            app
              ?.querySelector("upkeep-needs")
              ?.shadowRoot?.querySelector("upkeep-machines-card")
              ?.shadowRoot?.querySelector('[data-machine="worker-b"] .words')
              ?.textContent?.trim() ?? null,
          strip:
            app
              ?.querySelector("upkeep-machine-strip")
              ?.shadowRoot?.querySelector("gw-banner[open] span")
              ?.textContent?.replace(/\s+/g, " ")
              .trim() ?? null,
        },
        badge: search?.querySelector("[data-held-count]")?.localName ?? null,
        counts: {
          needs: (() => {
            const column = app?.querySelector("upkeep-needs");
            const root = column?.shadowRoot;
            const heading = root?.querySelector("[data-count]")?.textContent;

            if (heading == null) return null;

            // What waits here, what waits elsewhere and the permission prompts above them
            const elsewhere = /\d+/.exec(
              root?.querySelector("[data-elsewhere]")?.textContent ?? "",
            )?.[0];

            return (
              Number(heading) +
              Number(elsewhere ?? 0) +
              (root
                ?.querySelector("upkeep-permissions")
                ?.shadowRoot?.querySelectorAll(
                  "[data-permissions] > li[data-held]",
                ).length ?? 0)
            );
          })(),
        },
        count: (() => {
          const pressed = document.documentElement.dataset["tearCount"];

          return pressed === undefined ? null : JSON.parse(pressed);
        })(),
        activity: {
          button:
            header?.querySelector("gw-button[data-sheet=activity]") != null,
        },
        hit: document.documentElement.dataset["tearHit"] ?? null,
        justAsk: (() => {
          const root = app?.querySelector("upkeep-just-ask")?.shadowRoot;

          return root == null
            ? null
            : {
                box:
                  root
                    .querySelector("upkeep-composer")
                    ?.shadowRoot?.querySelector("textarea") != null,
                startFresh:
                  sheet?.querySelector("[data-sheet-actions] [data-fresh]") !=
                  null,
              };
        })(),
        shortcuts,
        statuses: {
          jobs: Number(document.documentElement.dataset["tearJobs"] ?? 0),
          attention: Number(
            document.documentElement.dataset["tearAttention"] ?? 0,
          ),
        },
        drawer:
          host instanceof HTMLElement ? (host.dataset["drawer"] ?? null) : null,
        drawers: listed("drawers"),
        collapsed: listed("collapsed"),
        expanded: { left: expanded("left"), right: expanded("right") },
        tap: tap === undefined ? null : JSON.parse(tap),
        theme: (() => {
          const shown = document.documentElement.dataset["tearTheme"];

          return shown === undefined ? null : JSON.parse(shown);
        })(),
        folded: (() => {
          const shown = document.documentElement.dataset["tearFolded"];

          return shown === undefined ? null : JSON.parse(shown);
        })(),
        layout: (() => {
          const picker = header?.querySelector("gw-theme-picker");
          const session = app?.querySelector("[data-session-bar]");

          const left = header?.querySelector("gw-button[data-drawer=left]");
          const jump = header?.querySelector("upkeep-search");
          const out = header?.querySelector("gw-button[data-sign-out]");
          const right = header?.querySelector("gw-button[data-drawer=right]");
          const ask = header?.querySelector("gw-button[data-just-ask]");

          // Left to right: the left column's button, the jump button, the chat's controls, the app's group, the right column's button. What's folded into a menu isn't in the row
          const row = [left, jump, session, ask, picker, out, right].flatMap(
            (element) => {
              const box = element?.hasAttribute("data-gw-folded")
                ? undefined
                : element?.getBoundingClientRect();

              return box === undefined || box.width === 0 ? [] : [box];
            },
          );

          const middles = row.map((box) => box.top + box.height / 2);

          return {
            // The page keeps a scrollbar's room at its side, so the header spans the body, not the window
            fullWidth:
              Math.abs(
                (headerBox?.width ?? 0) -
                  document.body.getBoundingClientRect().width,
              ) < 1,
            ordered: row.every(
              (box, index) =>
                index === 0 || box.left >= (row[index - 1]?.right ?? 0) - 1,
            ),
            oneRow: Math.max(...middles) - Math.min(...middles) < 4,
            atEnds:
              (left?.getBoundingClientRect().left ?? Infinity) < 32 &&
              (headerBox?.right ?? 0) -
                (right?.getBoundingClientRect().right ?? 0) <
                32,
            brand: header?.querySelector("a.brand, img") != null,
            chatHeader:
              app
                ?.querySelector("upkeep-chat")
                ?.shadowRoot?.querySelector("header") != null,
            pickerLayout: picker?.getAttribute("layout") ?? null,
          };
        })(),
        reload,
        column: (() => {
          const root = app?.querySelector("upkeep-needs")?.shadowRoot;
          const status = root?.querySelector("gw-card[data-status]");

          if (status == null) return null;

          const fold = root?.querySelector("gw-expansion[data-notes]");

          const labels = (within: Element | null | undefined) =>
            [...(within?.querySelectorAll("dd[data-tile]") ?? [])].map(
              (row) => row.getAttribute("data-tile") ?? "",
            );

          return {
            status: labels(status),
            running: text(status.querySelector('dd[data-tile="Running"]')),
            notes: labels(fold),
            open: fold?.shadowRoot?.querySelector("details")?.open ?? null,
            // It starts open, and keeps what was last pressed over a reload
            wanted: localStorage.getItem("tearFold") !== "false",
          };
        })(),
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

      // What the version watch sends when the server runs another build than the page
      case "reload":
        return page.evaluate(() => {
          window.dispatchEvent(
            new CustomEvent("upkeep-version-changed", {
              detail: "0.0.0.r1.g0000000",
            }),
          );
        });

      case "goto": {
        const here = new URL(page.url());
        const target = new URL(action.shortcut, here);

        for (const name of ["server", "rpc"])
          target.searchParams.set(name, here.searchParams.get(name) ?? "");

        await page.goto(target.href, { waitUntil: "load" });

        return;
      }

      // Ctrl+K, as the menu's own shortcut hears it
      case "menu":
        return page.evaluate(() => {
          document.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "k",
              ctrlKey: true,
              bubbles: true,
              composed: true,
            }),
          );
        });

      case "query":
        return page.evaluate((text) => {
          const menu = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-header")
            ?.shadowRoot?.querySelector("upkeep-search")
            ?.shadowRoot?.querySelector("gw-command-menu");

          document.documentElement.dataset["tearQuery"] = text;
          menu?.dispatchEvent(
            new CustomEvent("search", { detail: { query: text } }),
          );
        }, action.text);

      case "hit":
        return page.evaluate((value) => {
          document.documentElement.dataset["tearHit"] = value.slice(
            0,
            value.indexOf(":"),
          );

          document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-header")
            ?.shadowRoot?.querySelector("upkeep-search")
            ?.shadowRoot?.querySelector("gw-command-menu")
            ?.dispatchEvent(new CustomEvent("pick", { detail: { value } }));
        }, action.value);

      case "count":
        return page.evaluate(async () => {
          const app = document.querySelector("upkeep-app");

          const search = app?.shadowRoot
            ?.querySelector("upkeep-header")
            ?.shadowRoot?.querySelector("upkeep-search")?.shadowRoot;

          const button = search?.querySelector("[data-held-count]");
          const menu = search?.querySelector("gw-command-menu");

          if (
            !(button instanceof HTMLElement) ||
            !(app instanceof HTMLElement) ||
            button.hidden
          )
            return;

          const was = menu?.hasAttribute("open") === true;
          const name = button.getAttribute("label") ?? "";

          button.click();

          // Lit renders in a microtask; tear holds frames and timers while this runs
          await Promise.resolve(
            "updateComplete" in app ? app.updateComplete : 0,
          );

          document.documentElement.dataset["tearCount"] = JSON.stringify({
            sheet: new URL(location.href).searchParams.get("sheet"),
            menuOpened: !was && menu?.hasAttribute("open") === true,
            name,
          });
        });

      case "just-ask":
        return page.evaluate(async () => {
          const app = document.querySelector("upkeep-app")?.shadowRoot;

          const button = app
            ?.querySelector("upkeep-header")
            ?.shadowRoot?.querySelector("gw-button[data-just-ask]");

          if (!(button instanceof HTMLElement)) return;

          document.documentElement.dataset["tearHit"] = "just-ask";
          button.click();
          await customElements.whenDefined("upkeep-just-ask");

          const drawn = app?.querySelector("upkeep-just-ask");

          if (drawn != null && "updateComplete" in drawn)
            await drawn.updateComplete;

          const composer = drawn?.shadowRoot?.querySelector("upkeep-composer");

          if (composer != null && "updateComplete" in composer)
            await composer.updateComplete;
        });

      case "theme":
        return (
          page
            .evaluate(async () => {
              const picker = document
                .querySelector("upkeep-app")
                ?.shadowRoot?.querySelector("upkeep-header")
                ?.shadowRoot?.querySelector("gw-theme-picker");

              const button = picker?.shadowRoot?.querySelector("[part=button]");
              const popover = picker?.shadowRoot?.querySelector("gw-popover");

              if (
                !(button instanceof HTMLElement) ||
                !(popover instanceof HTMLElement)
              )
                return;

              button.click();

              document.documentElement.dataset["tearTheme"] = JSON.stringify({
                opened: "open" in popover && popover.open === true,
                mode: popover.querySelector("[part=mode]") != null,
                themes: popover.querySelector("[part=theme]") != null,
              });
            })
            // Put back as it was, so the rest of the run starts from a shut popover
            .then(() => page.keyboard.press("Escape"))
        );

      case "folded":
        // Text this large folds everything at any width; fit() by hand, as Tear holds frames while an action runs
        return page
          .evaluate(async () => {
            const header = document
              .querySelector("upkeep-app")
              ?.shadowRoot?.querySelector("upkeep-header")?.shadowRoot;

            const bar = header?.querySelector("gw-app-bar");

            if (
              bar == null ||
              !("fit" in bar) ||
              !(bar.fit instanceof Function)
            )
              return;

            document.documentElement.style.fontSize = "400%";
            bar.fit();

            const menu =
              ("overflowMenu" in bar && bar.overflowMenu) ||
              bar.shadowRoot?.querySelector(".more");

            if (!(menu instanceof HTMLElement)) return;

            const trigger = menu.shadowRoot?.querySelector(".trigger");

            if (!(trigger instanceof HTMLElement)) return;

            trigger.focus();
            trigger.click();
            await Promise.resolve();

            const item = [
              ...(menu.shadowRoot?.querySelectorAll("button.item") ?? []),
            ].find((button) => button.textContent?.includes("Sign out"));

            if (item instanceof HTMLElement) item.click();

            await Promise.resolve();

            const popover = header?.querySelector("gw-popover");

            document.documentElement.dataset["tearFolded"] = JSON.stringify({
              offered: item !== undefined,
              asked:
                popover != null && "open" in popover && popover.open === true,
              back: false,
            });
          })
          .then(() => page.keyboard.press("Escape"))
          .then(() =>
            page.evaluate(() => {
              const root = document.documentElement;

              const bar = document
                .querySelector("upkeep-app")
                ?.shadowRoot?.querySelector("upkeep-header")
                ?.shadowRoot?.querySelector("gw-app-bar");

              let focused = document.activeElement;

              while (focused?.shadowRoot?.activeElement)
                focused = focused.shadowRoot.activeElement;

              const found = root.dataset["tearFolded"];

              if (found !== undefined)
                root.dataset["tearFolded"] = JSON.stringify({
                  ...JSON.parse(found),
                  back: focused?.matches(".trigger") === true,
                });

              root.style.fontSize = "";

              if (bar != null && "fit" in bar && bar.fit instanceof Function)
                bar.fit();
            }),
          );

      case "fold":
        return page.evaluate(() => {
          const fold = document
            .querySelector("upkeep-app")
            ?.shadowRoot?.querySelector("upkeep-needs")
            ?.shadowRoot?.querySelector("gw-expansion[data-notes]")?.shadowRoot;

          const details = fold?.querySelector("details");
          const summary = fold?.querySelector("summary");

          if (details == null || !(summary instanceof HTMLElement)) return;

          localStorage.setItem("tearFold", String(!details.open));
          summary.click();
        });

      case "drawer":
        return page.evaluate(async (side) => {
          const app = document.querySelector("upkeep-app");

          const button = app?.shadowRoot
            ?.querySelector("upkeep-header")
            ?.shadowRoot?.querySelector(`gw-button[data-drawer=${side}]`);

          if (!(app instanceof HTMLElement) || !(button instanceof HTMLElement))
            return;

          const header = app.shadowRoot?.querySelector("upkeep-header");

          // Lit renders in a microtask; tear holds frames and timers while this runs
          const rendered = async () => {
            for (const element of [app, header])
              if (
                element !== null &&
                element !== undefined &&
                "updateComplete" in element
              )
                await element.updateComplete;
          };

          const state = () => button.getAttribute("aria-expanded") ?? "";

          // Tapped twice, so each tap both closes and opens its column
          const taps: Array<{ was: string; after: string }> = [];

          for (const _ of [1, 2]) {
            const was = state();

            button.click();

            await rendered();

            taps.push({
              was,
              after: state(),
            });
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

    // A machine turns stressed, a phone shows the strip, and both clear when it recovers, before anything else
    if (server.load === "none")
      return [step({ server: { load: "stressed" as const } })];

    if (server.load === "stressed" && view.viewport.width >= 600)
      return [
        step({ page: { kind: "resize" as const, to: "phone" as const } }),
      ];

    if (server.load === "stressed" && view.machines.strip !== null)
      return [step({ server: { load: "calm" as const } })];

    const out: Array<ReturnType<typeof step<DriveAct, Act>>> = [
      step({ server: { load: "stressed" } }),
      step({ server: { load: "calm" } }),
      step({ page: { kind: "resize", to: "wide" } }),
      step({ page: { kind: "resize", to: "narrow" } }),
      step({ page: { kind: "resize", to: "phone" } }),
      step({ page: { kind: "close" } }),
      step({ server: { hold: server.open } }),
      step({ server: { answer: server.open } }),
      ...launchers.map((sheet) =>
        step<DriveAct, Act>({ page: { kind: "open", sheet } }),
      ),
      ...view.shortcuts
        // On a phone Just ask is a page of its own, which the Light suite covers
        .filter(
          (shortcut) =>
            shortcut !== "/?view=simple" ||
            (view.viewport.width >= 600 && view.viewport.height >= 500),
        )
        .map((shortcut) =>
          step(drive<DriveAct, Act>({ kind: "goto", shortcut })),
        ),
      step(drive<DriveAct, Act>({ kind: "just-ask" })),
      step(drive<DriveAct, Act>({ kind: "menu" })),
      step(drive<DriveAct, Act>({ kind: "reload" })),
      step(drive<DriveAct, Act>({ kind: "count" })),
      step(drive<DriveAct, Act>({ kind: "theme" })),
      // An open sheet covers the header
      ...(view.sheet === null
        ? [step(drive<DriveAct, Act>({ kind: "folded" }))]
        : []),
      ...queries.map((text) =>
        step(drive<DriveAct, Act>({ kind: "query", text })),
      ),
      // A phone's sheet covers the header, so nobody can tap a column's button under it; after Just ask's, a tap answers late
      ...(view.sheet === null || view.viewport.width >= 600
        ? (["left", "right"] as const)
        : []
      ).map((side) => step(drive<DriveAct, Act>({ kind: "drawer", side }))),
    ];

    if (!view.present) return out;

    if (view.column !== null)
      out.push(step(drive<DriveAct, Act>({ kind: "fold" })));

    for (const value of view.options)
      if (/^(coordinator|session|work|wiki|log):/.test(value))
        out.push(step(drive<DriveAct, Act>({ kind: "hit", value })));

    return out;
  },
  check: (w, snap, view) => {
    const server = serverView(w, ServerView);

    expect(view.present, "the-page-is-drawn").toEqual(true);
    expect(view.chat, "the-chat-stays-mounted-under-every-sheet").toEqual(true);

    if (view.shortcuts.length > 0)
      expect(view.shortcuts, "the-manifest-lists-the-four-shortcuts").toEqual(
        expectedShortcuts,
      );

    if (view.statuses.jobs > 0) {
      expect(view.statuses.jobs, "an-old-jobs-path-is-a-404").toEqual(404);
      expect(view.statuses.attention, "an-old-attention-path-is-a-404").toEqual(
        404,
      );
    }

    expect(
      view.url.sheet === null ||
        [...launchers, "just-ask", "wiki"].includes(view.url.sheet),
      "the-address-names-a-sheet-or-none",
    ).toEqual(true);

    if (view.hit === "just-ask")
      expect(view.sheet, "the-headers-button-opens-just-ask").toEqual(
        "just-ask",
      );

    if (view.sheet === "just-ask" && view.justAsk !== null)
      expect(
        view.justAsk,
        "just-ask-has-its-box-and-start-from-scratch",
      ).toEqual({ box: true, startFresh: true });

    if (view.hit === "wiki") {
      expect(view.sheet, "a-wiki-option-opens-its-page-in-a-sheet").toEqual(
        "wiki",
      );
      expect(
        view.wikiText?.includes("Zebra notes"),
        "the-wiki-sheet-shows-the-page",
      ).toEqual(true);
      expect(
        view.wikiHeadings,
        "a-page-that-opens-with-its-own-h1-gets-no-second-title",
      ).toEqual(0);

      expect(
        view.wikiAddressed,
        "the-address-names-the-open-wiki-page",
      ).toEqual(wikiPath);

      if (view.wikiPicked !== null)
        expect(view.wikiPicked, "the-wiki-list-marks-the-open-page").toEqual(
          wikiPath,
        );
    }

    // The Machines card and the strip say what the server says of the machine
    const columnShowing =
      !view.drawers.includes("right") && !view.collapsed.includes("right");

    if (server.load === "stressed") {
      if (view.machines.row !== null)
        expect(view.machines.row, "the-card-says-what-is-short").toEqual(
          "Memory 91%, swap 88%",
        );

      expect(
        view.machines.strip !== null,
        "the-strip-shows-while-the-column-does-not",
      ).toEqual(!columnShowing);
    } else {
      expect(view.machines.strip, "no-strip-once-it-recovers").toEqual(null);
      expect(
        view.machines.row?.includes("swap") ?? false,
        "the-card-clears-when-it-recovers",
      ).toEqual(false);
    }

    // Docking both columns at their least would leave the chat under its room below 55rem, so the right is a drawer there, and a phone's left is too
    expect(
      view.drawers.includes("right"),
      "the-right-column-is-a-drawer-where-both-docked-would-squeeze-the-chat",
    ).toEqual(view.viewport.width < 880 || view.viewport.height < 500);

    expect(
      view.drawers.includes("left"),
      "the-left-column-is-a-drawer-on-a-phone",
    ).toEqual(view.viewport.width < 600 || view.viewport.height < 500);

    if (view.hit === "work")
      expect(view.sheet, "a-work-option-opens-the-work-sheet").toEqual("work");

    if (view.hit === "session") {
      expect(
        view.sheet,
        "a-session-option-closes-the-sheet-onto-the-chat",
      ).toEqual(null);
      expect(
        view.url.coordinator,
        "a-session-option-selects-its-coordinator",
      ).toEqual("general");
    }

    if (view.hit === "log")
      expect(view.sheet, "a-log-option-leaves-the-sheet").toEqual(null);

    if (view.hit === "coordinator")
      expect(view.sheet, "a-coordinator-option-leaves-the-sheet").toEqual(null);

    // Once told, the Reload prompt is pressable over whatever is open, even a sheet, and never covers the header or a sheet's heading at the top
    if (view.reload !== null) {
      // The command menu is modal: a press outside it only closes it
      if (!view.menuOpen)
        expect(
          view.reload.pressable,
          "the-reload-prompt-is-pressable-over-any-open-sheet",
        ).toEqual(true);
      expect(
        view.reload.belowHeader && view.reload.inLowerHalf,
        "the-reload-prompt-keeps-clear-of-the-header-and-a-sheets-heading",
      ).toEqual(true);
      expect(
        view.reload.inWindow,
        "the-reload-prompt-is-within-the-window",
      ).toEqual(true);
    }

    // A docked column's button shows it open until it's collapsed; a column that is a drawer shows while it's the one open and no sheet covers it
    const showing = (side: "left" | "right") =>
      view.drawers.includes(side)
        ? view.sheet === null && view.drawer === side
        : !view.collapsed.includes(side);

    expect(
      view.expanded,
      "each-column-button-says-whether-its-column-is-showing",
    ).toEqual({
      left: String(showing("left")),
      right: String(showing("right")),
    });

    // Activity has no button of its own: the Needs-you column's card and the command menu reach it
    expect(view.activity.button, "activity-has-no-button-of-its-own").toEqual(
      false,
    );

    if (view.tap !== null)
      expect(
        view.tap.taps.map((tap) => tap.after),
        "a-column-button-closes-its-open-column-and-opens-a-closed-one",
      ).toEqual(view.tap.taps.map((tap) => String(tap.was !== "true")));

    // One header at every width: across the window, its parts in order on one line with a column's button at each end, nothing of the old logo or second header, and the theme as one button over a popover
    expect(view.layout.fullWidth, "the-header-spans-the-window").toEqual(true);
    expect(
      view.layout.ordered,
      "the-header-runs-column-jump-chat-app-column",
    ).toEqual(true);
    expect(view.layout.oneRow, "the-header-is-one-row").toEqual(true);
    expect(
      view.layout.atEnds,
      "the-column-buttons-are-at-the-headers-ends",
    ).toEqual(true);
    expect(view.layout.brand, "the-header-has-no-logo").toEqual(false);
    expect(view.layout.chatHeader, "the-chat-has-no-header-of-its-own").toEqual(
      false,
    );
    expect(
      view.layout.pickerLayout,
      "the-theme-is-one-button-over-a-popover",
    ).toEqual("popover");

    if (view.theme !== null)
      expect(
        view.theme,
        "the-theme-button-opens-the-modes-and-the-themes",
      ).toEqual({ opened: true, mode: true, themes: true });

    if (view.folded !== null)
      expect(
        view.folded,
        "a-folded-sign-out-asks-first-and-gives-the-focus-back-to-the-menu",
      ).toEqual({ offered: true, asked: true, back: true });

    // The lists load as one when the menu opens, so the wiki page being there means the rest are
    const loaded = view.options.includes(`wiki:${wikiPath}`);

    if (loaded) {
      const offers = (value: string) => view.options.includes(value);

      expect(offers("sheet:decisions"), "the-menu-offers-the-sheets").toEqual(
        true,
      );
      expect(offers("sheet:just-ask"), "the-menu-offers-just-ask").toEqual(
        true,
      );
      expect(
        offers(`wiki:${wikiPath}`),
        "the-menu-offers-the-wiki-page",
      ).toEqual(true);
      expect(offers(`work:${server.work}`), "the-menu-offers-the-work").toEqual(
        true,
      );
      expect(
        offers("session:ses_zebra"),
        "the-menu-offers-the-session",
      ).toEqual(true);
      expect(
        offers("coordinator:kestrel"),
        "the-menu-offers-the-coordinators",
      ).toEqual(true);
      expect(offers("sheet:search"), "the-menu-offers-no-search-sheet").toEqual(
        false,
      );
    }

    if (view.query === zebra && view.options.some((v) => v.startsWith("log:")))
      expect(
        view.options.filter((value) => value.startsWith("log:")),
        "the-menu-finds-the-log-row",
      ).toEqual([`log:${server.log}`]);

    if (view.query === "nothing-matches-this" && loaded)
      expect(
        view.options.filter((value) => value.startsWith("log:")),
        "the-menu-finds-no-log-row-for-nothing",
      ).toEqual([]);

    // General's column, the one the page opens on: its standard rows, then its own note, open until pressed shut
    if (
      view.column !== null &&
      (view.url.coordinator === null || view.url.coordinator === "general")
    ) {
      expect(
        view.column.status,
        "the-status-rows-are-the-standard-ones",
      ).toEqual(["Session", "Model", "Running"]);
      expect(
        view.column.running?.includes("Zebra sweep: going"),
        "whats-marked-running-is-in-the-running-row",
      ).toEqual(true);
      expect(view.column.notes, "the-notes-are-the-coordinators-own").toEqual([
        "Zebra deploy",
      ]);
      expect(
        view.column.open,
        "the-notes-start-open-and-stay-as-they-were-left",
      ).toEqual(view.column.wanted);
    }

    if (snap.inputs > 0) return;

    expect(
      snap.heldCount,
      "the-header-counts-the-servers-open-items-and-unread-handovers",
    ).toEqual(server.open + server.handovers);

    if (snap.heldCount !== null)
      expect(
        view.badge,
        "the-jump-buttons-count-is-a-groundwork-badge",
      ).toEqual("gw-button");

    if (loaded && snap.heldCount !== null)
      expect(
        view.decisionsChip,
        "the-menus-decisions-row-shows-the-same-count",
      ).toEqual(snap.heldCount === 0 ? null : String(snap.heldCount));

    // The count is its own press target: it opens Decisions, never the menu
    if (view.counts.needs !== null && snap.heldCount !== null)
      expect(
        view.counts.needs,
        "the-needs-column-counts-the-same-items",
      ).toEqual(snap.heldCount);

    if (view.count !== null) {
      expect(view.count.sheet, "pressing-the-count-opens-decisions").toEqual(
        "decisions",
      );
      expect(
        view.count.menuOpened,
        "pressing-the-count-leaves-the-menu-shut",
      ).toEqual(false);
      expect(
        /^\d+ need you, open Decisions$/.test(view.count.name),
        "the-count-is-named-by-what-it-counts-and-does",
      ).toEqual(true);
    }

    if (view.decisions.split === "all")
      expect(
        view.decisions.count,
        "decisions-shows-what-the-header-counts",
      ).toEqual(snap.heldCount);
  },
});
