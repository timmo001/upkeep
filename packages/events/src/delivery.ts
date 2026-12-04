/**
 * One GitHub webhook delivery: checking its signature against the webhook
 * secret, and keeping only what Upkeep reads from its payload, since a queue
 * message is capped at 128 KB and a push payload can be far bigger.
 */
import { Domain } from "@upkeep/api";
import { Option, Schema } from "effect";

const Paths = Schema.optional(Schema.Array(Schema.String));

/** The parts of a check run or suite that say which pull requests it's on. */
const CheckPart = Schema.Struct({
  head_branch: Schema.optional(Schema.NullOr(Schema.String)),
  check_suite: Schema.optional(
    Schema.Struct({
      head_branch: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  pull_requests: Schema.optional(
    Schema.Array(Schema.Struct({ number: Schema.Int })),
  ),
});

/** The parts of a webhook payload Upkeep reads; the rest is dropped. */
const Payload = Schema.Struct({
  action: Schema.optional(Schema.String),
  repository: Schema.Struct({
    full_name: Domain.RepoName,
    default_branch: Schema.optional(Schema.String),
  }),
  sender: Schema.optional(Schema.Struct({ login: Schema.String })),
  ref: Schema.optional(Schema.String),
  commits: Schema.optional(
    Schema.Array(
      Schema.Struct({ added: Paths, modified: Paths, removed: Paths }),
    ),
  ),
  release: Schema.optional(
    Schema.Struct({ tag_name: Schema.String, html_url: Schema.String }),
  ),
  workflow_run: Schema.optional(
    Schema.Struct({
      name: Schema.String,
      head_branch: Schema.optional(Schema.NullOr(Schema.String)),
      conclusion: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  pull_request: Schema.optional(
    Schema.Struct({
      number: Schema.Int,
      title: Schema.optional(Schema.String),
      merged: Schema.optional(Schema.NullOr(Schema.Boolean)),
      head: Schema.optional(Schema.Struct({ ref: Schema.String })),
    }),
  ),
  check_run: Schema.optional(CheckPart),
  check_suite: Schema.optional(CheckPart),
});

type Payload = typeof Payload.Type;

const decodePayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(Payload),
);

const decodeEvent = Schema.decodeUnknownOption(Domain.GitHubEventName);

const SignatureHex = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{2})+$/),
);

const decodeHex = Schema.decodeUnknownOption(SignatureHex);

/**
 * Whether `X-Hub-Signature-256` is the body's HMAC-SHA256 under the secret.
 * `crypto.subtle.verify` compares in constant time. An empty secret never
 * passes, so a Worker deployed without one rejects everything.
 */
export const verify = async (
  secret: string,
  body: string,
  signature: string | null,
) => {
  if (secret === "" || signature === null || !signature.startsWith("sha256="))
    return false;

  const hex = decodeHex(signature.slice("sha256=".length));

  if (Option.isNone(hex)) return false;

  const expected = Uint8Array.from(hex.value.match(/../g) ?? [], (pair) =>
    Number.parseInt(pair, 16),
  );

  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );

  return crypto.subtle.verify("HMAC", key, expected, encoder.encode(body));
};

/** The paths a push's commits added, changed or removed, in order, once each. */
const changedPaths = (payload: Payload) => [
  ...new Set(
    (payload.commits ?? []).flatMap((commit) => [
      ...(commit.added ?? []),
      ...(commit.modified ?? []),
      ...(commit.removed ?? []),
    ]),
  ),
];

/**
 * The pull requests a pull request, review or check event is about, or null
 * for another event. A check names only its own repository's pull requests.
 */
const pullRequestOf = (
  event: Domain.GitHubEventName,
  payload: Payload,
): NonNullable<Domain.GitHubEvent["pullRequest"]> | null => {
  const check = event === "check_run" ? payload.check_run : payload.check_suite;

  if (event === "check_run" || event === "check_suite") {
    if (check === undefined) return null;

    return {
      numbers: (check.pull_requests ?? []).map(({ number }) => number),
      branch: check.head_branch ?? check.check_suite?.head_branch ?? null,
      title: null,
      merged: false,
    };
  }

  const pull = payload.pull_request;

  if (
    pull === undefined ||
    (event !== "pull_request" &&
      event !== "pull_request_review" &&
      event !== "pull_request_review_comment")
  )
    return null;

  return {
    numbers: [pull.number],
    branch: pull.head?.ref ?? null,
    title: pull.title ?? null,
    merged: pull.merged === true,
  };
};

/**
 * What Upkeep reads from a delivery, or null for an event it doesn't take or
 * a body that isn't a payload with a repository.
 */
export const slim = (
  eventHeader: string,
  delivery: string,
  body: string,
  at: number,
): Domain.GitHubEvent | null => {
  const event = decodeEvent(eventHeader);
  const payload = decodePayload(body);

  if (Option.isNone(event) || Option.isNone(payload) || delivery === "")
    return null;

  const found = payload.value;

  // Checks start and update far more often than they end, and only an end
  // can need a fix
  if (
    (event.value === "check_run" || event.value === "check_suite") &&
    found.action !== "completed"
  )
    return null;

  const paths = event.value === "push" ? changedPaths(found) : [];
  const run = found.workflow_run;

  return {
    delivery,
    event: event.value,
    action: found.action ?? null,
    repo: found.repository.full_name,
    defaultBranch: found.repository.default_branch ?? null,
    sender: found.sender?.login ?? null,
    ref: event.value === "push" ? (found.ref ?? null) : null,
    paths: paths.slice(0, Domain.maxEventPaths),
    truncated: paths.length > Domain.maxEventPaths,
    release:
      event.value === "release" && found.release !== undefined
        ? { tag: found.release.tag_name, url: found.release.html_url }
        : null,
    workflow:
      event.value === "workflow_run" && run !== undefined
        ? {
            name: run.name,
            branch: run.head_branch ?? null,
            conclusion: run.conclusion ?? null,
          }
        : null,
    pullRequest: pullRequestOf(event.value, found),
    at,
  };
};
