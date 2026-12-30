/**
 * A comment GitHub didn't take, on the Issues and PRs sheet: closing the sheet
 * asks, keeping has the words back in the popover, and discarding closes. The
 * server has no GitHub token, so every comment fails.
 *
 * A trip waits on fetches and timers, which Tear only moves on between actions,
 * so one action starts it and others wait for it. A step that never comes ends
 * the trip, so it can't pass by not finishing.
 */
import { expect } from "@anomaly/tear/mbt";
import { RepoSlug } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import { PullRequestFound } from "@upkeep/api/pull-requests";
import { DateTime, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { drive, sheetTest, step } from "./search/suite.ts";

type Kind = "fail" | "wait";

const View = Schema.Struct({
  running: Schema.Boolean,
  seen: Schema.NullOr(Schema.Array(Schema.String)),
});

const url = "https://github.com/acme/thing/pull/1";

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const infra = yield* Infra.Service;
  const now = (yield* DateTime.now).epochMilliseconds;

  // Without this the scope follows the hour, and may leave the item out
  yield* infra.setSettings(
    Object.assign({}, yield* infra.settings(), { quietFollowsWorkTime: false }),
  );

  const data = Schema.encodeSync(PullRequestFound)({
    url,
    kind: "pull",
    repo: RepoSlug.make("acme/thing"),
    number: 1,
    title: "Fix the thing",
    author: "sam",
    yours: false,
    work: true,
    crossover: false,
    priority: null,
    github: null,
    youActedLast: false,
    involved: true,
    activityAt: now,
    updatedAt: now,
    signals: [{ kind: "review-requested", detail: null }],
    labels: [],
    notification: null,
    fingerprint: "seed-1",
  });

  yield* sql`INSERT INTO pull_request_items (url, data, first_seen, changed_at)
    VALUES (${url}, ${JSON.stringify(data)}, ${now}, ${now})`;
  yield* sql`INSERT OR REPLACE INTO pull_request_meta (key, value)
    VALUES ('refreshed', ${String(now)})`;
}).pipe(Effect.orDie);

/** Starts the trip in the page: it can use nothing from this file. */
const start = () => {
  // Tear only fires a timer due within its horizon of 60ms, so a longer wait is a chain of short ones
  const wait = async (ms: number) => {
    for (let waited = 0; waited < ms; waited += 50)
      await new Promise((done) => {
        setTimeout(done, 50);
      });
  };

  const roots = () => {
    const found: Array<Document | ShadowRoot> = [document];

    for (const root of found)
      for (const element of root.querySelectorAll("*"))
        if (element.shadowRoot !== null) found.push(element.shadowRoot);

    return found;
  };

  const all = (selector: string) =>
    roots()
      .flatMap((root) => [...root.querySelectorAll(selector)])
      .filter((each) => each instanceof HTMLElement);

  const one = (root: ParentNode | null | undefined, selector: string) => {
    const found = root?.querySelector(selector);

    return found instanceof HTMLElement ? found : undefined;
  };

  const shown = (label: string) =>
    all("button, gw-button").find(
      (each) => each.textContent?.trim() === label && each.checkVisibility(),
    );

  const until = async (what: string, found: () => boolean) => {
    for (let tries = 0; tries < 30 && !found(); tries += 1) await wait(100);

    if (!found()) throw new Error(`no ${what}`);
  };

  const press = async (what: string, find: () => HTMLElement | undefined) => {
    await until(what, () => find() !== undefined);
    find()?.click();
    await wait(300);
  };

  const sheet = () =>
    new URL(location.href).searchParams.get("sheet") ?? "none";

  const popover = () =>
    all("gw-popover").find(
      (each) => each.querySelector('gw-button[value="save"]') !== null,
    );

  const input = () => {
    const found = popover()?.querySelector("gw-input");

    return found !== null && found !== undefined && "value" in found
      ? found
      : undefined;
  };

  const comment = () =>
    press("Comment button", () => all('[data-action="comment"]')[0]);

  const inPopover = (value: string) =>
    press(`popover's ${value}`, () =>
      one(popover(), `gw-button[value="${value}"]`),
    );

  const close = async () => {
    await press("close button", () =>
      one(
        all("upkeep-pull-requests")[0]?.closest("gw-sheet")?.shadowRoot,
        '[part~="close"]',
      ),
    );

    return `${shown("Keep editing") === undefined ? "" : "asks "}${sheet()}`;
  };

  const trip = async () => {
    await press("row", () => all("li.item [data-open]")[0]);
    await comment();

    const field = input();

    if (field !== undefined) field.value = "Words to keep";

    await inPopover("save");
    await until("failure", () =>
      roots().some((root) => root.textContent?.includes("Couldn't:")),
    );

    const asked = await close();

    await press("Keep editing", () => shown("Keep editing"));
    await comment();

    const kept = `${sheet()} ${String(input()?.value)}`;

    await inPopover("cancel");

    const again = await close();

    await press("Discard", () => shown("Discard"));

    return [asked, kept, again, sheet()];
  };

  const root = document.documentElement;

  root.dataset["tearRunning"] = "1";
  void trip()
    .catch((error: Error) => [error.message])
    .then((seen) => {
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
  id: "github-unsent",
  sheet: "pull-requests",
  maxSteps: 60,
  horizonMs: 500,
  seed,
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
      drive<Kind, never>(view.running || view.seen !== null ? "wait" : "fail"),
    ),
  ],
  check: (_, __, view) => {
    if (!view.running && view.seen !== null)
      expect(view.seen, "a-comment-that-failed-isnt-lost-unasked").toEqual([
        "asks pull-requests",
        "pull-requests Words to keep",
        "asks pull-requests",
        "none",
      ]);
  },
});
