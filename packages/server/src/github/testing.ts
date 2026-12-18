/**
 * Test stand-ins for the GitHub and Notifier tests, kept to what Wave 2's
 * sibling parts (Automations, Runs, Machines) will provide: a recording Runs
 * that answers `queue` with a gate that always queues, and an Automations
 * with a fixed list. Everything else the tests use is real: S1's `:memory:`
 * store, the Log, Coordinators, Held and Checks, and effect-gh's client over
 * a recorded reply in place of the network.
 */
import type { Automation, Definition } from "@upkeep/api/automations/Schema";
import { Service as Automations } from "@upkeep/api/automations/Service";
import { AutomationId, WikiPath } from "@upkeep/api/ids";
import { GateDecision, type Queue } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { StepCall } from "@upkeep/api/steps";
import { Effect, FileSystem, Layer, Predicate, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

const unused = () => Effect.die("Not used by this test");

/** A recording Runs: `queue` keeps what it was asked and queues it. */
export const recordingRuns = (queued: Array<Queue>) =>
  Layer.succeed(
    Runs,
    Runs.of({
      queue: (input) =>
        Effect.sync(() => {
          queued.push(input);

          return { decision: GateDecision.cases.Queued.make({}) };
        }),
      get: unused,
      list: unused,
      cancel: unused,
      claim: unused,
      heartbeat: unused,
      progress: unused,
      finish: unused,
      park: unused,
      unpark: unused,
      parks: unused,
      emit: unused,
      workTime: unused,
      changes: () => Stream.empty,
    }),
  );

export const automation = (definition: Definition): Automation => ({
  definition,
  path: WikiPath.make(`automations/${definition.id}`),
  spec: "spec-1",
  enabled: definition.enabled,
});

export const definition = (
  id: string,
  triggers: Definition["triggers"],
  steps: Definition["steps"] = [StepCall.cases.noop.make({})],
): Definition => ({
  id: AutomationId.make(id),
  title: id,
  description: "",
  coordinator: "by-repo",
  enabled: true,
  triggers,
  when: "any-time",
  coalesce: "none",
  steps,
});

/** An Automations that lists a fixed set of definitions. */
export const fixedAutomations = (definitions: ReadonlyArray<Definition>) =>
  Layer.succeed(
    Automations,
    Automations.of({
      list: () => Effect.succeed(definitions.map(automation)),
      get: unused,
      reload: unused,
      validate: unused,
      save: unused,
      setEnabled: unused,
      tryIt: unused,
      state: unused,
      states: unused,
      setState: unused,
      clearState: unused,
    }),
  );

export interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Record<string, string>;
}

export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly authorization: string | undefined;
  readonly body: string;
}

/** An `HttpClient` that answers from `reply` and writes every request it saw to `seen`, in place of the network. */
export const recordedHttp = (
  reply: (seen: Seen) => Reply,
  seen: Array<Seen> = [],
) =>
  Layer.mergeAll(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, url) =>
        Effect.sync(() => {
          const call: Seen = {
            method: request.method,
            path: url.pathname,
            query: url.searchParams.get("q") ?? "",
            authorization: request.headers["authorization"],
            body: Predicate.isTagged(request.body, "Uint8Array")
              ? new TextDecoder().decode(request.body.body)
              : "",
          };

          seen.push(call);

          const answer = reply(call);

          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(answer.body), {
              status: answer.status,
              headers: {
                "content-type": "application/json",
                ...answer.headers,
              },
            }),
          );
        }),
      ),
    ),
    Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
  );
