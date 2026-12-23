/**
 * The model check end to end over the real services (the in-memory server's
 * Infra, Held and step state) with the sources and the wiki stood in for:
 * what the first run reads and records, that the next days read no ranking
 * again but a week later (or by hand) they do, that a source that can't be
 * read says why and keeps its last figures and is tried again, that the wiki
 * is told only when the numbers change, that a profile's retired or unserved
 * model is held and nothing else is, that an empty model list is a failure
 * that will pass, and that Try it writes nothing.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the definition is spelt as plain JSON and decoded through the real schema by definitionOf */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as Held from "@upkeep/api/held/Service";
import { RepoSlug } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import { Profile } from "@upkeep/api/sessions/Schema";
import { StepCall, type StepContext } from "@upkeep/api/steps";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { OpenCode } from "@upkeep/opencode-client/Client";
import type { ModelEntry } from "@upkeep/opencode-client/Schema";
import {
  definitionOf,
  Fixture,
  layer as runsLayer,
  start,
} from "@upkeep/server/runs/testing";
import {
  DateTime,
  Effect,
  Layer,
  ManagedRuntime,
  Result,
  Schema,
  Struct,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { layer as checkoutsLayer } from "../../checkouts/Checkouts.ts";
import { layerAmbient } from "../../checkouts/GitAuth.ts";
import { removeRoot, tempRoot } from "../../checkouts/testing.ts";
import { layerOf as configLayer } from "../../runtime/Config.ts";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a plain fixture that builds the run a step sees, not a service constructor
import { at, claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import type { Json } from "./rankings.ts";
import { act, check } from "./index.ts";
import {
  arenaAgent,
  arenaPage,
  arenaWebdev,
  frontierCodePage,
  livebenchCategories,
  livebenchCsv,
  served,
} from "./testing.ts";

const input = StepCall.cases["model-check"].make({});
const profile = Schema.decodeUnknownSync(Profile);

const list = (
  first: string,
  ...rest: ReadonlyArray<string>
): readonly [typeof Profile.Type, ...Array<typeof Profile.Type>] => [
  profile(first),
  ...rest.map((each) => profile(each)),
];

interface World {
  requests: Array<string>;
  release: string;
  frontierCode: string;
  webdevStatus: number;
  catalog: ReadonlyArray<ModelEntry>;
  filed: Array<{ readonly path: string; readonly text: string }>;
}

/** What the stood-in network and OpenCode answer, and what they were asked. */
const world: World = {
  requests: [],
  release: "20261210",
  frontierCode: "",
  webdevStatus: 200,
  catalog: [],
  filed: [],
};

const entries = (): ReadonlyArray<ModelEntry> =>
  served.map((each) => {
    const [providerID = "", ...rest] = each.model.split("/");

    return {
      providerID,
      modelID: rest.join("/"),
      ...(each.status !== undefined && { status: each.status }),
      ...(each.context !== undefined && { limit: { context: each.context } }),
    };
  });

const json = (body: Json, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const network = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) => {
    const url = new URL(request.url);

    world.requests.push(
      `${request.method} ${url.host}${url.pathname}${url.search.includes("config=") ? `?${url.searchParams.get("config")}` : ""}`,
    );

    const reply = (response: Response) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, response));

    // The page's data is only in its server components answer
    if (url.host === "cognition.com")
      return reply(
        new Response(
          request.headers["rsc"] === "1" ? world.frontierCode : "<html></html>",
          { status: 200 },
        ),
      );

    if (url.host === "livebench.ai") {
      const [, , date, file] = url.pathname.split("/");

      if (date !== world.release)
        return reply(new Response("", { status: 404 }));

      return file === "table.csv"
        ? reply(new Response(livebenchCsv, { status: 200 }))
        : reply(json(livebenchCategories));
    }

    return url.searchParams.get("config") === "agent"
      ? reply(json(arenaPage("score", arenaAgent)))
      : world.webdevStatus === 200
        ? reply(json(arenaPage("rating", arenaWebdev)))
        : reply(new Response("down", { status: world.webdevStatus }));
  }),
);

const unused = Effect.die("The wiki's only written to here");

