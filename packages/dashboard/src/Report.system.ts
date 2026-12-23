/**
 * The Reports sheet's browser suite, over 25 reports the Log keeps. The page
 * opens at the link a run's Log entry carries, so the sheet is
 * `?sheet=report&id=<the report's id>`: the list of reports beside the report
 * (on a narrow screen one or the other), which it draws as the page
 * `@upkeep/report-page` makes, in a frame that can run the page's script but
 * not touch the dashboard. From there the model presses the header's Back to
 * the list, Load more, a row, the browser's Back and the links in the report's
 * frame, in any order, and posts to the sheet what it mustn't heed.
 *
 * Invariants: the address names the sheet, and names the report only while
 * one is open; a report link opens that report, a link to another of the
 * dashboard's addresses takes the page there without taking up a server it
 * names, a link elsewhere (pressed plainly, with a modifier or with the middle
 * button) opens in a tab of its own and leaves the report open, a right press
 * and a modified one on a dashboard link are left to the frame, and a message
 * that isn't the frame's own, or names no web address, does nothing; an open
 * report's frame is titled with it and carries its Markdown; on a narrow
 * screen its page offers Back to the list; the list counts every report and
 * shows 20 at a time, never more than it has asked for, with Load more exactly
 * while some are unshown; its times are local,
 * not the stored UTC form; no raw `<button>` sits in the sheet; the browser's
 * Back returns from a report opened from the list to that list, and the
 * control does too.
 */
import { CoordinatorId, RunId } from "@upkeep/api/ids";
import { reportLink } from "@upkeep/api/log/report";
import * as Log from "@upkeep/api/log/Service";
import { Output } from "@upkeep/api/steps";
import { expect } from "@anomaly/tear/mbt";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step, type SheetSuite } from "./search/suite.ts";

const total = 25;
const shownAtOnce = 20;
const body = "The body of the report.";

const ids = Array.from(
  { length: total },
  (_, index) => `landing:${String(index + 1).padStart(2, "0")}`,
);

const linked = ids[3] ?? "landing:04";

/** A server a report's link names, which the page must not take up. */
const elsewhere = "https://elsewhere.invalid";

const commitAddress = "https://github.com/timmo001/upkeep/commit/abc1234";

const seed = Effect.gen(function* () {
  const log = yield* Log.Service;

  for (const [index, id] of ids.entries())
    yield* log.append({
      kind: "run",
      text: `Landing ${id} done`,
      notable: true,
      level: "info",
      coordinator: CoordinatorId.make("general"),
      run: RunId.make(`run_${id}`),
      data: {
        outputs: [
          Output.cases.Report.make({
            id,
            title: `Report ${id}`,
            markdown: `# Report ${id}\n\n${body}\n\n[Previous](${reportLink("", ids.at(index - 1) ?? id)})\n\n[Waiting on you](/?sheet=decisions&server=${encodeURIComponent(elsewhere)})\n\n[Elsewhere](https://github.com/timmo001/upkeep)\n\n[Commit](${commitAddress})\n`,
          }),
        ],
      },
    });
}).pipe(Effect.orDie);

const ViewSchema = Schema.Struct({
  mode: Schema.Literals(["list", "report", "none"]),
  rows: Schema.Array(Schema.Struct({ id: Schema.String, time: Schema.String })),
  count: Schema.NullOr(Schema.String),
  more: Schema.Boolean,
  back: Schema.Boolean,
  rawButtons: Schema.Number,
  /** The frame's title, and whether its page carries the report's body. */
  title: Schema.NullOr(Schema.String),
  drawn: Schema.Boolean,
  sandbox: Schema.NullOr(Schema.String),
  /** The open report's id as the frame names it. */
  shownId: Schema.NullOr(Schema.String),
  sheet: Schema.NullOr(Schema.String),
  id: Schema.NullOr(Schema.String),
  /** Whether the current history entry is one the list pushed on opening a report. */
  pushed: Schema.Boolean,
  /** What fills the sheet: both side by side, the list, or the report. */
  page: Schema.NullOr(Schema.String),
  /** The row the list marks as the one picked. */
  picked: Schema.NullOr(Schema.String),
  /** What the last link pressed in the frame should have led to. */
  followed: Schema.NullOr(Schema.String),
  /** The tabs the page has opened since the last press, and those it should have. */
  opened: Schema.String,
  outside: Schema.String,
  /** The server the address names. */
  server: Schema.NullOr(Schema.String),
});

