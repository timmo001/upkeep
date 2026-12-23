/**
 * `upkeep selftest`: proves a binary's server, gate, worker channel and log
 * work together, with no network and nothing of the machine's own. It makes a
 * temporary folder with a store and a wiki holding one definition, boots the
 * server on a free local port with no GitHub, event, Inbox or push settings,
 * dials an in-process worker at the real socket with a token it issued, queues
 * the automation by hand over the RPC route as a `cli` token, waits for the
 * run to end `nothing`, checks the log, and removes the folder. The worker is
 * the binary's own, with its full step registry. A step that
 * fails ends it with that step named.
 */
/* oxlint-disable anti-slop-effect/no-manual-tag-comparison, anti-slop-effect/no-manual-tagged-construction -- the steps read replies by tag and spell the check results as plain data */
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { AutomationId, MachineId } from "@upkeep/api/ids";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
import * as GitHubConfig from "@upkeep/server/github/config";
import { DashboardFiles } from "@upkeep/server/host/DashboardFiles";
import * as Host from "@upkeep/server/host/Host";
import * as Services from "@upkeep/server/host/services";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import * as Runtime from "@upkeep/worker/runtime/Runtime";
import {
  Cause,
  Clock,
  Console,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  Stream,
} from "effect";
import { FetchHttpClient, HttpServer } from "effect/http";
import { layer as apiLayer } from "../client.ts";
import { run as runOp } from "../ops/run.ts";
import { find } from "../ops/table.ts";

export class SelftestFailed extends Schema.TaggedError<SelftestFailed>()(
  "SelftestFailed",
  { step: Schema.String, message: Schema.String },
) {}

export interface Options {
  /** A worker secret other than the one issued, so the worker can't connect. */
  readonly workerSecret?: Redacted.Redacted;
  /** How long to wait for the worker to connect, and for the run to end. */
  readonly within?: Duration.Input;
  /** Reports each step as it passes. */
  readonly report?: (step: string) => Effect.Effect<void>;
}

const machine = MachineId.make("selftest");
const automation = AutomationId.make("selftest");

const definition = [
  "---",
  "id: selftest",
  "title: Selftest",
  "description: Proves the server, gate, worker channel and log work together",
  "coordinator: upkeep",
  "enabled: true",
  "when: any-time",
  "coalesce: none",
  "triggers:",
  "  - by-hand: {}",
  "steps:",
  "  - noop: {}",
  "---",
  "",
  "Run by `upkeep selftest`.",
  "",
].join("\n");

const serverLayer = (folder: string) =>
  Host.layer.pipe(
    Layer.provide(DashboardFiles.fromBundle({})),
    Layer.provideMerge(Services.layer),
    Layer.provide(GitHubConfig.layerTest()),
    Layer.provide(Secrets.layer),
    Layer.provideMerge(Store.layer),
    Layer.provideMerge(
      Config.layerTest({
        stateDir: `${folder}/state`,
        wikiDir: `${folder}/wiki`,
      }),
    ),
    Layer.provideMerge(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })),
    Layer.provide(BunServices.layer),
  );

/** Names the step a failure belongs to; a failure that already names one keeps it. */
const named = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchCause((cause) => {
      const failure = Cause.squash(cause);

      return Effect.fail(
        failure instanceof SelftestFailed
          ? failure
          : new SelftestFailed({ step: name, message: Cause.pretty(cause) }),
      );
    }),
  );

/** Polls `look` until it gives something, or fails after `within`. */
const waitFor = Effect.fnUntraced(function* <A, E, R>(
  what: string,
  within: Duration.Input,
  look: Effect.Effect<Option.Option<A>, E, R>,
) {
  const end = (yield* Clock.currentTimeMillis) + Duration.toMillis(within);

  for (;;) {
    const found = yield* look;

    if (Option.isSome(found)) return found.value;

    if ((yield* Clock.currentTimeMillis) > end)
      return yield* new SelftestFailed({
        step: what,
        message: `Timed out after ${Duration.format(Duration.fromInputUnsafe(within))}`,
      });

    yield* Effect.sleep("50 millis");
  }
});

/** The no-op run ends with nothing done; any other result fails the step, so it isn't reported as passed. */
export const endedWithNothing = (result: string) =>
  result === "nothing"
    ? Effect.void
    : Effect.fail(
        new SelftestFailed({
          step: "the run ends",
          message: `The run ended ${result}, not nothing`,
        }),
      );