const wiki = Wiki.of({
  index: () => unused,
  page: () => unused,
  search: () => unused,
  brief: () => unused,
  propose: (proposal) =>
    Effect.sync(() => {
      world.filed.push({ path: proposal.path, text: proposal.text });

      return {
        id: `proposal-${world.filed.length}`,
        path: proposal.path,
        kind: proposal.kind,
        text: proposal.text,
        why: proposal.why,
        by: proposal.by,
        state: "queued" as const,
        at: DateTime.makeUnsafe(0),
      };
    }),
  saveState: () => unused,
  proposals: () => unused,
  land: () => unused,
  reject: () => unused,
  approve: () => unused,
  rely: () => unused,
  notices: () => unused,
  stamp: () => unused,
  reindex: () => unused,
});

const opencode = Layer.effect(
  OpenCode,
  Effect.map(OpenCode, (none) =>
    OpenCode.of(
      Struct.assign(none, { catalog: () => Effect.sync(() => world.catalog) }),
    ),
  ),
).pipe(Layer.provide(OpenCode.layerNone));

const makeRuntime = (root: string) =>
  ManagedRuntime.make(
    Layer.mergeAll(
      stepStateLayer.pipe(
        Layer.provideMerge(runLogLayer),
        Layer.provideMerge(runsLayer()),
      ),
      checkoutsLayer({
        mirrors: `${root}/mirrors`,
        worktrees: `${root}/worktrees`,
        remote: "http://127.0.0.1:1/{repo}.git",
      }).pipe(Layer.provide(layerAmbient), Layer.provide(BunServices.layer)),
      configLayer({ settings: {} }),
      opencode,
      network,
      Layer.succeed(Wiki, wiki),
      BunServices.layer,
    ),
  );

type Runtime = ReturnType<typeof makeRuntime>;

/** What a step sees of a run fired as a schedule does, or by hand. */
const setup = (
  how: { readonly byHand?: boolean; readonly hold?: boolean } = {},
) => {
  const claimed = Object.assign(
    {},
    claimedRun({
      id: "run_1",
      automation: "model-check",
      steps: [input],
      leaseUntil: start,
      hold: how.hold ?? false,
    }),
    {
      fired:
        how.byHand === true
          ? Fired.cases.ByHand.make({ by: "cli" })
          : Fired.cases.Schedule.make({
              cron: "0 9 * * *",
              due: at(start),
            }),
    },
  );

  const current = makeCurrent(claimed, "model-check");

  const context: StepContext = {
    run: claimed.id,
    automation: claimed.automation,
    coordinator: claimed.coordinator,
    machine: current.machine,
    bindings: {},
    hold: how.hold ?? false,
  };

  return { current, context };
};

/** One run of the step as the executor makes it: check, then act on what it found. */
const run = (
  runtime: Runtime,
  how: { readonly byHand?: boolean; readonly hold?: boolean } = {},
) => {
  const { current, context } = setup(how);

  return runtime.runPromise(
    Effect.gen(function* () {
      const found = yield* check(input, context);
      const outcome = yield* act(found, input, context);

      return { found, outcome };
    }).pipe(Effect.provideService(CurrentRun, current)),
  );
};

const recommendations = (runtime: Runtime) =>
  runtime.runPromise(
    Effect.flatMap(Infra.Service, (infra) => infra.recommendations()),
  );

const later = (runtime: Runtime, time: `${number} ${"day" | "days"}`) =>
  runtime.runPromise(TestClock.adjust(time));

const readsOf = (what: string) =>
  world.requests.filter((request) => request.includes(what)).length;

const withRuntime = async (body: (runtime: Runtime) => Promise<void>) => {
  const root = tempRoot();
  const runtime = makeRuntime(root);

  world.requests = [];
  world.release = "20261210";
  world.frontierCode = frontierCodePage();
  world.webdevStatus = 200;
  world.catalog = entries();
  world.filed = [];

  try {
    await runtime.runPromise(
      Effect.flatMap(Fixture, (fixture) =>
        fixture.put(
          definitionOf({
            id: "model-check",
            coordinator: "general",
            triggers: [{ _tag: "Schedule", cron: "0 9 * * *" }],
            steps: [{ _tag: "model-check" }],
          }),
        ),
      ),
    );

    await body(runtime);
  } finally {
    await runtime.dispose();
    removeRoot(root);
  }
};