type Action =
  | { readonly kind: "look" }
  | { readonly kind: "back" }
  | { readonly kind: "more" }
  | { readonly kind: "open"; readonly which: "first" | "last" }
  | { readonly kind: "browser-back" }
  | {
      readonly kind: "follow";
      readonly link: (typeof follows)[number];
    };

const follows = [
  "report",
  "dashboard",
  "elsewhere",
  "elsewhere-modified",
  "elsewhere-middle",
  "commit",
  "commit-modified",
  "kept",
  "forged",
] as const;

const github = "https://github.com/timmo001/upkeep";
const githubLink = `a[href="${github}"]`;
const commitLink = `a[href="${commitAddress}"]`;

/** Presses a link in the report's frame, or posts what only that frame may, and notes where the page should be after. */
const follow = async (
  page: Parameters<SheetSuite<Action, never, unknown>["look"]>[0],
  link: (typeof follows)[number],
) => {
  const note = (followed: string) =>
    page.evaluate((to) => {
      document.documentElement.dataset["reportFollowed"] = to;
    }, followed);

  const element = await page.$('iframe[src^="blob:"]');
  const frame = await element?.contentFrame();

  // `look` gives the frame its page; one not drawn yet is pressed by a later step, as waiting here would wait on what Tear holds
  if (
    !element ||
    !frame ||
    !(await element.evaluate(
      (each) =>
        each.getAttribute("data-tear-page") === each.getAttribute("src"),
    )) ||
    frame.url() !== "about:srcdoc" ||
    !(await frame.evaluate(() => document.readyState === "complete"))
  )
    return;

  const open = await page.evaluate(
    () => new URL(location.href).searchParams.get("id") ?? "",
  );

  // Tabs are recorded rather than opened
  await page.evaluate(() => {
    const { dataset } = document.documentElement;

    delete dataset["reportOpened"];
    delete dataset["reportOutside"];
    window.open = (url, target, features) => {
      dataset["reportOpened"] =
        `${dataset["reportOpened"] ?? ""}${String(url)} ${target} ${features};`;

      return null;
    };
  });

  /** Presses a link of the frame's and says whether its script took the press; stopped after, so nothing is followed. */
  const press = (
    selector: string,
    type: "click" | "auxclick",
    init: { readonly button?: number; readonly ctrlKey?: boolean },
  ) =>
    frame.evaluate(
      (given) => {
        let taken: boolean | undefined;

        window.addEventListener(
          given.type,
          (event) => {
            taken = event.defaultPrevented;
            event.preventDefault();
          },
          { once: true },
        );
        document.querySelector(given.selector)?.dispatchEvent(
          new MouseEvent(given.type, {
            bubbles: true,
            cancelable: true,
            ...given.init,
          }),
        );

        return taken;
      },
      { selector, type, init },
    );

  const opensOutside = async (
    type: "click" | "auxclick",
    init: { readonly button?: number; readonly ctrlKey?: boolean },
    address = github,
  ) => {
    await note(open);
    await page.evaluate((to) => {
      document.documentElement.dataset["reportOutside"] =
        `${to} _blank noopener,noreferrer;`;
    }, address);
    await press(`a[href="${address}"]`, type, init);
  };

  switch (link) {
    case "report":
      await note(
        await frame.evaluate(() => {
          const found = document.querySelector(
            '.upkeep-report a[href^="/?sheet=report"]',
          );

          if (found instanceof HTMLElement) found.click();

          return (
            new URLSearchParams(found?.getAttribute("href")?.slice(1)).get(
              "id",
            ) ?? "no-link"
          );
        }),
      );

      return;
    case "dashboard":
      await note("decisions");
      await frame.evaluate(() => {
        const found = document.querySelector('a[href^="/?sheet=decisions"]');

        if (found instanceof HTMLElement) found.click();
      });
      await page.waitForURL(
        (url) => url.searchParams.get("sheet") === "decisions",
      );

      return;
    case "elsewhere":
      return opensOutside("click", {});
    case "elsewhere-modified":
      return opensOutside("click", { ctrlKey: true });
    case "elsewhere-middle":
      return opensOutside("auxclick", { button: 1 });
    case "commit":
      await note("commits");
      await press(commitLink, "click", {});
      await page.waitForURL(
        (url) => url.searchParams.get("sheet") === "commits",
      );

      return;
    case "commit-modified":
      return opensOutside("click", { ctrlKey: true }, commitAddress);
    case "kept": {
      // A right press is the menu's, and a modified one on a dashboard link stays the frame's
      const right = await press(githubLink, "auxclick", { button: 2 });

      const modified = await press(
        '.upkeep-report a[href^="/?sheet=report"]',
        "click",
        { ctrlKey: true },
      );

      await note(
        right === false && modified === false ? open : "taken-from-the-frame",
      );

      return;
    }

    case "forged": {
      // Each would open another report, or a tab, if the sheet heeded it
      const other = reportLink("", open === ids[6] ? linked : (ids[6] ?? ""));

      const key = await frame.evaluate(
        () => /key: "([^"]+)"/.exec(document.documentElement.innerHTML)?.[1],
      );

      await note(key === undefined ? "no-key" : open);
      await page.evaluate(
        (messages) => {
          for (const message of messages) window.postMessage(message, "*");
        },
        [
          { upkeepReportLink: other, key, plain: true },
          { upkeepReportLink: github, key, plain: true },
        ],
      );
      await frame.evaluate(
        (messages) => {
          for (const message of messages) parent.postMessage(message, "*");
        },
        [
          { upkeepReportLink: other, key: "elsewhere", plain: true },
          { upkeepReportLink: github, key: "elsewhere", plain: true },
          { upkeepReportLink: "javascript:void 0", key, plain: true },
          { upkeepReportLink: "data:text/html,elsewhere", key, plain: true },
        ],
      );
    }
  }
};

