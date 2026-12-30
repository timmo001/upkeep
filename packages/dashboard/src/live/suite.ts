/**
 * The Activity sheet's browser suites share this: the harness's page and
 * server, with a page that also reads each area's rows. The shared harness's
 * snapshot says only which areas are drawn and how the page is doing, so a
 * check on what an area shows (a row's why, a switch's state, a raw log's
 * words) has nothing to read; this page reports every `data-row` element in
 * the Activity sheet's tabs and the Automations sheet, with its `data-*`
 * attributes and text, and can press, fill and check things in them. Presses
 * are untrusted clicks made from the page itself, so they never count as the
 * real key and pointer presses after which the harness says tear-browser
 * 0.4.0 stops a stream reaching the page: a suite can press things and still
 * have the server change something mid-trial.
 *
 * Everything else is the harness's own, copied rather than shared because the
 * harness doesn't export its page script or viewports: the token the page is
 * paired with, the RPC counts, page errors, motion off, and the sheets and
 * resizing every suite can do. `checkEverywhere` runs first at every step.
 */
import {
  choice,
  expect,
  test,
  type Choice,
  type World,
} from "@anomaly/tear/mbt";
import { browser } from "@anomaly/tear-browser";
import {
  dashboardSecret,
  links as systemLinks,
  serverHost,
  services,
  type ServerOptions,
} from "@upkeep/system-test/harness";
import { Schema } from "effect";
import { tabKey } from "../activity/key.ts";
import { areas } from "../shell/registry.ts";
import { tokenKey } from "../shell/token.ts";
import {
  checkEverywhere,
  decodeSnap,
  distDir,
  chooseInRowMenu,
  openRowMenu,
  type PageAction,
  pageUrl,
  pickInMenu,
  type Viewport,
} from "../system-harness.ts";

export { choice, expect };

const viewports: Record<Viewport, { width: number; height: number }> = {
  wide: { width: 1280, height: 800 },
  narrow: { width: 800, height: 800 },
  phone: { width: 390, height: 800 },
};

/** What an area drew: one `data-row` element, its attributes and its words. */
const Row = Schema.Struct({
  /** The element it was drawn by, such as `upkeep-live`. */
  area: Schema.String,
  row: Schema.String,
  text: Schema.String,
  /** Whether the element sits inside the area's scrolling list rather than below it. */
  scrolled: Schema.Boolean,
  data: Schema.Record(Schema.String, Schema.String),
});

export type Row = typeof Row.Type;

const Extra = Schema.Struct({
  width: Schema.Number,
  /** The coordinator the page is open at, from `?coordinator=`; General without one. */
  coordinator: Schema.String,
  /** The repository the address filters the open sheet to, from `?repo=`; empty without one. */
  repo: Schema.String,
  rows: Schema.Array(Row),
  /** Each area's own `data-*` attributes: `load`, `epoch` and what it filters by. */
  hosts: Schema.Record(
    Schema.String,
    Schema.Record(Schema.String, Schema.String),
  ),
  /** How many times a row that stayed in an area's list was drawn by another element: 0 while changes land in place. */
  replaced: Schema.Record(Schema.String, Schema.Number),
  /** The Pull requests sheet's HTTP calls the page made, by `METHOD /path`. */
  httpCalls: Schema.Record(Schema.String, Schema.Number),
  /** The detail reads among them, by the item's URL. */
  detailReads: Schema.Record(Schema.String, Schema.Number),
  /** How many times the Pull requests sheet turned to each URL since the page loaded. */
  pullOpens: Schema.Record(Schema.String, Schema.Number),
});

export type Snap = ReturnType<typeof decodeSnap> & typeof Extra.Type;

const decodeExtra = Schema.decodeUnknownSync(Extra);

