/**
 * The channel a worker opens to the server and keeps open, so the server can
 * reach the OpenCode beside the worker without anything listening on the
 * network. The server sends OpenCode requests down it as JSON text frames and
 * the worker answers each with a head, then its body in chunks as they come
 * (so an event stream arrives incrementally), then an end.
 */
import { Config, Effect, FileSystem, Path, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

/** Where a worker opens the channel, authenticating with its worker token. */
export const channelPath = "/api/channel";

/** Reserved path prefix on the worker channel for agents in the machine's own hc terminals. */
export const panesPrefix = "/_upkeep/panes";

/**
 * Reserved path prefix on the worker channel for the coordinator's headless
 * workers on that machine: `POST <prefix>/<op>` with a JSON body, answered by
 * the machine's own Upkeep worker, which makes the worktree and drives its
 * own OpenCode, so a coordinator elsewhere can start and follow them.
 */
export const workersPrefix = "/_upkeep/workers";

/**
 * Where a session runs and where its workers start, as kept in its OpenCode
 * metadata when **New** makes it: `machine` is its own, `machines` the order
 * its workers start in, the first online one taking each. OpenCode keeps only
 * flat values there, so the order is kept comma-separated.
 */
export interface Placement {
  readonly machine: string;
  readonly machines: ReadonlyArray<string>;
}

/** A session's OpenCode metadata as far as its placement goes. */
export const PlacementMetadata = Schema.Struct({
  upkeep: Schema.Struct({ machine: Schema.String, machines: Schema.String }),
});

export interface PlacementMetadata extends Schema.Schema.Type<
  typeof PlacementMetadata
> {}

/** A session's metadata for `placement`. */
export const placementMetadata = (placement: Placement): PlacementMetadata => ({
  upkeep: {
    machine: placement.machine,
    machines: placement.machines.join(","),
  },
});

/** A session's placement from its metadata, decoded with `PlacementMetadata`. */
export const placementOf = (metadata: PlacementMetadata): Placement => ({
  machine: metadata.upkeep.machine,
  machines: metadata.upkeep.machines
    .split(",")
    .map((machine) => machine.trim())
    .filter((machine) => machine !== ""),
});

/**
 * The OpenCode events that change a headless worker's state, which a
 * coordinator on another machine follows through the channel.
 */
export const workerEventTypes: ReadonlyArray<string> = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "form.created",
  "form.replied",
  "session.archived",
  "session.deleted",
];

/**
 * A session's folder as a move carries it from one machine to another, which
 * the old machine's Upkeep worker packs (`pack` under `workersPrefix`) and
 * the new one's unpacks (`unpack`). A Git checkout of a GitHub repository
 * carries its commit, the commits on no remote as a base64 Git bundle, and
 * its uncommitted changes, untracked files included, as a base64 binary
 * patch against that commit. Any other folder carries nothing: it's found
 * again by where it sits in the home folder.
 */
export const CheckoutPack = Schema.TaggedUnion({
  Git: {
    /** The repository on GitHub, `owner/name`. */
    repo: Schema.String,
    /** Where the session works within the checkout, or "" at its top. */
    subdirectory: Schema.String,
    /** The checkout's own folder name, which the new worktree keeps when it's free there. */
    folder: Schema.String,
    /** The branch checked out, or null when detached. */
    branch: Schema.NullOr(Schema.String),
    head: Schema.String,
    commits: Schema.Int,
    bundle: Schema.NullOr(Schema.String),
    files: Schema.Int,
    patch: Schema.NullOr(Schema.String),
  },
  Plain: {
    /** Where it sits in the home folder, or null outside it. */
    relative: Schema.NullOr(Schema.String),
  },
});

export type CheckoutPack = Schema.Schema.Type<typeof CheckoutPack>;

/** What `pack` is asked: the folder a session works in. */
export const PackInput = Schema.Struct({ directory: Schema.String });

/** What `remote` is asked: a folder sessions work in. */
export const RemoteInput = Schema.Struct({ directory: Schema.String });

/** What `answerPrompt` is asked: the permission request to reply to, and how. */
export const PromptReply = Schema.Struct({
  session: Schema.String,
  id: Schema.String,
  decision: Schema.Literals(["once", "always", "reject"]),
  message: Schema.optionalKey(Schema.String),
});

/**
 * What `remote` answers: the repository on GitHub, `owner/name`, that the
 * folder is a checkout of, or that the one checkout in an Upkeep agent's
 * folder of several is, or null when it's neither or no longer there.
 */
export const RemoteRepo = Schema.Struct({ repo: Schema.NullOr(Schema.String) });

export type RemoteRepo = Schema.Schema.Type<typeof RemoteRepo>;

/** What `unpack` is asked: a pack, and the move it's for, which names its worktree. */
export const UnpackInput = Schema.Struct({
  move: Schema.String,
  pack: CheckoutPack,
});

