/**
 * One GitHub delivery slimmed to `github.Event`: only the fields Upkeep
 * reads, never the body, since a queue message is capped at 128 KB and a push
 * payload can be far bigger. It's pure, so the Worker and its tests share it.
 * `madeBy` is the run named by the `Upkeep-Run` trailer on a push's head
 * commit, which is how the server knows its own pushes (the gate's own-echo
 * cut); the server only ever reads `madeBy`, never the message.
 * `dependencies` is likewise read off a push's commits here, as their file
 * lists are too big to send on.
 */
import { dependencyPath } from "@upkeep/api/github/dependencyFiles";
import { Event, madeByTrailer } from "@upkeep/api/github/Schema";
import { Sha } from "@upkeep/api/ids";
import { Option, Schema } from "effect";

const NullableString = Schema.NullOr(Schema.String);

/** The parts of a webhook payload Upkeep reads; the rest is dropped on decode. */
const Payload = Schema.Struct({
  action: Schema.optionalKey(Schema.String),
  repository: Schema.Struct({
    full_name: Schema.String,
    default_branch: Schema.optionalKey(Schema.String),
  }),
  sender: Schema.optionalKey(
    Schema.Struct({
      login: Schema.String,
      type: Schema.optionalKey(Schema.String),
    }),
  ),
  ref: Schema.optionalKey(Schema.String),
  after: Schema.optionalKey(Schema.String),
  deleted: Schema.optionalKey(Schema.Boolean),
  head_commit: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        message: Schema.String,
      }),
    ),
  ),
  commits: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        added: Schema.optionalKey(Schema.Array(Schema.String)),
        removed: Schema.optionalKey(Schema.Array(Schema.String)),
        modified: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  ),
  release: Schema.optionalKey(
    Schema.Struct({ tag_name: Schema.String, html_url: Schema.String }),
  ),
  package: Schema.optionalKey(
    Schema.Struct({
      name: Schema.String,
      namespace: Schema.optionalKey(Schema.String),
      package_type: Schema.optionalKey(Schema.String),
      package_version: Schema.optionalKey(
        Schema.NullOr(Schema.Struct({ version: Schema.String })),
      ),
    }),
  ),
  workflow_run: Schema.optionalKey(
    Schema.Struct({
      name: Schema.String,
      head_sha: Schema.String,
      head_branch: Schema.optionalKey(NullableString),
      conclusion: Schema.optionalKey(NullableString),
      html_url: Schema.optionalKey(Schema.String),
    }),
  ),
  check_suite: Schema.optionalKey(
    Schema.Struct({
      head_sha: Schema.String,
      head_branch: Schema.optionalKey(NullableString),
      conclusion: Schema.optionalKey(NullableString),
    }),
  ),
  pull_request: Schema.optionalKey(
    Schema.Struct({
      number: Schema.Int,
      html_url: Schema.optionalKey(Schema.String),
      head: Schema.Struct({ ref: Schema.String, sha: Schema.String }),
    }),
  ),
  issue: Schema.optionalKey(Schema.Struct({ number: Schema.Int })),
});

type Payload = typeof Payload.Type;

const decodePayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(Payload),
);

const decodeEvent = Schema.decodeUnknownOption(Event);

const isSha = Schema.is(Sha);

const trailer = new RegExp(`^${madeByTrailer}:[ \\t]*(\\S+)[ \\t]*$`, "gim");

/**
 * The run named by the `Upkeep-Run: <run>` trailer in a commit message's last
 * paragraph, or undefined. The first paragraph is the subject, so a message
 * of one paragraph has no trailers, and the same text further up is prose.
 */
export const madeBy = (message: string) => {
  const paragraphs = message
    .replaceAll("\r\n", "\n")
    .trimEnd()
    .split(/\n(?:[ \t]*\n)+/);

  if (paragraphs.length < 2) return undefined;

  return [...(paragraphs.at(-1) ?? "").matchAll(trailer)].at(-1)?.[1];
};

/** `v1.2.3` as `1.2.3`: registries list a version without its tag's `v`. */
const versionOf = (tag: string) => tag.replace(/^v(?=\d)/, "");

/** GitHub lists no more commits than this in a push. */
const listedCommits = 2048;

