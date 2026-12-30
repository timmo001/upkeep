/**
 * A comment GitHub didn't take, or a message a coordinator didn't get, on the
 * Issues and PRs sheet: closing the sheet asks, keeping has the words back in
 * the popover, and discarding closes. The same holds on Back for words still
 * being typed in the popover. The server has no GitHub token and no OpenCode,
 * so every send fails.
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

    const discarded = sheet();

    // A message to a coordinator that didn't get there is asked about too: there's no OpenCode to take it
    await wait(600);

    const app = document.querySelector("upkeep-app");

    if (app !== null && "go" in app && app.go instanceof Function)
      app.go("pull-requests");

    const ask = () =>
      press(
        "Ask coordinator button",
        () => all('[data-action="coordinator"]')[0],
      );

    const prompt = () =>
      all("gw-popover").find(
        (each) => each.querySelector('gw-button[value="send"]') !== null,
      );

    const words = () => {
      const found = prompt()?.querySelector("gw-input");

      return found !== null && found !== undefined && "value" in found
        ? found
        : undefined;
    };

    await press("row", () => all("li.item [data-open]")[0]);
    await ask();
    await until(
      "coordinator",
      () =>
        prompt()?.querySelector('gw-button[value="send"][disabled]') === null,
    );

    const message = words();

    if (message !== undefined) message.value = "Words to send";

    await press("Send", () => one(prompt(), 'gw-button[value="send"]'));
    await until("failed send", () =>
      roots().some((root) => root.textContent?.includes("Couldn't send it to")),
    );

    const unsent = await close();

    await press("Keep editing", () => shown("Keep editing"));
    await ask();

    const held = `${sheet()} ${String(words()?.value)}`;

    await press("popover's cancel", () =>
      one(prompt(), 'gw-button[value="cancel"]'),
    );
    await close();
    await press("Discard", () => shown("Discard"));

    const dropped = sheet();

    // Words still being typed are asked about on Back, which passes the popover by
    const reopen = async () => {
      await wait(600);

      if (app !== null && "go" in app && app.go instanceof Function)
        app.go("pull-requests");

      await press("row", () => all("li.item [data-open]")[0]);
    };

    const back = async () => {
      history.back();
      await wait(600);

      return `${shown("Keep editing") === undefined ? "" : "asks "}${sheet()}`;
    };

    const typing = async (
      open: () => Promise<void>,
      field: () => ReturnType<typeof input>,
      text: string,
    ) => {
      await reopen();
      await open();
      await until("field", () => field() !== undefined);

      const found = field();

      if (found !== undefined) found.value = text;

      const asks = await back();

      await press("Keep editing", () => shown("Keep editing"));

      const stays = `${String(field()?.checkVisibility())} ${String(field()?.value)}`;

      await back();
      await press("Discard", () => shown("Discard"));

      return [asks, stays, sheet()];
    };

    return [
      asked,
      kept,
      again,
      discarded,
      unsent,
      held,
      dropped,
      ...(await typing(comment, input, "Still typing")),
      ...(await typing(ask, words, "Still asking")),
    ];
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
  maxSteps: 240,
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
        "asks pull-requests",
        "pull-requests Words to send",
        "none",
        "asks pull-requests",
        "true Still typing",
        "none",
        "asks pull-requests",
        "true Still asking",
        "none",
      ]);
  },
});
