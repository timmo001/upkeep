/**
 * One worker for the local-host suites (`agents`, `steps`), run as a process
 * of its own: the binary's own runtime and step registry (`Runtime.layer`)
 * dialling the server's channel over a real WebSocket with its seeded token.
 * Which of W2's runners and door it runs comes from its config's `tools`, and
 * what those reach comes from the environment the suite gives it: OpenCode's
 * registration under its own `XDG_STATE_HOME`, pointing at the suite's
 * stand-in, and a `plannotator` or `gh` on its `PATH` that answer for the
 * suite. When the suite gives a GitHub stand-in, every request for GitHub's
 * API goes there instead. Nothing here reaches the machine's own OpenCode,
 * Inbox or GitHub. It stops by itself once the suite's process is gone, so a
 * suite that is killed leaves no worker behind.
 *
 * Arguments: server URL, machine, token secret, config path, suite's pid,
 * and optionally the GitHub stand-in's origin.
 */
import { BunRuntime } from "@effect/platform-bun";
import { MachineId } from "@upkeep/api/ids";
import * as Runtime from "@upkeep/worker/runtime/Runtime";
import { Effect, Layer, Redacted, Schedule, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

const [
  server = "",
  machine = "",
  secret = "",
  config = "",
  suite = "",
  github = "",
] = process.argv.slice(2);

const suiteAlive = Effect.sync(() => {
  try {
    process.kill(Number(suite), 0);

    return true;
  } catch {
    return false;
  }
});

const orphaned = suiteAlive.pipe(
  Effect.repeat({
    while: (alive) => alive,
    schedule: Schedule.spaced("1 second"),
  }),
);

const githubApi = /^https:\/\/api\.github\.com(?=\/|$)/;

/** Fetch, with GitHub's API answered by the stand-in when there is one. */
const http =
  github === ""
    ? FetchHttpClient.layer
    : Layer.effect(
        HttpClient.HttpClient,
        Effect.map(HttpClient.HttpClient, (client) =>
          HttpClient.mapRequest(client, (request) =>
            HttpClientRequest.setUrl(
              request,
              request.url.replace(githubApi, github),
            ),
          ),
        ),
      ).pipe(Layer.provide(FetchHttpClient.layer));

Runtime.layer({
  server,
  machine: Schema.decodeSync(MachineId)(machine),
  token: Redacted.make(secret),
  config,
  version: "0.0.0-test",
  reportLoad: false,
}).pipe(
  Layer.provide(http),
  Layer.launch,
  Effect.raceFirst(orphaned),
  BunRuntime.runMain,
);
