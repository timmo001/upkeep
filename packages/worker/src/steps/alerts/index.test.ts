/**
 * The `alerts` step over a stand-in GitHub, on the real Runs, Held, Log and
 * step state over `:memory:`: which repositories the sweep sends on, what
 * leaves one out on a later run, and that Try it sends and keeps nothing.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the definition is spelt as plain JSON and decoded through the real schema by definitionOf */
import { BunServices } from "@effect/platform-bun";
import { GitHub, layerHttpClient } from "@timmo001/effect-gh";
import { Service as Held } from "@upkeep/api/held/Service";
import { RepoSlug } from "@upkeep/api/ids";
import { Fired, type Run } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { StepCall, type StepContext, type StepInput } from "@upkeep/api/steps";
import {
  definitionOf,
  Fixture,
  layer as runsLayer,
} from "@upkeep/server/runs/testing";
import { expect, setDefaultTimeout, test } from "bun:test";
import { Effect, Layer, Order, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import {
  automationId,
  claimedRun,
  coordinatorId,
  machineId,
  makeCurrent,
} from "../../runtime/fixtures.ts";
import { githubFailure } from "../../runtime/GitHub.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { Host } from "../deps/Host.ts";
import { step } from "./index.ts";

// Winding the clock on by days runs every timer the real Runs keeps
setDefaultTimeout(30_000);

const repoOf = Schema.decodeUnknownSync(RepoSlug);

const fixed = repoOf("acme/fixed");
const stuck = repoOf("acme/stuck");
const swapped = repoOf("acme/swapped");
const off = repoOf("acme/off");

const alert = (
  number: number,
  name: string,
  version: string | null,
  ecosystem = "npm",
) => ({
  number,
  html_url: `https://github.com/acme/alerts/${number}`,
  dependency: { manifest_path: "lock", relationship: "transitive" },
  security_vulnerability: {
    package: { ecosystem, name },
    severity: "high",
    vulnerable_version_range: "< 9",
    first_patched_version: version === null ? null : { identifier: version },
  },
});

const open = new Map<string, Array<ReturnType<typeof alert>>>();
const lines: Array<string> = [];

const reply = (status: number, body: Schema.Json) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const http = HttpClient.make((request, url) => {
  const [, , owner, name, ...rest] = url.pathname.split("/");
  const repo = `${owner}/${name}`;

  return Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      rest.length === 0
        ? reply(200, {
            archived: false,
            fork: false,
            default_branch: "main",
          })
        : repo === off
          ? reply(403, { message: "Dependabot alerts are disabled" })
          : reply(200, open.get(repo) ?? []),
    ),
  );
});

const line = (text: string) => Effect.sync(() => void lines.push(text));

const host = Layer.effect(
  Host,
  Effect.gen(function* () {
    const client = yield* Effect.gen(function* () {
      return yield* GitHub;
    }).pipe(
      Effect.provide(
        layerHttpClient({ token: Redacted.make("token") }).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
        ),
      ),
    );

    return Host.of({
      log: { info: line, warn: line, error: line },
      github: () => Effect.succeed(client),
      user: Effect.succeed(client),
      appInstalled: () => Effect.succeed(false),
      failure: githubFailure,
      section: (_key, schema) =>
        Schema.decodeUnknownEffect(schema)({
          checks: { [fixed]: ["just check"], [swapped]: ["just check"] },
        }).pipe(Effect.orDie),
      tracked: Effect.succeed([fixed, stuck, swapped, off]),
      parks: Effect.succeed([]),
    });
  }),
);

const layer = Layer.mergeAll(
  stepStateLayer,
  host,
  Layer.mock(Checkouts, { authorEnv: {} }),
).pipe(
  Layer.provideMerge(runLogLayer),
  Layer.provideMerge(runsLayer()),
  Layer.provideMerge(BunServices.layer),
);

const input: StepInput<"alerts"> = StepCall.cases.alerts.make({});
const automation = automationId("alerts");
const machine = machineId("worker-a");

/** A check, then an act on what it found, as the executor does. */
const stepRun = (run: Run, hold = false) =>
  Effect.gen(function* () {
    const context: StepContext = {
      run: run.id,
      automation,
      coordinator: coordinatorId("general"),
      machine,
      bindings: run.bindings,
      hold,
    };

    const found = yield* step.check(input, context);
    const outcome = yield* step.act(found, input, context);

    return { found, outcome };
  }).pipe(Effect.provideService(CurrentRun, makeCurrent(run, "alerts")));

const sweep = (hold = false) =>
  stepRun(
    claimedRun({ id: "run_sweep", automation: "alerts", leaseUntil: 0 }),
    hold,
  );

/** The queued repository run, claimed, stepped and finished as `result`. */
const attempt = (result: "done" | "held" | "failed" = "done", hold = false) =>
  Effect.gen(function* () {
    const runs = yield* Runs;
    const [run] = yield* runs.claim({ machine, lanes: 1 });

    if (run === undefined) return yield* Effect.die("No run was queued");

    const { found } = yield* stepRun(run, hold);

    yield* runs.finish({
      key: run.id,
      run: run.id,
      machine,
      result,
      summary: "",
      steps: [],
      outputs: [],
      agent: false,
    });

    return { run, found };
  });

const byHand = (repo: RepoSlug) =>
  Effect.gen(function* () {
    const runs = yield* Runs;

    yield* runs.queue({
      automation,
      fired: Fired.cases.ByHand.make({ by: "cli", repo }),
    });
  });