export type SuiteAction =
  | PageAction
  | { kind: "press"; selector: string }
  /** Like `press`, but nothing happens when nothing matches: a control that is there only in some states. */
  | { kind: "tap"; selector: string }
  | { kind: "fill"; selector: string; value: string }
  | { kind: "coordinator"; coordinator: string }
  /** The page opens again at the address with `?repo=` set to this repository, or taken out: a link to a sheet on one repository. */
  | { kind: "repo"; repo: string | null }
  /** A Groundwork select is set to a value, as choosing it does. */
  | { kind: "choose"; selector: string; value: string }
  /** The browser's Forward: a no-op with no entry after this one, a popstate in the page with one. */
  | { kind: "forward" }
  | { kind: "key"; key: string }
  | { kind: "scroll"; selector: string; to: "top" | "end" }
  /** A row's menu, opened by right-click, the menu key or a touch hold, then closed, or one of its entries pressed: `enable` must change the row's `data-enabled`, `chat` must open the session's chat, and the page is loaded again. */
  | {
      kind: "menu";
      selector: string;
      via: "right" | "key" | "hold";
      pick?: "enable" | "chat";
    };

const tags = [
  "upkeep-needs",
  "upkeep-live",
  "upkeep-pull-requests",
  "upkeep-log",
  "upkeep-automations",
];

const initScriptFor = (tab: string | undefined) => `
  localStorage.setItem(${JSON.stringify(tokenKey)}, ${JSON.stringify(dashboardSecret)});
  ${tab === undefined ? "" : `localStorage.setItem(${JSON.stringify(tabKey)}, ${JSON.stringify(JSON.stringify(tab))});`}
  const calls = {};
  const http = {};
  const details = {};
  const sent = window.fetch;
  const decoder = new TextDecoder();
  window.fetch = function (input, init) {
    try {
      // The plain HTTP routes (the Pull requests sheet's), counted by method and path
      const address = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
      if (address.pathname.startsWith("/api/pull-requests")) {
        const method = ((init && init.method) || (typeof input === "object" && input.method) || "GET").toUpperCase();
        const key = method + " " + address.pathname;
        http[key] = (http[key] || 0) + 1;
        document.documentElement.dataset.tearHttpCalls = JSON.stringify(http);
      }
      if (address.pathname === "/api/pull-requests/detail") {
        const url = address.searchParams.get("url");
        details[url] = (details[url] || 0) + 1;
        document.documentElement.dataset.tearDetailReads = JSON.stringify(details);
      }
    } catch {}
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
    const still = document.createElement("style");
    still.textContent =
      ":root { --gw-motion-normal: 0ms; --gw-motion-fast: 0ms; --gw-motion-slow: 0ms; }";
    document.head.append(still);
  });
`;

