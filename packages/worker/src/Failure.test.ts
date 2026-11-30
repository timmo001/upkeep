/** How a failure reads in a run's error and log. */
import {
  GitHubGraphQLError,
  GitHubHttpError,
  GitHubTimeoutError,
} from "@timmo001/effect-gh";
import { expect, test } from "bun:test";
import { Cause, Schema } from "effect";
import { pretty, reason } from "./Failure";

const failure = (status: number, message: string) =>
  new GitHubHttpError({
    status,
    method: "GET",
    url: "https://api.github.com/user",
    message,
    documentationUrl: null,
    retryAfter: null,
    rateLimit: null,
  });

test("a GitHub failure reads as what GitHub said", () => {
  expect(
    reason(Cause.fail(failure(403, "API rate limit exceeded for user ID 1."))),
  ).toBe("GitHub: API rate limit exceeded for user ID 1. (HTTP 403)");

  expect(
    reason(
      Cause.fail(
        new GitHubGraphQLError({
          errors: [{ message: "Could not resolve to a Repository" }],
        }),
      ),
    ),
  ).toBe("GitHub: Could not resolve to a Repository");
});

test("a GitHub timeout says how long it waited", () => {
  expect(
    reason(Cause.fail(new GitHubTimeoutError({ timeoutMs: 120_000 }))),
  ).toBe("GitHub: timed out after 2m");
});

test("a run's error names GitHub's reason on its first line", () => {
  const text = pretty(Cause.fail(failure(401, "Bad credentials")));

  expect(text.split("\n")[0]).toBe(
    "GitHubHttpError: GitHub: Bad credentials (HTTP 401)",
  );
});

test("a run's error leaves the stack out for an expected error, not a defect", () => {
  class StageFailed extends Schema.TaggedError<StageFailed>()("StageFailed", {
    error: Schema.String,
  }) {
    override get message() {
      return `dot up plugins failed: ${this.error}`;
    }
  }

  expect(
    pretty(Cause.fail(new StageFailed({ error: "exited with 1: no plugins" }))),
  ).toBe("StageFailed: dot up plugins failed: exited with 1: no plugins");

  expect(pretty(Cause.die(new Error("bug")))).toContain("\n    at ");
});