export default sheetTest<Action, never, typeof ViewSchema.Type>({
  id: "report",
  maxSteps: 6,
  // What the report's link says after `/?sheet=`
  sheet: reportLink("", linked).replace("/?sheet=", ""),
  seed,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(async (needle) => {
      const host = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-report");

      const root = host?.shadowRoot;

      const frame = root?.querySelector("iframe");
      const url = new URL(location.href);

      const source =
        frame?.src.startsWith("blob:") === true
          ? await (await fetch(frame.src)).text()
          : "";

      // Tear fakes `blob:` addresses, which no frame can load, so the frame is given the same page as `srcdoc` for the next step to press in. Only the links and the sheet's own script: Tear can't settle the page's other scripts
      if (frame && source !== "" && frame.dataset["tearPage"] !== frame.src) {
        const links = new DOMParser().parseFromString(source, "text/html");

        for (const extra of links.querySelectorAll("script, style, link"))
          if (!extra.textContent?.includes("upkeepReportLink")) extra.remove();

        frame.dataset["tearPage"] = frame.src;
        frame.srcdoc = links.documentElement.outerHTML;
      }

      const rows = Array.from(
        root?.querySelectorAll("[data-report-row]") ?? [],
      );

      return {
        mode: frame != null ? "report" : rows.length > 0 ? "list" : "none",
        rows: rows.map((row) => ({
          id: row.getAttribute("data-report-row") ?? "",
          time: row.querySelector(".muted")?.textContent?.trim() ?? "",
        })),
        count: root?.querySelector("[data-count]")?.textContent?.trim() ?? null,
        more: root?.querySelector('[data-action="more"]') != null,
        back: root?.querySelector('[data-action="back"]') != null,
        rawButtons: root?.querySelectorAll("button").length ?? 0,
        title: frame?.getAttribute("title") ?? null,
        drawn: source.includes(needle),
        sandbox: frame?.getAttribute("sandbox") ?? null,
        shownId: frame?.getAttribute("data-report") ?? null,
        sheet: url.searchParams.get("sheet"),
        id: url.searchParams.get("id"),
        pushed: Object.hasOwn(Object(history.state), "upkeepReportFromList"),
        page:
          host instanceof HTMLElement ? (host.dataset["page"] ?? null) : null,
        picked:
          root
            ?.querySelector("[data-report-row][aria-current=true]")
            ?.getAttribute("data-report-row") ?? null,
        followed: document.documentElement.dataset["reportFollowed"] ?? null,
        opened: document.documentElement.dataset["reportOpened"] ?? "",
        outside: document.documentElement.dataset["reportOutside"] ?? "",
        server: url.searchParams.get("server"),
      };
    }, body),
  drive: async (page, action) => {
    if (action.kind === "follow") return follow(page, action.link);

    // Starts the press and returns: the answer arrives for `look` to read
    await page.evaluate((what) => {
      if (what.kind !== "look") {
        delete document.documentElement.dataset["reportFollowed"];
        delete document.documentElement.dataset["reportOpened"];
        delete document.documentElement.dataset["reportOutside"];
      }

      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-report")?.shadowRoot;

      const press = (selector: string) => {
        const button = root?.querySelector(selector);

        if (button instanceof HTMLElement) button.click();
      };

      switch (what.kind) {
        case "look":
          return;

        case "back":
          press('[data-action="back"]');

          return;

        case "browser-back":
          history.back();

          return;

        case "more":
          press('[data-action="more"]');

          return;

        case "open": {
          const all = Array.from(
            root?.querySelectorAll("[data-report-row]") ?? [],
          );

          const row = what.which === "first" ? all[0] : all.at(-1);

          if (row instanceof HTMLElement) row.click();
        }
      }
    }, action);
  },
  choices: (_w, _snap, view) => [
    step(drive<Action, never>({ kind: "look" })),
    ...(view.mode === "report"
      ? follows.map((link) =>
          step(drive<Action, never>({ kind: "follow", link })),
        )
      : []),
    ...(view.page === "detail"
      ? [step(drive<Action, never>({ kind: "back" }))]
      : []),
    ...(view.pushed
      ? [step(drive<Action, never>({ kind: "browser-back" }))]
      : []),
    ...(view.more && view.page !== "detail"
      ? [step(drive<Action, never>({ kind: "more" }))]
      : []),
    ...(view.rows.length > 0 && view.page !== "detail"
      ? [
          step(drive<Action, never>({ kind: "open", which: "first" })),
          step(drive<Action, never>({ kind: "open", which: "last" })),
        ]
      : []),
  ],
  check: (_w, snap, view) => {
    expect(view.rawButtons, "the-sheet-has-no-raw-button").toEqual(0);
    expect(
      view.server === elsewhere,
      "a-report's-link-cannot-name-the-server",
    ).toEqual(false);
    expect(view.opened, "a-link-elsewhere-opens-in-a-tab-of-its-own").toEqual(
      view.outside,
    );

    // A link to another of the dashboard's addresses has taken the page there
    if (view.followed === "decisions" || view.followed === "commits") {
      expect(view.sheet, "a-link-the-app-has-a-page-for-goes-there").toEqual(
        view.followed,
      );

      return;
    }

    expect(view.sheet, "the-address-names-the-report-sheet").toEqual("report");

    // A report link opens that report; a link elsewhere, a press the frame keeps and a forged message leave the open one
    if (view.followed !== null)
      expect(view.id, "a-link-leaves-its-report-open").toEqual(view.followed);

    if (view.mode === "report") {
      expect(view.id, "the-address-names-the-open-report").toEqual(
        view.shownId,
      );

      expect(view.title, "the-frame-is-titled-with-the-report").toEqual(
        `Report ${view.shownId}`,
      );

      expect(view.drawn, "the-frame-carries-the-report's-markdown").toEqual(
        true,
      );

      expect(
        view.sandbox,
        "the-frame-runs-the-page-but-cannot-touch-the-dashboard",
      ).toEqual("allow-scripts");

      // On a narrow screen the report is a page of its own with a way back; beside the list there is nothing to go back to
      expect(
        view.back,
        "a-report-page-offers-back-to-the-list-and-none-beside-it",
      ).toEqual(view.page === "detail");

      expect(
        (snap.rpcCalls["log.report"] ?? 0) >= 1,
        "an-open-report-was-read",
      ).toEqual(true);
    }

    if (view.page === "split" && view.id !== null && view.rows.length > 0)
      expect(
        view.picked === null || view.picked === view.id,
        "the-list-marks-the-open-report",
      ).toEqual(true);

    if (view.rows.length > 0) {
      const asked = snap.rpcCalls["log.reports"] ?? 0;

      if (view.page === "list")
        expect(view.id, "the-list-has-no-report-in-the-address").toEqual(null);

      expect(view.count, "the-list-counts-every-report").toEqual(
        `${total} reports`,
      );

      expect(
        view.rows.length >= shownAtOnce,
        "the-list-is-the-first-20-at-least",
      ).toEqual(true);

      expect(
        view.rows.length <= Math.min(total, shownAtOnce * asked),
        "the-list-never-shows-more-than-it-asked-for",
      ).toEqual(true);

      expect(
        view.more,
        "load-more-shows-exactly-while-some-are-unshown",
      ).toEqual(view.rows.length < total);

      expect(
        new Set(view.rows.map((row) => row.id)).size,
        "no-report-is-listed-twice",
      ).toEqual(view.rows.length);

      for (const row of view.rows) {
        expect(row.time !== "", "a-row-has-a-time").toEqual(true);

        expect(
          /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(row.time),
          "times-are-local-not-the-stored-utc-form",
        ).toEqual(false);
      }
    }
  },
});