const pageFor = (sheet: string | undefined, tab: string | undefined) =>
  browser<void, SuiteAction, Snap>({
    dir: distDir,
    url: (ctx) => pageUrl(ctx.urls["server"], sheet),
    viewport: viewports.wide,
    serviceWorkers: "stub",
    failOnPageError: false,
    initScript: initScriptFor(tab),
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
        case "coordinator": {
          // The page opens at the coordinator: a fresh page, its streams and counts from nothing
          const url = new URL(page.url());

          url.searchParams.set("coordinator", action.coordinator);
          await page.goto(url.href);

          return;
        }

        case "repo": {
          const url = new URL(page.url());

          if (action.repo === null) url.searchParams.delete("repo");
          else url.searchParams.set("repo", action.repo);

          await page.goto(url.href);

          return;
        }

        case "choose":
          await page
            .locator(action.selector)
            .first()
            .evaluate(
              (element, value) => {
                if ("value" in element) {
                  element.value = value;
                  element.dispatchEvent(
                    new Event("change", { bubbles: true, composed: true }),
                  );
                }
              },
              action.value,
              { timeout: 3000 },
            );

          return;

        case "forward":
          await page.evaluate(() => {
            history.forward();
          });

          return;

        case "key":
          await page.keyboard.press(action.key);

          return;
        case "scroll":
          await page
            .locator(action.selector)
            .first()
            .evaluate(
              (element, to) => {
                element.scrollTop = to === "top" ? 0 : element.scrollHeight;
              },
              action.to,
              { timeout: 3000 },
            );

          return;
        case "tap": {
          const found = page.locator(action.selector);

          if ((await found.count()) === 0) return;

          await found.first().evaluate(
            (element) => {
              if (element instanceof HTMLElement) element.click();
            },
            undefined,
            { timeout: 3000 },
          );

          return;
        }

        case "menu": {
          const found = page.locator(action.selector).first();

          if ((await found.count()) === 0) return;

          await openRowMenu(found, action.via);

          if (action.pick === "chat") {
            const before = page.url();

            const session = (await found.getAttribute("data-row"))?.replace(
              "session:",
              "",
            );

            if (!(await chooseInRowMenu(found, action.pick)))
              throw new Error("a-sessions-menu-has-open-chat");

            await page.waitForURL(
              (url) => url.searchParams.get("session") === session,
              { timeout: 3000 },
            );
            await page.goto(before);

            return;
          }

          if (action.pick !== undefined) {
            // What the entry asks of the server, checked on the next look once its answer has landed
            await found.evaluate((row) => {
              let root = row.getRootNode();

              // A table's row is one shadow root further in than its area
              if (
                root instanceof ShadowRoot &&
                root.host.localName === "gw-table"
              )
                root = root.host.getRootNode();

              if (
                root instanceof ShadowRoot &&
                root.host instanceof HTMLElement
              )
                root.host.dataset["fromMenu"] =
                  `${row.getAttribute("data-row")}:${row.getAttribute("data-enabled") !== "true"}`;
            });

            if (!(await chooseInRowMenu(found, action.pick)))
              throw new Error("a-rows-menu-has-its-switch");

            return;
          }

          await found.evaluate((row) => {
            const menu = row.closest("gw-context-menu");

            if (menu !== null && "close" in menu) menu.close();
          });

          return;
        }

        case "press":
          await page
            .locator(action.selector)
            .first()
            .evaluate(
              (element) => {
                // An expansion's summary lives in its own shadow root: press that
                const target =
                  element.localName === "gw-expansion"
                    ? (element.shadowRoot?.querySelector("summary") ?? element)
                    : element;

                if (target instanceof HTMLElement) target.click();
              },
              undefined,
              { timeout: 3000 },
            );

          return;
        case "fill":
          await page
            .locator(action.selector)
            .first()
            .evaluate(
              (element, value) => {
                if (
                  element instanceof HTMLInputElement ||
                  element instanceof HTMLTextAreaElement
                ) {
                  element.value = value;
                  element.dispatchEvent(
                    new Event("input", { bubbles: true, composed: true }),
                  );
                }
              },
              action.value,
              { timeout: 3000 },
            );

          return;
      }
    },
    observe: async (page) => {
      const seen = await page.evaluate(
        ({ names, tokenKeyInPage }) => {
          const root = document.documentElement;
          const app = document.querySelector("upkeep-app")?.shadowRoot;
          const chat = app?.querySelector("upkeep-chat");

          // Runs and checks and the Log are drawn inside the Activity sheet's tabs
          const find = (tag: string) =>
            app?.querySelector(tag) ??
            app
              ?.querySelector("upkeep-activity")
              ?.shadowRoot?.querySelector(tag);

          if (chat != null && chat.getAttribute("data-tear-seen") === null) {
            chat.setAttribute("data-tear-seen", "");
            root.dataset["tearChatsSeen"] = String(
              Number(root.dataset["tearChatsSeen"] ?? "0") + 1,
            );
          }

          // Each column that moved between its dock and its sheet since the
          // last look is counted once
          const drawers = (app?.host.getAttribute("data-drawers") ?? "")
            .split(" ")
            .filter((side) => side !== "");

          const before = root.dataset["tearDrawers"];

          if (before !== undefined && before !== drawers.join(" ")) {
            const was = before.split(" ");

            for (const side of ["left", "right"]) {
              if (was.includes(side) === drawers.includes(side)) continue;

              const key = side === "left" ? "tearLeftMoves" : "tearRightMoves";

              root.dataset[key] = String(Number(root.dataset[key] ?? "0") + 1);
            }
          }

          root.dataset["tearDrawers"] = drawers.join(" ");

          const rawErrors: unknown = JSON.parse(
            root.dataset["tearPageErrors"] ?? "[]",
          );

          const rawCalls: unknown = JSON.parse(
            root.dataset["tearRpcCalls"] ?? "{}",
          );

          const rawHttp: unknown = JSON.parse(
            root.dataset["tearHttpCalls"] ?? "{}",
          );

          const header = app?.querySelector("upkeep-header");
          const count = header?.shadowRoot?.querySelector("[data-held-count]");

          // Which element draws each row, to tell a row changed in place from a
          // row drawn again: an area's rows are followed from one of its stream
          // openings (`data-epoch`) to the next, and a key that stayed in the list
          // but is drawn by another element is counted in `replaced`
          const held = Object.getOwnPropertyDescriptor(
            window,
            "__tearRows",
          )?.value;

          const store: Map<
            string,
            { epoch: string; rows: Map<string, Element> }
          > = held instanceof Map ? held : new Map();

          const counts = Object.getOwnPropertyDescriptor(
            window,
            "__tearReplaced",
          )?.value;

          const replaced: Map<string, number> =
            counts instanceof Map ? counts : new Map();

          Object.defineProperty(window, "__tearRows", {
            value: store,
            configurable: true,
          });
          Object.defineProperty(window, "__tearReplaced", {
            value: replaced,
            configurable: true,
          });

          const rows = names.flatMap((tag) => {
            const area = find(tag);
            const shadow = area?.shadowRoot;

            // A table draws its cells in its own shadow root
            const elements = [
              ...(shadow?.querySelectorAll("[data-row]") ?? []),
              ...[...(shadow?.querySelectorAll("gw-table") ?? [])].flatMap(
                (table) => [
                  ...(table.shadowRoot?.querySelectorAll("[data-row]") ?? []),
                ],
              ),
            ];

            // The right column moving to or from its sheet starts its areas again, so their rows are followed afresh
            const epoch =
              (area instanceof HTMLElement
                ? (area.dataset["epoch"] ?? "")
                : "") + `:${root.dataset["tearRightMoves"] ?? "0"}`;

            const before = store.get(tag);

            const current = new Map(
              elements.map((element) => [
                element.getAttribute("data-row") ?? "",
                element,
              ]),
            );

            if (before?.epoch === epoch)
              for (const [key, element] of current) {
                const old = before.rows.get(key);

                if (old !== undefined && old !== element)
                  replaced.set(tag, (replaced.get(tag) ?? 0) + 1);
              }

            store.set(tag, { epoch, rows: current });

            return elements.map((element) => ({
              area: tag,
              row: element.getAttribute("data-row") ?? "",
              text: (element.textContent ?? "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 400),
              scrolled: element.closest(".scroll") !== null,
              data: Object.fromEntries(
                element instanceof HTMLElement
                  ? Object.entries(element.dataset)
                  : [],
              ),
            }));
          });

          const hosts = Object.fromEntries(
            names.flatMap((tag) => {
              const area = find(tag);

              if (!(area instanceof HTMLElement)) return [];

              const words = Object.fromEntries(Object.entries(area.dataset));

              // What a row's menu asked is checked once, on the look after it
              delete area.dataset["fromMenu"];

              return [[tag, words]];
            }),
          );

          // The page is looked at after every step, so each turn to another
          // pull request or issue is counted once
          const picked = hosts["upkeep-pull-requests"]?.["selected"] ?? "";

          const pullOpens: Record<string, number> = JSON.parse(
            root.dataset["tearPullOpens"] ?? "{}",
          );

          if (picked !== (root.dataset["tearPulled"] ?? "")) {
            pullOpens[picked] = (pullOpens[picked] ?? 0) + 1;
            root.dataset["tearPullOpens"] = JSON.stringify(pullOpens);
            root.dataset["tearPulled"] = picked;
          }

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
            remote: header?.getAttribute("data-remote") ?? null,
            heldCount:
              count?.textContent == null ? null : Number(count.textContent),
            rpcCalls: rawCalls,
            inputs: Number(root.dataset["tearInputs"] ?? "0"),
            bridgeCalls: JSON.parse(
              sessionStorage.getItem("tear.bridge") ?? '{"calls":[]}',
            ).calls,
            tokenStored: localStorage.getItem(tokenKeyInPage) !== null,
            headerClipped: [
              ...(header?.shadowRoot?.querySelectorAll("button") ?? []),
            ].flatMap((button) => {
              const box = button.getBoundingClientRect();

              return box.width > 0 &&
                (box.left < 0 || box.right > window.innerWidth)
                ? [button.textContent.trim()]
                : [];
            }),
            width: window.innerWidth,
            coordinator:
              new URL(location.href).searchParams.get("coordinator") ??
              "general",
            repo: new URL(location.href).searchParams.get("repo") ?? "",
            rows,
            hosts,
            replaced: Object.fromEntries(replaced),
            httpCalls: rawHttp,
            detailReads: JSON.parse(root.dataset["tearDetailReads"] ?? "{}"),
            pullOpens,
          };
        },
        { names: tags, tokenKeyInPage: tokenKey },
      );

      return { ...decodeSnap(seen), ...decodeExtra(seen) };
    },
  });

