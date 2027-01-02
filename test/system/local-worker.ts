/**
 * One worker for the local-host suites (`agents`, `steps`), run as a process
 * of its own: the binary's own runtime and step registry (`Runtime.layer`)
 * dialling the server's channel over a real WebSocket with its seeded token.
 * Which of W2's runners and door it runs comes from its config's `tools`, and
 * what those reach comes from the environment the suite gives it: OpenCode's
 * registration under its own `XDG_STATE_HOME`, pointing at the suite's
 * stand-in, and a `plannotator` or `gh` on its `PATH` that answer for the
 * suite. Every request for GitHub's API goes to the suite's GitHub stand-in,
 * and is refused when it gives none. Nothing here reaches the machine's own
 * OpenCode, Inbox or GitHub. It stops by itself once the suite's process is gone, so a
 * suite that is killed leaves no worker behind.
 *
 * Arguments: server URL, machine, token secret, config path, suite's pid,
 * and optionally the GitHub stand-in's origin.
 */
import { BunRuntime } from "@effect/platform-bun";
import { MachineId } from "@upkeep/api/ids";
import * as Runtime from "@upkeep/worker/runtime/Runtime";
import { Effect, Layer, Redacted, Schedule, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
} from "effect/http";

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

const refused = (request: HttpClientRequest.HttpClientRequest) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request,
      description:
        "refused: this suite gave its worker no GitHub stand-in, and no suite may reach the real GitHub",
    }),
  });

/** Fetch, with GitHub's API answered by the stand-in, and refused without one. */
const http = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, (client) =>
    HttpClient.mapRequestEffect(client, (request) => {
      if (!githubApi.test(request.url)) return Effect.succeed(request);

      if (github === "") return Effect.fail(refused(request));

      return Effect.succeed(
        HttpClientRequest.setUrl(
          request,
          request.url.replace(githubApi, github),
        ),
      );
    }),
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
