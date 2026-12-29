/**
 * The `daily-summary` step over a scripted GitHub: a push that only brought
 * its base in says just that, and a summary the Inbox didn't take is covered
 * again.
 */
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { InboxMessageId, InboxThreadId, RunId } from "@upkeep/api/ids";
import { InboxUnreachable, type Send } from "@upkeep/api/inbox/Schema";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { isBound, StepCall, type StepInput } from "@upkeep/api/steps";
import { Push } from "@upkeep/api/summary/Schema";
import { Service as Summary } from "@upkeep/api/summary/Service";
import { expect, test } from "bun:test";
import { DateTime, Effect, Layer, Predicate, Schema } from "effect";
import * as Trailer from "../../checkouts/trailer.ts";
import { execute, notFound, scripted } from "../releases/scripted.ts";
import { context } from "../releases/testing.ts";
import { act, check } from "./index.ts";

const input = (): StepInput<"daily-summary"> => {
  const call = StepCall.cases["daily-summary"].make({});

  if (!isBound(call) || !Predicate.isTagged(call, "daily-summary"))
    throw new Error("The summary step's input didn't bind");

  return call;
};

const sha = (digit: string) => digit.repeat(40);

const push = (digit: string, automation: string, over = {}) =>
  Schema.decodeUnknownSync(Push)({
    repo: "acme/widgets",
    branch: `branch-${digit}`,
    commit: sha(digit),
    run: `run_${digit}`,
    automation,
    whose: "automatic",
    at: "2026-12-30T01:00:00Z",
    ...over,
  });

const commit = (
  digit: string,
  message: string,
  parents: ReadonlyArray<string>,
  added: string,
) => ({
  sha: sha(digit),
  commit: { message },
  parents: parents.map((parent) => ({ sha: sha(parent) })),
  files: [
    {
      filename: "src/a.ts",
      additions: 1,
      deletions: 0,
      patch: `@@ -0,0 +1 @@\n+${added}`,
    },
  ],
});

const commits = [
  commit(
    "1",
    `Merge remote-tracking branch 'origin/main' into HEAD\n\n${Trailer.line("run_1")}`,
    ["a", "b"],
    "merged in",
  ),
  commit("2", "Someone's own work, rebased", ["a"], "rebased over"),
  commit("3", `Fix the build\n\n${Trailer.line("run_3")}`, ["a"], "the fix"),
  commit("4", `Tidy\n\n${Trailer.line("run_4")}`, ["3"], "right on top"),
  commit("5", `Tidy\n\n${Trailer.line("run_5")}`, ["2"], "further on"),
  commit("a", "Someone's own work", [], "theirs"),
];

const answer = ({ path }: { readonly path: string }) => {
  const [, digit, pulls] = /\/commits\/(\w)\w{39}(\/pulls)?$/.exec(path) ?? [];

  if (pulls !== undefined)
    return {
      body: [
        {
          number: Number(digit) + 4,
          base: { ref: "main", repo: { full_name: "acme/widgets" } },
        },
      ],
    };

  const found = commits.find((each) => each.sha === sha(digit ?? ""));

  return found === undefined ? notFound : { body: found };
};

const github = () => scripted(answer);

const until = DateTime.makeUnsafe("2026-12-30T07:00:00Z");

/** The step's own services: the pushes the server would list, and an Inbox that takes a send or doesn't. */
const services = (pushes: ReadonlyArray<Push>) => {
  const sends: Array<Send> = [];
  const asked: Array<string> = [];
  const inbox = { down: false, restarts: false };
  const server = { until, pushes: [...pushes] };

  const layer = Layer.mergeAll(
    Layer.mock(Summary)({
      since: ({ since }) =>
        Effect.sync(() => {
          asked.push(DateTime.formatIso(since));

          return {
            until: server.until,
            day: DateTime.formatIsoDate(server.until),
            publicUrl: "",
            pushes: server.pushes.filter(
              (each) =>
                DateTime.toEpochMillis(each.at) > DateTime.toEpochMillis(since),
            ),
          };
        }),
    }),
    Layer.mock(Inbox)({
      send: (send) =>
        inbox.down
          ? Effect.fail(new InboxUnreachable({ message: "Down" }))
          : Effect.suspend(() => {
              sends.push(send);

              // The worker stops after the Inbox took it
              if (inbox.restarts) return Effect.die("restart");

              return Effect.succeed({
                thread: InboxThreadId.make("t_1"),
                message: InboxMessageId.make("m_1"),
              });
            }),
    }),
    Layer.mock(GitHubRecords)({}),
  );

  return { layer, sends, asked, inbox, server };
};