export const selftest = (options: Options = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const within = options.within ?? "15 seconds";
      const report = options.report ?? ((step) => Console.log(`ok  ${step}`));

      const passed = <A, E, R>(step: string, effect: Effect.Effect<A, E, R>) =>
        named(step, effect).pipe(Effect.tap(() => report(step)));

      const fs = yield* FileSystem.FileSystem;

      const folder = yield* passed(
        "make a temporary folder",
        fs.makeTempDirectoryScoped({ prefix: "upkeep-selftest-" }),
      );

      yield* passed(
        "write the selftest automation",
        Effect.gen(function* () {
          yield* fs.makeDirectory(`${folder}/state`, { recursive: true });
          yield* fs.makeDirectory(`${folder}/wiki/automations`, {
            recursive: true,
          });
          yield* fs.writeFileString(
            `${folder}/wiki/automations/selftest.md`,
            definition,
          );
          yield* fs.writeFileString(
            `${folder}/worker.json`,
            JSON.stringify({
              tools: [],
              checkouts: {
                mirrors: `${folder}/git`,
                worktrees: `${folder}/worktrees`,
              },
            }),
          );
        }),
      );

      const server = yield* passed(
        "boot the server",
        Layer.build(serverLayer(folder)),
      );

      const base = yield* passed(
        "find the server's address",
        HttpServer.addressFormattedWith(Effect.succeed).pipe(
          Effect.provide(server),
        ),
      );

      const issued = yield* passed(
        "issue the worker and cli tokens",
        Effect.gen(function* () {
          const infra = yield* Infra;

          return {
            worker: yield* infra.issueToken({
              name: "selftest worker",
              scope: "worker",
              machine,
            }),
            cli: yield* infra.issueToken({
              name: "selftest cli",
              scope: "cli",
            }),
          };
        }).pipe(Effect.provide(server)),
      );

      const ended = yield* Deferred.make<string>();

      yield* passed(
        "watch the runs",
        Effect.gen(function* () {
          const runs = yield* Runs;

          yield* runs.changes().pipe(
            Stream.runForEach((change) =>
              change._tag === "Ended"
                ? Deferred.succeed(ended, change.result)
                : Effect.void,
            ),
            Effect.forkScoped,
          );
        }).pipe(Effect.provide(server)),
      );

      // A WebSocket's release only starts its close, so the server waits until
      // it has seen the worker go: stopped straight after, it leaves the
      // worker's socket half closed, and that keeps the process alive.
      yield* Effect.addFinalizer(() =>
        waitFor(
          "the worker disconnects",
          "5 seconds",
          Effect.gen(function* () {
            const machines = yield* Machines;
            const all = yield* machines.list();

            return all.some((each) => each.id === machine && each.connected)
              ? Option.none()
              : Option.some(true);
          }).pipe(Effect.provide(server)),
        ).pipe(Effect.ignore),
      );

      yield* passed(
        "start the worker",
        Layer.build(
          Runtime.layer({
            server: base,
            machine,
            token: options.workerSecret ?? issued.worker.secret,
            config: `${folder}/worker.json`,
            // This machine's state, such as a small /tmp, mustn't hold the run
            reportLoad: false,
          }).pipe(Layer.provide(FetchHttpClient.layer)),
        ),
      );

      yield* passed(
        "the worker connects",
        waitFor(
          "the worker connects",
          within,
          Effect.gen(function* () {
            const machines = yield* Machines;
            const all = yield* machines.list();

            return Option.fromNullishOr(
              all.find((each) => each.id === machine && each.connected),
            );
          }).pipe(Effect.provide(server)),
        ),
      );

      yield* passed(
        "queue the automation by hand",
        Effect.gen(function* () {
          const queued = yield* runOp(
            find("runs.queue") ?? (yield* Effect.die("No runs.queue")),
            { automation, fired: { _tag: "ByHand", by: "cli" } },
          );

          const decision = Predicate.hasProperty(queued, "decision")
            ? queued.decision
            : undefined;

          if (!Predicate.isTagged(decision, "Queued"))
            return yield* new SelftestFailed({
              step: "queue the automation by hand",
              message: `The gate answered ${JSON.stringify(decision)}`,
            });
        }).pipe(
          Effect.provide(apiLayer({ server: base, token: issued.cli.secret })),
        ),
      );

      yield* passed(
        "the run ends",
        Deferred.await(ended).pipe(
          Effect.timeoutOrElse({
            duration: within,
            orElse: () =>
              Effect.fail(
                new SelftestFailed({
                  step: "the run ends",
                  message: "The run didn't end",
                }),
              ),
          }),
          Effect.flatMap(endedWithNothing),
        ),
      );

      yield* passed(
        "the log has the run",
        Effect.gen(function* () {
          const log = yield* Log;
          const page = yield* log.read({ limit: 50 });

          if (!page.entries.some((entry) => entry.kind === "run"))
            return yield* new SelftestFailed({
              step: "the log has the run",
              message: "No run row in the log",
            });
        }).pipe(Effect.provide(server)),
      );
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(
          new SelftestFailed({
            step: "finish within 30 seconds",
            message: "Selftest took too long",
          }),
        ),
    }),
  );
