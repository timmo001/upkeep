/**
 * The plugin's pure mapping, kept apart from OpenCode and the binary so it
 * can be tested alone: an OpenCode session that has just been created to the
 * `sessions.link` input, a failure the CLI printed to the message of a failed
 * tool call, and the brief the server built to the text a coordinator's
 * session gets after a compaction.
 */
/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-conditional-empty-object-spread, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- this maps the host's untyped session events and briefs to the binary's JSON input */
import { Option, Schema } from "effect";

const roles = [
  "coordinator",
  "researcher",
  "investigator",
  "builder",
  "reviewer",
  "quick",
] as const;

/** What Upkeep set on a session it started, in OpenCode's session metadata. */
const Metadata = Schema.Struct({
  upkeep: Schema.optional(
    Schema.Struct({
      role: Schema.optional(Schema.Literals(roles)),
      work: Schema.optional(Schema.String),
      parent: Schema.optional(Schema.String),
      coordinator: Schema.optional(Schema.String),
      runner: Schema.optional(Schema.Literals(["headless", "herdr"])),
      why: Schema.optional(Schema.String),
      key: Schema.optional(Schema.Unknown),
      run: Schema.optional(Schema.Unknown),
      ask: Schema.optional(Schema.Unknown),
    }),
  ),
});

const decodeMetadata = Schema.decodeUnknownOption(Metadata);

/** A session OpenCode has just created. */
export interface Created {
  readonly sessionID: string;
  readonly directory: string;
  readonly parentID?: string | undefined;
  readonly title?: string | undefined;
  /** The OpenCode agent the session runs as, such as `quick` or `explore`. */
  readonly agent?: string | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

/** Where this plugin runs. */
export interface Where {
  readonly machine: string;
  readonly runner: "headless" | "herdr";
}

/** The input `upkeep sessions link --json` takes. */
export interface LinkInput {
  readonly session: string;
  readonly parent?: string;
  readonly work?: string;
  readonly coordinator?: string;
  readonly role?: (typeof roles)[number];
  readonly why?: string;
  readonly machine: string;
  readonly runner: "headless" | "herdr";
  readonly directory: string;
  readonly title?: string;
}

/**
 * What Upkeep set on a session. A session with a parent is a child OpenCode
 * made (a subagent), and OpenCode copies its parent's metadata onto it, key
 * and run included, so none of it says anything about the child.
 */
const upkeepOf = (created: Created) =>
  Option.isSome(Option.fromNullishOr(created.parentID))
    ? Option.none()
    : Option.flatMap(decodeMetadata(created.metadata ?? {}), (meta) =>
        Option.fromNullishOr(meta.upkeep),
      );

/**
 * The parent is OpenCode's own when the session has one, else the one Upkeep
 * named; the work, coordinator and role come only from what Upkeep set on a
 * session without a parent. A session Upkeep didn't start, and a child of
 * another, links with none of them, and the server owns it by its parent or
 * gives it to General. A child OpenCode made (a subagent) is the exception
 * for what it is: it takes the agent's name as its role when that is one of
 * Upkeep's, and always as its reason, so it isn't listed as a builder Linked
 * from OpenCode.
 */
export const linkInput = (created: Created, where: Where): LinkInput => {
  const upkeep = Option.getOrUndefined(upkeepOf(created));
  const parent = created.parentID ?? upkeep?.parent;

  const agent = created.parentID === undefined ? undefined : created.agent;

  const named = roles.find((role) => role === agent && role !== "coordinator");

  const role = upkeep?.role ?? named;

  const why =
    upkeep?.why ?? (agent === undefined ? undefined : `${agent} subagent`);

  return {
    session: created.sessionID,
    ...(parent === undefined ? {} : { parent }),
    ...(upkeep?.work === undefined ? {} : { work: upkeep.work }),
    ...(upkeep?.coordinator === undefined
      ? {}
      : { coordinator: upkeep.coordinator }),
    ...(role === undefined ? {} : { role }),
    ...(why === undefined ? {} : { why }),
    machine: where.machine,
    runner: upkeep?.runner ?? where.runner,
    directory: created.directory,
    ...(created.title === undefined ? {} : { title: created.title }),
  };
};

/**
 * A session Upkeep's worker started and registered itself: it marks it with a
 * `run`, a `key` or an `ask`. Linking it again, without that run, would
 * conflict with the worker's own link or leave a spurious one unowned.
 */
export const startedByUpkeep = (created: Created) =>
  Option.exists(
    upkeepOf(created),
    (upkeep) =>
      upkeep.run !== undefined ||
      upkeep.key !== undefined ||
      upkeep.ask !== undefined,
  );

/** The coordinator a session belongs to, when Upkeep named one and the role is the coordinator's. */
export const coordinatorSession = (created: Created) => {
  const upkeep = Option.getOrUndefined(upkeepOf(created));

  return upkeep?.role === "coordinator" && upkeep.coordinator !== undefined
    ? Option.some(upkeep.coordinator)
    : Option.none<string>();
};

const Failure = Schema.Struct({
  error: Schema.Record(Schema.String, Schema.Unknown),
});

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(Failure),
);