test("merging or rebasing onto the base is never a fix: it says what was brought up to date, with no counts and no code", async () => {
  const { layer, sends } = services([
    push("1", "shepherd-sweep"),
    push("2", "shepherd-sweep", { whose: "rewrite", updated: true }),
    push("3", "ci"),
  ]);

  await execute(
    github().fake,
    "daily-summary",
    Effect.gen(function* () {
      const found = yield* check(input(), context(false));

      yield* act(found, input(), context(false));
    }).pipe(Effect.provide(layer)),
  );

  const [sent] = sends;
  const body = sent?.body ?? "";
  const page = sent?.page?.markdown ?? "";

  expect(body).toStartWith("1 small fix and 2 routine updates landed");
  expect(body).toContain("- Fix the build (1 file, +1 −0)");
  expect(body).toContain("<summary>Other upkeep: 1 repository</summary>");

  for (const number of [5, 6])
    expect(body).toContain(
      `Brought acme/widgets#${number} up to date with main (`,
    );

  expect(page).toContain("+the fix");

  for (const theirs of ["Merge remote", "merged in", "rebased over"])
    expect(`${body}${page}`).not.toContain(theirs);
});

test("pushes that say the same share a range only when each sits on the one before", async () => {
  const bodyOf = async (...digits: ReadonlyArray<string>) => {
    const { layer, sends } = services(
      digits.map((digit) =>
        push(digit, "ci", {
          branch: "main",
          line: "Tidy",
          at: `2026-12-30T0${digit}:00:00Z`,
        }),
      ),
    );

    await execute(
      github().fake,
      "daily-summary",
      Effect.gen(function* () {
        const found = yield* check(input(), context(false));

        yield* act(found, input(), context(false));
      }).pipe(Effect.provide(layer)),
    );

    return sends[0]?.body ?? "";
  };

  expect(await bodyOf("3", "4")).toContain("compare/aaaaaaa...4444444)");

  const apart = await bodyOf("3", "5");

  expect(apart).toContain(`commit/${sha("3")})`);
  expect(apart).toContain(`commit/${sha("5")})`);
  expect(apart).not.toContain("compare/");
});

test("a push in a repository the App may not read has only a link", async () => {
  const { layer, sends } = services([
    push("3", "ci"),
    push("4", "ci"),
    push("5", "ci", { repo: "acme/locked" }),
  ]);

  await execute(
    scripted((asked) =>
      asked.path.includes("acme/locked")
        ? { status: 403, body: { message: "Resource not accessible" } }
        : answer(asked),
    ).fake,
    "daily-summary",
    Effect.gen(function* () {
      const found = yield* check(input(), context(false));

      yield* act(found, input(), context(false));
    }).pipe(Effect.provide(layer)),
  );

  const body = sends[0]?.body ?? "";

  expect(body).toContain("- Fix the build (1 file");
  expect(body).toContain("- Tidy (1 file");
  expect(body).toContain(`- Commit 5555555 · [5555555]`);
  expect(body).toContain("1 push couldn't be read from GitHub");
});

test("a summary the Inbox doesn't take is tried again, and only a sent one moves on", async () => {
  const { layer, asked, inbox, sends } = services([push("3", "ci")]);
  const later = { ...context(false), run: RunId.make("run_later") };

  const failure = await execute(
    github().fake,
    "daily-summary",
    Effect.gen(function* () {
      const found = yield* check(input(), context(false));

      inbox.down = true;

      const failed = yield* Effect.flip(act(found, input(), context(false)));

      yield* check(input(), later);

      inbox.down = false;

      yield* act(found, input(), context(false));
      yield* check(input(), { ...later, run: RunId.make("run_next") });

      return failed;
    }).pipe(Effect.provide(layer)),
  );

  expect(failure.transient).toBeTrue();
  expect(sends).toHaveLength(1);
  expect(asked[1]).toBe(asked[0]);
  expect(asked[2]).toBe(DateTime.formatIso(until));
});

test("a run tried again after its send sends the same summary, and the next has what came in between", async () => {
  const { layer, sends, inbox, server } = services([
    push("3", "ci", { at: DateTime.formatIso(until) }),
  ]);

  const next = { ...context(false), run: RunId.make("run_next") };

  const run = (current: ReturnType<typeof context>) =>
    Effect.gen(function* () {
      const found = yield* check(input(), current);

      yield* act(found, input(), current);
    });

  await execute(
    github().fake,
    "daily-summary",
    Effect.gen(function* () {
      inbox.restarts = true;
      yield* Effect.exit(run(context(false)));
      inbox.restarts = false;

      server.pushes.push(
        push("4", "ci", { line: "Tidy", at: "2026-12-30T07:00:00.001Z" }),
      );
      server.until = DateTime.makeUnsafe("2026-12-31T07:00:00Z");

      yield* run(context(false));
      yield* run(next);
    }).pipe(Effect.provide(layer)),
  );

  const [first, again, after] = sends;

  expect(sends).toHaveLength(3);
  expect(again).toEqual(first);
  expect(after?.body).toContain("- Tidy (");
  expect(after?.body).not.toContain("Fix the build");
});
