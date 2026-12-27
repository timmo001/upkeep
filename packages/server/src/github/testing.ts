/**
 * Test helpers for the GitHub tests: a definition builder for the
 * automations they put in the wiki, and effect-gh's client over a recorded
 * reply in place of the network. Runs, Automations and the rest are real.
 */
import type { Definition } from "@upkeep/api/automations/Schema";
import { AutomationId } from "@upkeep/api/ids";
import { StepCall } from "@upkeep/api/steps";
import { Effect, FileSystem, Layer, Predicate } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

export const definition = (
  id: string,
  triggers: Definition["triggers"],
  steps: Definition["steps"] = [StepCall.cases.noop.make({})],
  coordinator: Definition["coordinator"] = "by-repo",
): Definition => ({
  id: AutomationId.make(id),
  title: id,
  description: "",
  coordinator,
  enabled: true,
  triggers,
  when: "any-time",
  coalesce: "none",
  steps,
});

export interface Reply {
  readonly status: number;
  readonly body: unknown;
  /** Sent as the response's text as it is, in place of `body` as JSON, for a diff or a log. */
  readonly text?: string;
  readonly headers?: Record<string, string>;
}

export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  /** The URL's whole query string, with its `?`. */
  readonly search: string;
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
            search: url.search,
            authorization: request.headers["authorization"],
            body: Predicate.isTagged(request.body, "Uint8Array")
              ? new TextDecoder().decode(request.body.body)
              : "",
          };

          seen.push(call);

          const answer = reply(call);

          return HttpClientResponse.fromWeb(
            request,
            new Response(answer.text ?? JSON.stringify(answer.body), {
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