/**
 * What the CLI printed to stderr, as a failed tool call's message: the error's
 * `_tag`, its message and its other fields, so an agent can act on a `LinkFailed`,
 * `BranchClaimed` or `AlreadyDeclined` by name. Anything that isn't the CLI's
 * JSON is passed on as it is.
 */
export const failureMessage = (stderr: string): string => {
  const text = stderr.trim();
  const failure = decodeFailure(text);

  if (Option.isNone(failure)) return text === "" ? "The call failed" : text;

  const { _tag, message, ...fields } = failure.value.error;
  const named = typeof _tag === "string" ? _tag : "Failed";
  const rest = Object.entries(fields);

  return [
    `${named}${typeof message === "string" ? `: ${message}` : ""}`,
    ...(rest.length === 0
      ? []
      : [
          rest
            .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
            .join(" "),
        ]),
  ].join("\n");
};

const Brief = Schema.Struct({
  coordinator: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    description: Schema.optional(Schema.String),
  }),
  others: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      description: Schema.String,
    }),
  ),
  openWork: Schema.Array(Schema.String),
  unreadMessages: Schema.Array(Schema.Unknown),
  held: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        kind: Schema.String,
        title: Schema.String,
        at: Schema.String,
      }),
    ),
  ),
  wiki: Schema.Array(Schema.String),
  prompt: Schema.String,
});

const decodeBrief = Schema.decodeUnknownOption(Brief);

const list = (title: string, lines: ReadonlyArray<string>) =>
  lines.length === 0
    ? []
    : ["", `## ${title}`, ...lines.map((line) => `- ${line}`)];

const ageOf = (at: string) => {
  const minutes = Math.max(
    0,
    Math.floor((Date.now() - Date.parse(at)) / 60_000),
  );

  if (minutes < 60) return `${minutes}m`;

  return minutes < 24 * 60
    ? `${Math.floor(minutes / 60)}h`
    : `${Math.floor(minutes / (24 * 60))}d`;
};

/** The brief as the text a coordinator's session is given after a compaction. */
export const briefMessage = (brief: unknown): string => {
  const decoded = decodeBrief(brief);

  if (Option.isNone(decoded))
    return `Upkeep brief (rebuilt after compaction):\n\n${JSON.stringify(brief, null, 2)}`;

  const value = decoded.value;

  return [
    `# Upkeep brief for ${value.coordinator.name} (${value.coordinator.id}), rebuilt after compaction`,
    "",
    value.prompt,
    ...list(
      "The other coordinators",
      value.others.map(
        (other) => `${other.name} (${other.id}): ${other.description}`,
      ),
    ),
    ...list("Open work", value.openWork),
    ...list(
      "Unread messages",
      value.unreadMessages.map((message) => JSON.stringify(message)),
    ),
    ...list(
      "Held for him",
      (value.held ?? []).map(
        (item) => `${item.id} (${item.kind}, ${ageOf(item.at)}): ${item.title}`,
      ),
    ),
    ...list("Wiki pages of your remit", value.wiki),
  ].join("\n");
};