export type Action<A = never, S = never> =
  { page: SuiteAction | A } | { server: S };

export interface Suite<A = never, S = never> {
  readonly id: string;
  /** A sheet the page opens at, from `?sheet=`. */
  readonly sheet?: string;
  /** The Activity tab the page starts on, kept on the device as he leaves it. */
  readonly tab?: string;
  readonly maxSteps: number;
  readonly seed?: ServerOptions<S>["seed"];
  readonly act?: ServerOptions<S>["act"];
  readonly observe?: ServerOptions<S>["observe"];
  readonly choices: (w: World, snap: Snap) => Array<Choice<Action<A, S>>>;
  readonly check: (w: World, snap: Snap) => void;
}

const decodeNow = (w: World): Snap => {
  const value = w.snapshots["page"];

  return { ...decodeSnap(value), ...decodeExtra(value) };
};

/** An area's suite on this page and the shared server, `checkEverywhere` first at every step. */
export const rightTest = <A = never, S = never>(suite: Suite<A, S>) =>
  test<Action<A, S>>({
    id: suite.id,
    maxSteps: suite.maxSteps,
    horizonMs: 60,
    hosts: {
      page: pageFor(suite.sheet, suite.tab),
      server: serverHost<S>({
        ...(suite.seed !== undefined && { seed: suite.seed }),
        ...(suite.act !== undefined && { act: suite.act }),
        ...(suite.observe !== undefined && { observe: suite.observe }),
      }),
    },
    services,
    links: { server: systemLinks.server, page: ["server"] },
    choices: (w) => suite.choices(w, decodeNow(w)),
    check(w) {
      const snap = decodeNow(w);

      checkEverywhere(snap);
      suite.check(w, snap);
    },
  });

/** The sheets the header launches, for suites that open them. */
export const launchers = areas.flatMap((area) =>
  area.launcher ? [area.id] : [],
);

/** The rows an area drew, by element name. */
export const rowsOf = (snap: Snap, area: string) =>
  snap.rows.filter((row) => row.area === area);