/** Unknown with no commits listed, as a branch made from another has none, or with too many to list them all. */
const changedDependencies = (commits: Payload["commits"]) =>
  commits === undefined ||
  commits.length === 0 ||
  commits.length >= listedCommits
    ? undefined
    : commits.some(({ added = [], removed = [], modified = [] }) =>
        [...added, ...removed, ...modified].some(dependencyPath),
      );

/** What a package event published: npm's scope is the owner's login. */
const packageName = (published: NonNullable<Payload["package"]>) =>
  published.package_type === "npm" && published.namespace !== undefined
    ? `@${published.namespace}/${published.name}`
    : published.name;

/** A delivery as the Worker received it. */
export interface Delivery {
  /** `X-GitHub-Delivery`. */
  readonly id: string;
  /** `X-GitHub-Event`. */
  readonly event: string;
  /** The raw body text. */
  readonly body: string;
  /** When the Worker received it, in Unix milliseconds. */
  readonly receivedAt: number;
}

/** The queue message: `github.Event` as it goes over the wire. */
export type Slim = typeof Event.Encoded;

/** What Upkeep reads from a delivery, or none when its body isn't a payload with a repository. */
export const slim = (delivery: Delivery): Option.Option<Slim> => {
  const payload = decodePayload(delivery.body);

  if (Option.isNone(payload)) return Option.none();

  const found = payload.value;
  const { event } = delivery;
  const { default_branch: defaultBranch } = found.repository;
  const run = found.workflow_run;
  const suite = found.check_suite;
  const pull = found.pull_request;
  const push = event === "push";

  const head = run ?? suite;
  const headBranch = head?.head_branch ?? undefined;
  const branch = headBranch ?? pull?.head.ref;

  const sha =
    run?.head_sha ??
    suite?.head_sha ??
    pull?.head.sha ??
    (push && found.deleted !== true
      ? (found.head_commit?.id ?? found.after)
      : undefined);

  const ref = push
    ? found.ref
    : branch === undefined
      ? undefined
      : `refs/heads/${branch}`;

  const onDefault =
    defaultBranch === undefined
      ? undefined
      : push
        ? found.ref === undefined
          ? undefined
          : found.ref === `refs/heads/${defaultBranch}`
        : headBranch === undefined
          ? undefined
          : headBranch === defaultBranch;

  const number = pull?.number ?? found.issue?.number;
  const conclusion = run?.conclusion ?? suite?.conclusion ?? undefined;
  const url = run?.html_url ?? pull?.html_url ?? found.release?.html_url;
  const published = found.package;

  const packageFor =
    found.release === undefined
      ? published === undefined
        ? undefined
        : packageName(published)
      : found.repository.full_name;

  const version =
    found.release === undefined
      ? published?.package_version?.version
      : versionOf(found.release.tag_name);

  const message = push ? found.head_commit?.message : undefined;
  const made = message === undefined ? undefined : madeBy(message);
  const sender = found.sender;
  const dependencies = push ? changedDependencies(found.commits) : undefined;

  const candidate = {
    delivery: delivery.id,
    event,
    ...(found.action !== undefined && { action: found.action }),
    repo: found.repository.full_name,
    ...(sha !== undefined && isSha(sha) && { sha }),
    ...(ref !== undefined && { ref }),
    ...(onDefault !== undefined && { defaultBranch: onDefault }),
    ...(number !== undefined && { number }),
    ...(conclusion !== undefined && conclusion !== "" && { conclusion }),
    ...(run !== undefined && { workflow: run.name }),
    ...(url !== undefined && url !== "" && { url }),
    ...(packageFor !== undefined &&
      packageFor !== "" && { package: packageFor }),
    ...(version !== undefined && version !== "" && { version }),
    actor: sender?.login ?? "",
    bot: sender?.type === "Bot" || (sender?.login.endsWith("[bot]") ?? false),
    ...(made !== undefined && { madeBy: made }),
    ...(dependencies !== undefined && { dependencies }),
    receivedAt: new Date(delivery.receivedAt).toISOString(),
  } satisfies Slim;

  return Option.map(decodeEvent(candidate), () => candidate);
};