/**
 * Where a pack landed: the folder the session works in now, the branch
 * checked out there or null when detached, and anything it couldn't carry.
 */
export const Unpacked = Schema.Struct({
  directory: Schema.String,
  branch: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
});

export type Unpacked = Schema.Schema.Type<typeof Unpacked>;

/** Non-OpenCode coding agents shown from Herdr terminals. */
export const PaneAgentKind = Schema.Literals(["claude", "pi", "codex"]);

export type PaneAgentKind = Schema.Schema.Type<typeof PaneAgentKind>;

/** A non-OpenCode agent running in an hc terminal on a worker's machine, by its address (`t7`). */
export const PaneAgent = Schema.Struct({
  pane: Schema.String,
  name: Schema.NullOr(Schema.String),
  kind: PaneAgentKind,
  directory: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  state: Schema.Literals(["working", "blocked", "idle", "done", "unknown"]),
});

export type PaneAgent = Schema.Schema.Type<typeof PaneAgent>;

/** Recent terminal output read from a pane agent's terminal. */
export const PaneRead = Schema.Struct({
  agent: Schema.NullOr(PaneAgent),
  text: Schema.String,
});

export type PaneRead = Schema.Schema.Type<typeof PaneRead>;

/** Text to type into a pane agent's terminal and submit. */
export const PanePrompt = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1)),
});

export type PanePrompt = Schema.Schema.Type<typeof PanePrompt>;

const method = Schema.Literals([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

/**
 * What the server sends: a request for the worker's OpenCode, whose `path`
 * carries the query string, and a cancel when it no longer wants the answer,
 * such as a closed event stream.
 */
export const ToWorker = Schema.TaggedUnion({
  Request: {
    id: Schema.String,
    method,
    path: Schema.String,
    headers: Schema.Record(Schema.String, Schema.String),
    body: Schema.NullOr(Schema.String),
  },
  Cancel: { id: Schema.String },
});

export type ToWorker = Schema.Schema.Type<typeof ToWorker>;

/** A request as the worker is sent it. */
export type Request = Schema.Schema.Type<typeof ToWorker.cases.Request>;

/**
 * What a worker answers with: a head, then the body in chunks as they arrive,
 * then an end; or a failure, such as OpenCode not running on its machine.
 */
export const FromWorker = Schema.TaggedUnion({
  Head: {
    id: Schema.String,
    status: Schema.Int,
    headers: Schema.Record(Schema.String, Schema.String),
  },
  Chunk: { id: Schema.String, data: Schema.String },
  End: { id: Schema.String },
  Failed: { id: Schema.String, message: Schema.String },
});

export type FromWorker = Schema.Schema.Type<typeof FromWorker>;

export const encodeToWorker = Schema.encodeEffect(
  Schema.fromJsonString(ToWorker),
);

export const decodeToWorker = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ToWorker),
);

export const encodeFromWorker = Schema.encodeEffect(
  Schema.fromJsonString(FromWorker),
);

export const decodeFromWorker = Schema.decodeUnknownEffect(
  Schema.fromJsonString(FromWorker),
);

/** OpenCode's background service isn't running or can't be read on a machine. */
export class OpenCodeUnavailable extends Schema.TaggedError<OpenCodeUnavailable>()(
  "OpenCodeUnavailable",
  { message: Schema.String },
) {}

/** OpenCode's registration of its background service. */
const Registration = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    password: Schema.optionalKey(Schema.String),
  }),
);

/**
 * A client for this machine's OpenCode service as it's registered now, read
 * each time as it moves to another port when it restarts. One listening on
 * every address is called on this machine's own. The password stays here, and
 * statuses aren't filtered, so a relay passes them on as they are.
 */
export const localOpenCode = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

  const stateHome = yield* Config.String("XDG_STATE_HOME").pipe(
    Config.withDefault(path.join(home, ".local", "state")),
  );

  const registrationFile = path.join(stateHome, "opencode", "service.json");

  if (
    !(yield* fs
      .exists(registrationFile)
      .pipe(Effect.orElseSucceed(() => false)))
  )
    return yield* new OpenCodeUnavailable({
      message: "OpenCode's service isn't running here",
    });

  const registration = yield* fs.readFileString(registrationFile).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Registration)),
    Effect.mapError(
      (cause) =>
        new OpenCodeUnavailable({
          message: `OpenCode's service registration can't be read: ${cause.message}`,
        }),
    ),
  );

  const url = new URL(registration.url);

  if (url.hostname === "0.0.0.0" || url.hostname === "[::]")
    url.hostname = "127.0.0.1";

  const base = url.href.replace(/\/$/, "");
  const { password } = registration;

  return http.pipe(
    HttpClient.mapRequest((request) => {
      const based = HttpClientRequest.prependUrl(request, base);

      return password === undefined
        ? based
        : HttpClientRequest.basicAuth(based, "opencode", password);
    }),
  );
});