test("the first run reads each source, records the figures with their dates, and files them with the wiki", () =>
  withRuntime(async (runtime) => {
    const { outcome } = await run(runtime);

    expect(outcome.outcome).toBe("done");
    expect(outcome.summary).toContain("Updated the recommendations");

    // LiveBench's latest release is found by asking each day back from today
    expect(readsOf("HEAD livebench.ai/data/20261214/")).toBe(1);
    expect(readsOf("HEAD livebench.ai/data/20261210/")).toBe(1);
    expect(readsOf("GET livebench.ai/data/20261210/table.csv")).toBe(1);
    expect(readsOf("GET livebench.ai/data/20261210/categories.json")).toBe(1);
    expect(readsOf("datasets-server.huggingface.co/filter?agent")).toBe(1);
    expect(readsOf("datasets-server.huggingface.co/filter?webdev")).toBe(1);

    const record = await recommendations(runtime);

    expect(record.checkedAt).toBeDefined();

    expect(
      record.sources.map((source) => [source.id, source.date, source.error]),
    ).toEqual([
      ["frontiercode", "2026-12-20", undefined],
      ["livebench", "2026-12-10", undefined],
      ["arena-agent", "2026-12-18", undefined],
      ["arena-webdev", "2026-12-18", undefined],
    ]);

    const builder = record.roles.find((entry) => entry.role === "builder");

    // The seed's Sonnet 5.6 isn't in LiveBench's fixture, so it has no place in the order
    expect(builder?.listed.map((each) => each.name)).toEqual([
      "Claude Opus 5.6",
      "Claude Sonnet 5.6",
    ]);
    expect(builder?.others.map((each) => each.name)).toEqual([
      "Claude Fable 5.2",
      "Gemini 4 Neon",
      "GPT-6.3 Astra",
    ]);

    expect(world.filed).toHaveLength(1);
    expect(world.filed[0]?.path).toBe("sources/model-choices");
    expect(world.filed[0]?.text).toContain("LiveBench 2.0 as of 2026-12-10");
    expect(world.filed[0]?.text).toContain(
      "Claude Sonnet 5.6 (FrontierCode 52.1 at xhigh; not ordered, no LiveBench long agentic score)",
    );
  }));

test(
  "a FrontierCode page that changes shape says so and keeps coding's last figures",
  () =>
    withRuntime(async (runtime) => {
      await run(runtime);

      world.frontierCode = "<html>Something else</html>";
      await later(runtime, "8 days");
      await run(runtime);

      const record = await recommendations(runtime);

      const source = record.sources.find((each) => each.id === "frontiercode");

      expect(source?.date).toBe("2026-12-20");
      expect(source?.error).toContain("FrontierCode");

      expect(
        record.roles
          .find((entry) => entry.role === "quick")
          ?.listed[0]?.scores.some((score) => score.source === "frontiercode"),
      ).toBe(true);
    }),
  30_000,
);

test(
  "the next day reads no ranking, a week on it does, and the wiki hears of numbers only when they change",
  () =>
    withRuntime(async (runtime) => {
      await run(runtime);

      const first = world.requests.length;

      await later(runtime, "1 day");
      await run(runtime);

      expect(world.requests).toHaveLength(first);

      // The daily read of context sizes and retirements still lands
      world.catalog = world.catalog.map((model) =>
        model.modelID === "gemini-4-neon"
          ? Struct.assign(model, { limit: { context: 500_000 } })
          : model,
      );

      await run(runtime);

      const neon = (await recommendations(runtime)).roles
        .find((entry) => entry.role === "researcher")
        ?.listed.find((each) => each.name === "Gemini 4 Neon");

      expect(neon?.context).toBe(500_000);
      expect(world.requests).toHaveLength(first);

      await later(runtime, "7 days");
      await run(runtime);

      expect(world.requests.length).toBeGreaterThan(first);
      expect(world.filed).toHaveLength(1);
    }),
  30_000,
);

test(
  "a new LiveBench release changes what the sources say, and the wiki is told once",
  () =>
    withRuntime(async (runtime) => {
      await run(runtime);

      world.release = "20261221";
      await later(runtime, "8 days");
      await run(runtime);
      await run(runtime);

      expect(
        (await recommendations(runtime)).sources.find(
          (source) => source.id === "livebench",
        )?.date,
      ).toBe("2026-12-21");

      expect(world.filed).toHaveLength(2);
    }),
  30_000,
);

test("by hand the sources are read at once", () =>
  withRuntime(async (runtime) => {
    await run(runtime);

    const first = readsOf("table.csv");

    await run(runtime, { byHand: true });

    expect(readsOf("table.csv")).toBe(first + 1);
  }));

