/**
 * The shared harness of the dashboard's Tear browser suites, one suite per
 * area (`Chat`, `Sessions`, `Now`, `Work`, `Decisions`, `Automations`,
 * `Log`, `GitHub`, `Settings` and `Header`, as `<Area>.system.ts`), so a
 * change runs only its own area's suite with `mise run test:tear:dashboard
 * <Area>`.
 *
 * The page is the built dashboard in headless Chromium under
 * `@anomaly/tear-browser`, talking to the real server, the system harness's
 * `serverHost`, over a store the suite seeds: no fixture API. The page finds
 * the server through `?server=`.
 *
 * `checkEverywhere` holds in every area: no page errors, the page never
 * scrolling or growing past the window (only areas scroll, inside
 * themselves), and the chat never redrawn whole. Add a check there when it
 * must hold everywhere, and to an area's suite otherwise.
 *
 * A suite is `dashboardTest({ id, choices, check })`: its area's actions and
 * invariants, on top of these.
 */
import { pathToFileURL } from "node:url";
import { expect, test, type Choice, type World } from "@anomaly/tear/mbt";
import { browser } from "@anomaly/tear-browser";
import {
  links as systemLinks,
  serverHost,
  services,
  type ServerOptions,
} from "@upkeep/system-test/harness";
import { Schema } from "effect";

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

/** What every suite can do to the page; areas add their own. */
export type PageAction = { kind: "resize"; to: Viewport };

const SnapSchema = Schema.Struct({
  pageErrors: Schema.Array(Schema.String),
  docScrollTop: Schema.Number,
  docScrollHeight: Schema.Number,
  windowHeight: Schema.Number,
  /** The areas drawn, by element name. */
  areas: Schema.Array(Schema.String),
  /** How many chat elements the page has drawn so far: more than one means it was redrawn whole. */
  chatsSeen: Schema.Number,
  sheet: Schema.NullOr(Schema.String),
});

export type Snap = typeof SnapSchema.Type;

export const decodeSnap = Schema.decodeUnknownSync(SnapSchema);

/** Records page errors on the root element, where `observe` reads them back. */
const initScript = `
  const errors = [];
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
    const still = document.createElement("style");
    still.textContent =
      ":root { --gw-motion-normal: 0ms; --gw-motion-fast: 0ms; --gw-motion-slow: 0ms; }";
    document.head.append(still);
  });
`;

export const page = browser<void, PageAction, Snap>({
  dir: distDir,
  url: (ctx) => `/?server=${encodeURIComponent(ctx.urls["server"] ?? "")}`,
  viewport: viewports.wide,
  serviceWorkers: "stub",
  failOnPageError: false,
  initScript,
  act: async (page, action) => {
    switch (action.kind) {
      case "resize":
        await page.setViewportSize(viewports[action.to]);

        return;
    }
  },
  observe: async (page) =>
    decodeSnap(
      await page.evaluate(() => {
        const root = document.documentElement;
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

        const rawErrors: unknown = JSON.parse(
          root.dataset["tearPageErrors"] ?? "[]",
        );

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
          sheet: new URL(location.href).searchParams.get("sheet"),
        };
      }),
    ),
});

const hosts = (options: ServerOptions) => ({
  page,
  server: serverHost(options),
});

export type DashboardWorld = World;

/** The invariants that hold whichever area a suite drives. */
export const checkEverywhere = (snap: Snap) => {
  expect(snap.pageErrors, "no-page-errors").toEqual([]);
  expect(snap.docScrollTop, "page-never-scrolls").toEqual(0);
  expect(snap.docScrollHeight <= snap.windowHeight, "page-fits-window").toEqual(
    true,
  );
  expect(snap.chatsSeen <= 1, "chat-never-redrawn-whole").toEqual(true);
};

export type Action<A = never> = { page: PageAction | A };

/** One area's suite: its actions once the page has settled, and its invariants. */
export interface AreaSuite<A = never> {
  readonly id: string;
  readonly maxSteps: number;
  /** Rows the server's store starts with. */
  readonly seed?: ServerOptions["seed"];
  readonly choices: (w: DashboardWorld, snap: Snap) => Array<Choice<Action<A>>>;
  readonly check: (w: DashboardWorld, snap: Snap) => void;
}

/** Declares an area's suite on the shared page and server, checking `checkEverywhere` first at every step. */
export const dashboardTest = <A = never>(suite: AreaSuite<A>) =>
  test<Action<A>>({
    id: suite.id,
    maxSteps: suite.maxSteps,
    horizonMs: 60,
    hosts: hosts(suite.seed === undefined ? {} : { seed: suite.seed }),
    services,
    links: { server: systemLinks.server, page: ["server"] },
    choices: (w) => suite.choices(w, decodeSnap(w.snapshots["page"])),
    check(w) {
      const snap = decodeSnap(w.snapshots["page"]);

      checkEverywhere(snap);
      suite.check(w, snap);
    },
  });