/** Another event for one repository, once a failed run no longer holds it back, and its run. */
const sent = (repo: RepoSlug) =>
  Effect.gen(function* () {
    const runs = yield* Runs;

    yield* TestClock.adjust("10 minutes");
    yield* runs.emit({ event: "alerts.found", repo, payload: {} });

    return yield* attempt();
  });

const hold = (kind: "review" | "decision", subject: string, run?: Run["id"]) =>
  Effect.gen(function* () {
    const held = yield* Held;

    return yield* held.hold({
      kind,
      coordinator: coordinatorId("general"),
      title: "The change",
      summary: "",
      choices: [{ id: "drop", label: "Drop" }],
      about: {
        repo: fixed,
        subject,
        ...(run !== undefined && { run }),
      },
    });
  });

const session = <A, E>(
  body: Effect.Effect<A, E, Layer.Success<typeof layer>>,
) => {
  lines.splice(0);
  open.clear();
  open.set(fixed, [
    alert(1, "domutils", "3.2.2"),
    alert(2, "Domutils", "2.8.0"),
    alert(3, "pillow", null, "pip"),
  ]);
  open.set(stuck, [alert(1, "pillow", null, "pip")]);
  open.set(swapped, [alert(1, "orjson", null, "pip")]);

  return Effect.runPromise(
    Effect.gen(function* () {
      const fixture = yield* Fixture;

      yield* fixture.put(
        definitionOf({
          id: "alerts",
          coordinator: "by-repo",
          triggers: [{ _tag: "Upkeep", event: "alerts.found" }],
          steps: [{ _tag: "alerts" }],
        }),
      );
      yield* fixture.connect(machine);

      return yield* body;
    }).pipe(Effect.provide(layer), Effect.orDie),
  );
};

test("the sweep sends on each repository with a fix or a replacement, past one whose alerts it can't read, and starts no agent itself", async () => {
  const result = await session(
    Effect.gen(function* () {
      const swept = yield* sweep();
      const runs = yield* Runs;
      const queued = yield* runs.list({ automation });
      const first = yield* attempt();
      const second = yield* attempt();

      return { swept, queued, runs: [first, second] };
    }),
  );

  expect(result.swept.outcome.findings).toEqual([]);
  expect(
    result.queued.flatMap((run) => run.bindings.repo ?? []).sort(Order.String),
  ).toEqual([fixed, swapped]);
  expect(lines.join("\n")).toContain(`${stuck}: left out, no fix yet`);
  expect(
    result.runs
      .flatMap((each) => each.found)
      .find((each) => each.repo === fixed)?.data,
  ).toMatchObject({
    packages: [{ name: "domutils", fixedVersion: "3.2.2" }],
    unfixable: 1,
    thread: `${fixed}: security alerts`,
    checks: ["just check"],
  });
});

test("the same alerts aren't tried again for 7 days, unless there's a new one or the run failed", async () => {
  const found = await session(
    Effect.gen(function* () {
      const failed = yield* Effect.gen(function* () {
        const runs = yield* Runs;

        yield* runs.emit({ event: "alerts.found", repo: fixed, payload: {} });

        return yield* attempt("failed");
      });

      const afterFailed = yield* sent(fixed);
      const again = yield* sent(fixed);

      open.get(fixed)?.push(alert(4, "css-what", "6.1.0"));

      const newAlert = yield* sent(fixed);

      yield* TestClock.adjust("8 days");

      const later = yield* sent(fixed);

      return [failed, afterFailed, again, newAlert, later].map(
        (each) => each.found.length,
      );
    }),
  );

  expect(found).toEqual([1, 1, 0, 1, 1]);
});

test("a change that waits leaves the repository out, and one turned down stays out until asked for by hand", async () => {
  const found = await session(
    Effect.gen(function* () {
      const held = yield* Held;
      const runs = yield* Runs;

      yield* runs.emit({ event: "alerts.found", repo: fixed, payload: {} });

      const first = yield* attempt("held");

      const review = yield* hold(
        "review",
        `agent:alerts:1:${fixed}@:`,
        first.run.id,
      );

      yield* byHand(fixed);

      const waiting = yield* attempt();

      yield* held.answer({
        held: review.id,
        choice: "drop",
        from: "dashboard",
      });
      yield* TestClock.adjust("8 days");

      const turnedDown = yield* sent(fixed);

      // Typed in another case, it goes on as it's tracked
      yield* byHand(repoOf("ACME/Fixed"));

      const asked = yield* attempt();

      yield* hold("decision", `agent:deps:1:${fixed}@:`);
      yield* byHand(fixed);

      const decision = yield* attempt();

      return {
        counts: [first, waiting, turnedDown, asked, decision].map(
          (each) => each.found.length,
        ),
        typed: asked.found.map((each) => each.repo),
      };
    }),
  );

  expect(found).toEqual({ counts: [1, 0, 0, 1, 0], typed: [fixed] });
});

test("Try it sends nothing and remembers nothing", async () => {
  const result = await session(
    Effect.gen(function* () {
      yield* sweep(true);

      const runs = yield* Runs;
      const queued = yield* runs.list({ automation });

      yield* runs.emit({ event: "alerts.found", repo: fixed, payload: {} });
      yield* attempt("done", true);

      const real = yield* sent(fixed);

      return { queued, real: real.found.length };
    }),
  );

  expect(result.queued).toEqual([]);
  expect(result.real).toBe(1);
  expect(lines.join("\n")).toContain(`Would start a run for ${fixed}`);
});