test(
  "a source that can't be read says why, keeps its last figures, and is tried again the next day",
  () =>
    withRuntime(async (runtime) => {
      await run(runtime);

      world.webdevStatus = 500;
      await later(runtime, "8 days");
      await run(runtime);

      const failing = await recommendations(runtime);

      const webdev = failing.sources.find(
        (source) => source.id === "arena-webdev",
      );

      expect(webdev?.date).toBe("2026-12-18");
      expect(webdev?.error).toContain("Arena webdev");

      // The others were read, and the failed source's boards are still scored
      expect(
        failing.sources.find((source) => source.id === "livebench")?.error,
      ).toBeUndefined();

      expect(
        failing.roles
          .find((entry) => entry.role === "reviewer")
          ?.listed[0]?.scores.some((score) => score.source === "arena-webdev"),
      ).toBe(true);

      const before = readsOf("filter?webdev");

      await later(runtime, "1 day");
      world.webdevStatus = 200;
      await run(runtime);

      expect(readsOf("filter?webdev")).toBe(before + 1);

      expect(
        (await recommendations(runtime)).sources.find(
          (source) => source.id === "arena-webdev",
        )?.error,
      ).toBeUndefined();
    }),
  30_000,
);

test("a model in a list that is retired or unserved is held wherever it sits, and a served one isn't", () =>
  withRuntime(async (runtime) => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const infra = yield* Infra.Service;
        const seed = yield* infra.profiles();

        yield* infra.setProfiles(
          Struct.assign(seed, {
            roles: Struct.assign(seed.roles, {
              researcher: list(
                "github-copilot/gemini-4-neon#high",
                "acme/missing#high",
              ),
              builder: list(
                "claude-agent/fable#high",
                "github-copilot/claude-sonnet-5.6#high",
              ),
            }),
            repos: {
              [RepoSlug.make("acme/site")]: {
                reviewer: list("acme/other#low"),
              },
            },
          }),
        );
      }),
    );

    const { outcome } = await run(runtime);

    expect(outcome.outcome).toBe("held");

    const open = await runtime.runPromise(
      Effect.flatMap(Held.Service, (held) =>
        held.list({ states: ["open"], area: "all" }),
      ),
    );

    expect(open.map((item) => item.title).toSorted()).toEqual([
      "profile:builder is on claude-agent/fable, which is retired",
      "profile:repos.acme/site.reviewer is on acme/other, which isn't served",
      "profile:researcher:2 is on acme/missing, which isn't served",
    ]);

    // They still show in the record, marked, with the models that are no longer served
    const record = await recommendations(runtime);

    expect(
      record.roles
        .find((entry) => entry.role === "builder")
        ?.listed.map((each) => [each.name, each.problem]),
    ).toEqual([
      ["Claude Sonnet 5.6", undefined],
      ["claude-agent/fable", "retired"],
    ]);

    expect(
      record.roles
        .find((entry) => entry.role === "researcher")
        ?.listed.map((each) => [each.name, each.problem]),
    ).toEqual([
      ["Gemini 4 Neon", undefined],
      ["acme/missing", "not-served"],
    ]);

    // A repository's own list is a list of that role too
    expect(
      record.roles
        .find((entry) => entry.role === "reviewer")
        ?.listed.map((each) => [each.name, each.problem]),
    ).toContainEqual(["acme/other", "not-served"]);
  }));

test("an empty model list fails the step as one that will pass, rather than flagging every model gone", () =>
  withRuntime(async (runtime) => {
    world.catalog = [];

    const { current, context } = setup();

    const failure = await runtime.runPromise(
      Effect.result(check(input, context)).pipe(
        Effect.provideService(CurrentRun, current),
      ),
    );

    expect(Result.isFailure(failure) && failure.failure.transient).toBe(true);
    expect(Result.isFailure(failure) && failure.failure.message).toBe(
      "OpenCode isn't serving any models yet",
    );
    expect(world.requests).toEqual([]);
  }));

test("Try it records nothing and files nothing, and hands back what it would say", () =>
  withRuntime(async (runtime) => {
    const { outcome } = await run(runtime, { hold: true });

    expect(outcome.outputs.map((output) => output._tag)).toEqual(["Report"]);
    expect(world.filed).toEqual([]);
    expect((await recommendations(runtime)).roles).toEqual([]);

    // And what it read wasn't kept, so the next real run reads again
    const trial = readsOf("table.csv");

    await run(runtime);

    expect(readsOf("table.csv")).toBe(trial + 1);
  }));
