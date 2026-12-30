/**
 * Unsent text in a sheet, here a new work item's title: every way of leaving
 * asks first, keeping leaves the text, the sheet and the address as they were,
 * and discarding goes where the person was heading. A coordinator picked in the
 * command menu changes nothing until then. Sent and deleted text ask
 * nothing, and Settings asks its own question.
 *
 * A trip waits on fetches and timers, which Tear only moves on between actions,
 * so one action starts it and others wait for it. A step that never comes ends
 * the trip, so it can't pass by not finishing.
 */
import { expect } from "@anomaly/tear/mbt";
import { Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";

type Kind = "leave" | "wait";

const View = Schema.Struct({
  running: Schema.Boolean,
  seen: Schema.NullOr(Schema.Array(Schema.String)),
});

const expected = [
  // Escape and the close button ask, and keeping has the text back
  "Escape: work asks a",
  "kept: work a",
  "close button: work asks a",
  "kept: work a",
  // A second Back while it asks goes back to editing, with the address as it was
  "Back: work asks a",
  "Back again: work a",
  // Another area asks too, and a step that was kept back doesn't run at a later close
  "another area: work asks a",
  "kept: work a",
  "discarded: none",
  "another area, discarded: activity",
  "Back, nothing typed: work ",
  "Forward: work asks c",
  "kept: work c",
  "Forward, discarded: activity",
  "Back, discarded: none",
  "Forward once: work ",
  "link: work asks e",
  "kept: work e",
  "link, discarded: activity",
  "deleted: none",
  "sent: none",
  "nothing typed, Back: none",
  "Reload: work asks r",
  "kept: work r",
  "discarded: none",
  "Settings, Escape: settings asks times",
  "kept: settings times",
  "Settings, close button: settings asks times",
  "discarded: none",
  // A pick in the command menu asks first, with the chat as it was
  "menu pick: work asks m",
  "chat: general",
  "kept: work m",
  "chat: general",
  "menu pick, discarded: none",
  "chat: upkeep",
  "and Back: none",
  "chat: upkeep",
];

/** Starts the trip in the page: it can use nothing from this file. */
const start = () => {
  const app = document.querySelector("upkeep-app");

  // Tear only fires a timer due within its horizon of 60ms, so a longer wait is a chain of short ones
  const wait = async (ms: number) => {
    for (let waited = 0; waited < ms; waited += 50)
      await new Promise((done) => {
        setTimeout(done, 50);
      });
  };

  const one = (root: ParentNode | null | undefined, selector: string) => {
    const found = root?.querySelector(selector);

    return found instanceof HTMLElement ? found : undefined;
  };

  const until = async (what: string, found: () => boolean) => {
    for (let tries = 0; tries < 50 && !found(); tries += 1) await wait(100);

    if (!found()) throw new Error(`no ${what}`);
  };

  const press = async (what: string, find: () => HTMLElement | undefined) => {
    await until(what, () => find() !== undefined);
    find()?.click();
    await wait(500);
  };

  const sheetElement = () =>
    one(app?.shadowRoot, 'gw-sheet[data-name="sheet"]');

  const part = (name: string) =>
    one(sheetElement()?.shadowRoot, `[part~="${name}"]`);

  const inArea = (area: string, selector: string) =>
    one(one(app?.shadowRoot, area)?.shadowRoot, selector);

  const settings = () => one(app?.shadowRoot, "upkeep-settings");

  const title = () => inArea("upkeep-work", "[data-create] gw-input");

  const sheet = () =>
    new URL(location.href).searchParams.get("sheet") ?? "none";

  const seen: Array<string> = [];

  const note = (what: string) => {
    const asks = part("discard-keep")?.checkVisibility() === true;
    const field = title();

    const text =
      sheet() === "work"
        ? ` ${field !== undefined && "value" in field ? String(field.value) : ""}`
        : "";

    seen.push(`${what}: ${sheet()}${asks ? " asks" : ""}${text}`);
  };

  const noteSettings = (what: string) => {
    const asks = settings()?.dataset["asking"] === "true";
    const unsaved = settings()?.dataset["unsaved"] ?? "";

    seen.push(
      `${what}: ${sheet()}${asks ? " asks" : ""}${unsaved === "" ? "" : ` ${unsaved}`}`,
    );
  };

  const go = async (to: string) => {
    if (app !== null && "go" in app && app.go instanceof Function) app.go(to);

    await wait(600);
  };

  const move = async (by: number) => {
    history.go(by);
    await wait(700);
  };

  /** As a link in a sheet is followed (`followAddress`): the address changes and the page follows it. */
  const follow = async (to: string) => {
    const url = new URL(location.href);

    url.searchParams.set("sheet", to);
    history.pushState(history.state, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await wait(700);
  };

  const type = async (text: string) => {
    if (title() === undefined)
      // The Work sheet draws it in the sheet's own header
      await press("new work button", () =>
        one(app?.shadowRoot, 'gw-sheet[data-name="sheet"] [data-new]'),
      );

    await until("title field", () => title() !== undefined);

    const field = title();

    if (field !== undefined) Object.assign(field, { value: text });

    field?.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    await wait(300);
  };

  const escape = async (from: HTMLElement | undefined) => {
    from?.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        composed: true,
        cancelable: true,
      }),
    );
    await wait(700);
  };

  const close = () => press("close button", () => part("close"));
  const keep = () => press("Keep editing", () => part("discard-keep"));
  const discard = () => press("Discard", () => part("discard-confirm"));

  const trip = async () => {
    await go("work");
    await type("a");

    await escape(title());
    note("Escape");
    await keep();
    note("kept");

    await close();
    note("close button");
    await keep();
    note("kept");

    await move(-1);
    note("Back");
    await move(-1);
    note("Back again");

    await go("log");
    note("another area");
    await keep();
    note("kept");
    await close();
    await discard();
    note("discarded");

    await go("work");
    await type("b");
    await go("log");
    await discard();
    note("another area, discarded");

    await move(-1);
    note("Back, nothing typed");
    await type("c");
    await move(1);
    note("Forward");
    await keep();
    note("kept");
    await move(1);
    await discard();
    note("Forward, discarded");

    await move(-1);
    await type("d");
    await move(-1);
    await discard();
    note("Back, discarded");
    await move(1);
    note("Forward once");

    await type("e");
    await follow("activity");
    note("link");
    await keep();
    note("kept");
    await follow("activity");
    await discard();
    note("link, discarded");
    await close();

    await go("work");
    await type("g");
    await type("");
    await close();
    note("deleted");

    await go("work");
    await type("A sent title");
    await press("create button", () =>
      inArea("upkeep-work", "[data-create-submit]"),
    );
    await until("the form to go", () => title() === undefined);
    await close();
    note("sent");

    await go("work");
    await move(-1);
    note("nothing typed, Back");

    await go("work");
    await type("r");
    window.dispatchEvent(
      new CustomEvent("upkeep-version-changed", { detail: "another-build" }),
    );
    await press("Reload button", () =>
      inArea("upkeep-reload", "[data-reload]"),
    );
    note("Reload");
    await keep();
    note("kept");
    await close();
    await discard();
    note("discarded");

    await go("settings");
    await press("times row", () =>
      inArea("upkeep-settings", '.rows > [data-row="times"]'),
    );
    await press("a day", () =>
      inArea(
        "upkeep-settings",
        '[data-section="times"] [data-field="day-sat"]',
      ),
    );
    await escape(sheetElement()?.querySelector("upkeep-settings") ?? undefined);
    await escape(part("close"));
    noteSettings("Settings, Escape");

    const question = inArea("upkeep-settings", "gw-popover[confirm]");

    if (
      question !== undefined &&
      "close" in question &&
      question.close instanceof Function
    )
      question.close.call(question);

    await wait(500);
    noteSettings("kept");
    await close();
    noteSettings("Settings, close button");
    await press("Settings' Discard", () =>
      inArea("upkeep-settings", "[data-confirm]"),
    );
    note("discarded");

    // A coordinator picked in the command menu asks before the chat changes
    const pick = async () => {
      one(one(app?.shadowRoot, "upkeep-header")?.shadowRoot, "upkeep-search")
        ?.shadowRoot?.querySelector("gw-command-menu")
        ?.dispatchEvent(
          new CustomEvent("pick", { detail: { value: "coordinator:upkeep" } }),
        );
      await wait(700);
    };

    const noteChat = (what: string) => {
      note(what);
      seen.push(
        `chat: ${new URL(location.href).searchParams.get("coordinator") ?? "general"}`,
      );
    };

    await go("work");
    await type("m");
    await pick();
    noteChat("menu pick");
    await keep();
    noteChat("kept");
    await pick();
    await discard();
    noteChat("menu pick, discarded");
    await go("work");
    await move(-1);
    noteChat("and Back");
  };

  const root = document.documentElement;

  root.dataset["tearRunning"] = "1";
  void trip()
    .catch((error: Error) => seen.push(error.message))
    .then(() => {
      root.dataset["tearSeen"] = JSON.stringify(seen);
      delete root.dataset["tearRunning"];
    });
};

/** Whether the trip is still under way, and what it saw. */
const read = () => ({
  running: document.documentElement.dataset["tearRunning"] === "1",
  seen: JSON.parse(document.documentElement.dataset["tearSeen"] ?? "null"),
});

export default sheetTest<Kind, never, typeof View.Type>({
  id: "unsent",
  maxSteps: 320,
  horizonMs: 500,
  view: View,
  settling: (view) => view.running,
  look: (page) => page.evaluate(read),
  drive: async (page, kind) => {
    if (kind === "wait") return;

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(start);
  },
  choices: (_, __, view) => [
    step(
      drive<Kind, never>(view.running || view.seen !== null ? "wait" : "leave"),
    ),
  ],
  check: (_, __, view) => {
    if (!view.running && view.seen !== null)
      expect(view.seen, "unsent-text-isnt-lost-unasked").toEqual(expected);
  },
});
