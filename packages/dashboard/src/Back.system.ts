/**
 * Back and Forward over the sheets where the history isn't what it looks
 * like: Forward onto another sheet with unsaved settings asks and keeps them,
 * with no `window.navigation` to say which way it went; a step back with
 * nowhere to go stops being waited on and runs what was queued; and a row
 * picked on a phone after a jump on a wide screen goes Back to its list.
 *
 * A trip waits on fetches and timers, which Tear only moves on between
 * actions, so one action starts it and others wait for it.
 */
import { expect } from "@anomaly/tear/mbt";
import { Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";
import { initScript } from "./system-harness.ts";

const kinds = ["forward", "nowhere", "jump", "narrowed"] as const;

type Kind = (typeof kinds)[number];

const View = Schema.Struct({
  running: Schema.Boolean,
  trip: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals(kinds),
      seen: Schema.Array(Schema.String),
    }),
  ),
});

const expected: Record<Kind, ReadonlyArray<string>> = {
  // Forward asks and stays, Keep stays, then Forward again and Discard goes on
  // Forward asks and stays, Keep stays, then Forward again and Discard goes on
  forward: ["settings asks times", "settings times", "activity"],
  // The Log is a tab of the Activity sheet
  nowhere: ["activity"],
  jump: ["settings"],
  // The row's page, then Back to the list, still in the sheet
  narrowed: ["settings times", "settings list"],
};

/** Starts a trip in the page: it can use nothing from this file. */
const start = (kind: Kind) => {
  const app = document.querySelector("upkeep-app");

  // Tear only fires a timer due within its horizon of 60ms, so a longer wait is a chain of short ones
  const wait = async (ms: number) => {
    for (let waited = 0; waited < ms; waited += 50)
      await new Promise((done) => {
        setTimeout(done, 50);
      });
  };

  const settings = () => {
    const found = app?.shadowRoot?.querySelector("upkeep-settings");

    return found instanceof HTMLElement ? found : undefined;
  };

  const find = (selector: string) => {
    const found = settings()?.shadowRoot?.querySelector(selector);

    return found instanceof HTMLElement ? found : undefined;
  };

  const press = async (selector: string) => {
    for (let tries = 0; tries < 50 && find(selector) === undefined; tries += 1)
      await wait(100);

    find(selector)?.click();
    await wait(300);
  };

  const go = async (
    to: string | { area: string; params: Record<string, string> },
  ) => {
    if (app !== null && "go" in app && app.go instanceof Function) app.go(to);

    await wait(300);
  };

  const close = async () => {
    if (app !== null && "close" in app && app.close instanceof Function)
      app.close();

    await wait(300);
  };

  const sheet = () =>
    new URL(location.href).searchParams.get("sheet") ?? "none";

  const move = async (by: number) => {
    history.go(by);
    await wait(500);
  };

  const answer = async (discard: boolean) => {
    if (discard) return press("[data-confirm]");

    const popover: unknown = find("gw-popover[confirm]");

    if (
      popover instanceof HTMLElement &&
      "close" in popover &&
      popover.close instanceof Function
    )
      popover.close.call(popover);

    await wait(300);
  };

  const shown = () =>
    `${sheet()} ${settings()?.dataset["page"] === "detail" ? settings()?.dataset["section"] : "list"}`;

  const trips: Record<Kind, () => Promise<Array<string>>> = {
    forward: async () => {
      await go("settings");
      await press('.rows > [data-row="times"]');
      await go("log");
      await move(-1);
      await press('[data-section="times"] [data-field="day-sat"]');
      await move(1);

      const asked = `${sheet()}${settings()?.dataset["asking"] === "true" ? " asks" : ""} ${settings()?.dataset["unsaved"]}`;

      await answer(false);

      const kept = `${sheet()} ${settings()?.dataset["unsaved"]}`;

      await move(1);
      await answer(true);
      await wait(500);

      const went = sheet();

      await close();

      return [asked, kept, went];
    },
    nowhere: async () => {
      await go("settings");
      // As after a session restore: the entry counts more behind it than there is
      history.replaceState(
        { ...history.state, upkeepSheetHeight: history.length },
        "",
      );
      await close();
      await go("log");
      await wait(1_500);

      const went = sheet();

      await close();

      return [went];
    },
    // The sheet opens at something, with nothing pressed in it since
    jump: async () => {
      await go({ area: "settings", params: { section: "times" } });
      await wait(1_000);

      return [sheet()];
    },
    narrowed: async () => {
      await press("[data-back]");
      await press('.rows > [data-row="times"]');

      const row = shown();

      await move(-1);

      const back = shown();

      await close();

      return [row, back];
    },
  };

  const root = document.documentElement;

  delete root.dataset["tearTrip"];
  root.dataset["tearRunning"] = "1";
  void trips[kind]().then((seen) => {
    root.dataset["tearTrip"] = JSON.stringify({ kind, seen });
    delete root.dataset["tearRunning"];
  });
};

/** Whether a trip is still under way, and what the last one saw. */
const read = () => ({
  running: document.documentElement.dataset["tearRunning"] === "1",
  trip: JSON.parse(document.documentElement.dataset["tearTrip"] ?? "null"),
});

export default sheetTest<Kind | "wait", never, typeof View.Type>({
  id: "back",
  maxSteps: 150,
  initScript: `${initScript}
  Reflect.deleteProperty(window, "navigation");
  document.startViewTransition = undefined;\n`,
  view: View,
  settling: (view) => view.running,
  look: (page) => page.evaluate(read),
  drive: async (page, kind) => {
    // A trip waits on fetches and timers, which Tear moves on between actions
    if (kind === "wait") return;

    await page.setViewportSize({
      width: kind === "narrowed" ? 390 : 1280,
      height: 800,
    });
    await page.evaluate(start, kind);
  },
  choices: (_, __, view) => {
    const next: ReadonlyArray<Kind | "wait"> = view.running
      ? ["wait"]
      : // A phone's row comes straight after the wide screen's jump
        view.trip?.kind === "jump"
        ? ["narrowed"]
        : ["forward", "nowhere", "jump"];

    return next.map((kind) => step(drive<Kind | "wait", never>(kind)));
  },
  check: (_, __, view) => {
    if (!view.running && view.trip !== null)
      expect(view.trip.seen, `back-${view.trip.kind}`).toEqual([
        ...expected[view.trip.kind],
      ]);
  },
});
