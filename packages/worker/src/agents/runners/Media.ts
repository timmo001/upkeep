/**
 * The pictures and videos a reply points at on this machine, copied to the
 * server so the chat can show them later, with the machine asleep or the file
 * cleaned up. When a turn ends (OpenCode says so, and every time its event
 * stream is joined again, for the sessions that stopped meanwhile) its replies
 * are read for `![alt](target)` and `[label](file://…)`, outside code. Each
 * file is checked, uploaded with the worker's token and recorded on its
 * message (`sessions.recordMedia`), one at a time and apart from the watcher's
 * pass. One that fails on the way is tried again, three times in all, then
 * left. An older server takes neither, and that's logged once.
 *
 * What may be copied is a security boundary, since a page an agent read can
 * talk it into naming any file: `readMedia` decides, and nothing of a file it
 * turns down leaves the machine.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- Effect's FileSystem can't open without following a link or blocking on a pipe */
import {
  maxAttachmentBytes,
  maxAttachmentsBytes,
  pictureTypes,
  RequestFile,
  requestFilesPath,
  secretExtensions,
  sniffBytes,
  sniffedType,
  videoTypes,
} from "@upkeep/api/files";
import { SessionId } from "@upkeep/api/ids";
import { authHeader, bearer } from "@upkeep/api/protocol";
import {
  maxMessageMedia,
  type RecordedMedia,
} from "@upkeep/api/sessions/Schema";
import { Service as SessionsService } from "@upkeep/api/sessions/Service";
import { OpenCode, type SessionError } from "@upkeep/opencode-client/Client";
import type * as Wire from "@upkeep/opencode-client/Schema";
import {
  Cause,
  Config,
  Duration,
  Effect,
  Layer,
  Option,
  Queue,
  Redacted,
  Result,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { Marked } from "marked";
import { constants } from "node:fs";
import { type FileHandle, open, readlink, realpath } from "node:fs/promises";
import * as Path from "node:path";
import { Identity } from "../../runtime/Hello.ts";
import { toTranscript } from "./Transcript.ts";

const tries = 3;

const retryAfter = Duration.seconds(15);

const uploadWithin = Duration.minutes(5);

const turnEnds = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const;

/** Folders that hold keys and settings, refused wherever under home they are. */
const closed: ReadonlySet<string> = new Set([
  ".ssh",
  ".gnupg",
  ".config",
  ".local",
]);

// A fold's own tags. The page reads what's between them as Markdown with or
// without a blank line, where CommonMark alone calls it raw HTML, so this goes
// with `foldOpening` in the dashboard's `markdown-blocks.ts`.
const foldTag =
  /^ {0,3}(?:<details(?:\s+open(?:="(?:open)?")?)?\s*>(?=[ \t]*(?:\n|<summary[\s>]|$))(?:\s*<summary\s*>[\s\S]*?(?:<\/summary\s*>|$))?|<\/details[ \t]*>)[ \t]*\n?/i;

const markdown = new Marked({
  extensions: [
    {
      name: "fold",
      level: "block",
      tokenizer: (source) => {
        const raw = foldTag.exec(source)?.[0];

        return raw === undefined ? undefined : { type: "fold", raw };
      },
    },
  ],
});

const linked = /\.(png|jpe?g|gif|webp|mp4|m4v|mov|webm)$/i;

const isFileUrl = (target: string) => /^file:\/\//i.test(target);

/** The file a target names; none for one on another host or that isn't a URL. */
const pathOf = (target: string): string | undefined => {
  try {
    if (!isFileUrl(target)) return decodeURIComponent(target);

    const url = new URL(target);

    return url.host === "" || url.host === "localhost"
      ? decodeURIComponent(url.pathname)
      : undefined;
  } catch {
    // A `%` that's part of the name
    return isFileUrl(target) ? undefined : target;
  }
};

/** The pictures and videos a reply's text points at on its machine, as it wrote them. */
export const targetsOf = (text: string): ReadonlyArray<string> => {
  const found = new Set<string>();

  void markdown.walkTokens(markdown.lexer(text), (token) => {
    if (token.type !== "image" && token.type !== "link") return;

    const href: string = token.href;

    const counts =
      token.type === "image"
        ? token.raw.startsWith("!") &&
          (isFileUrl(href) || (href.startsWith("/") && !href.startsWith("//")))
        : token.raw.startsWith("[") &&
          isFileUrl(href) &&
          linked.test(pathOf(href) ?? "");

    if (counts) found.add(href);
  });

  return [...found].slice(0, maxMessageMedia);
};

const isToolCall = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("tool"),
    name: Schema.Literals(["read", "write", "edit"]),
    state: Schema.Struct({
      status: Schema.Literal("completed"),
      input: Schema.Struct({
        path: Schema.optionalKey(Schema.String),
        filePath: Schema.optionalKey(Schema.String),
      }),
    }),
  }),
);

/**
 * The paths completed `read`, `write` and `edit` calls were given. Only their
 * input counts: any tool can print a path.
 */
export const givenPaths = (
  messages: ReadonlyArray<Wire.MessageInfo>,
  directory: string,
): ReadonlyArray<string> =>
  messages.flatMap((message) =>
    (message.content ?? []).flatMap((part) => {
      const call = isToolCall(part);

      if (Option.isNone(call)) return [];

      const { path, filePath } = call.value.state.input;
      const given = path ?? filePath;

      if (given === undefined) return [];

      if (Path.isAbsolute(given)) return [given];

      // Joining would read `..` differently from the filesystem
      return given.split("/").includes("..")
        ? []
        : [Path.join(directory, given)];
    }),
  );

/**
 * The finished replies of the turn that just ended, newest first: back to
 * `seen`, the newest one looked at before, or with none to the turn's start.
 */
export const turnOf = (
  messages: ReadonlyArray<Wire.MessageInfo>,
  seen: string | undefined,
): ReadonlyArray<Wire.MessageInfo> => {
  const marked = messages.some((message) => message.type === "idle");
  const boundary = marked ? "idle" : "user";
  const found: Array<Wire.MessageInfo> = [];

  for (const message of messages) {
    if (message.id === seen) break;

    if (seen === undefined && found.length > 0 && message.type === boundary)
      break;

    if (
      message.type === "assistant" &&
      (message.time.completed !== undefined || message.error !== undefined)
    )
      found.push(message);
  }

  return found;
};

export interface Rules<E> {
  /** The worker user's home folder. */
  readonly home: string;
  /** Folders every agent shares, where only files changed after the session was made count. */
  readonly scratch: ReadonlyArray<string>;
  /** The session's own folder. */
  readonly folder: string;
  /** When the session was made, in milliseconds. */
  readonly since: number;
  /** `givenPaths` of the whole session, asked only when no folder lets the file in. */
  readonly given: () => Effect.Effect<ReadonlySet<string>, E>;
}

export type Read =
  | {
      readonly status: "kept";
      readonly name: string;
      readonly mime: string;
      readonly bytes: Uint8Array;
    }
  | {
      readonly status: "refused" | "too-big" | "missing";
      readonly reason: string;
    };

const refused = (reason: string): Read => ({ status: "refused", reason });

const secret = (file: string) => {
  const name = Path.basename(file).trim().toLowerCase();

  return (
    /^\.env(rc)?(\.|$)/.test(name) ||
    secretExtensions.has(name.slice(name.lastIndexOf(".") + 1))
  );
};

const within = (folder: string, file: string) => {
  const rest = Path.relative(folder, file);

  return (
    rest !== "" && rest.split(Path.sep)[0] !== ".." && !Path.isAbsolute(rest)
  );
};

const isAbsent = Schema.is(
  Schema.Struct({ code: Schema.Literals(["ENOENT", "ENOTDIR"]) }),
);

const resolved = (file: string) =>
  Effect.tryPromise({
    try: () => realpath(file),
    catch: (error) => error,
  });

const readAt = async (handle: FileHandle, size: number) => {
  const bytes = Buffer.alloc(size);
  let at = 0;

  while (at < size) {
    const { bytesRead } = await handle.read(bytes, at, size - at, at);

    if (bytesRead === 0) break;

    at += bytesRead;
  }

  return bytes.subarray(0, at);
};

const shown = (head: Uint8Array) => {
  const mime = sniffedType(head);

  return mime !== undefined && (pictureTypes.has(mime) || videoTypes.has(mime))
    ? mime
    : undefined;
};

/**
 * The file a target names, when it may leave the machine: an absolute path
 * that, with every link resolved, is in the session's folder, in a shared
 * scratch folder and newer than the session, or was given to one of its file
 * tools, and never in a keys or settings folder. It's opened once, and every
 * check after that and the bytes themselves are of that open file, which must
 * be a picture or video of the worker's own, with no other name (a hard link
 * could be to a file from anywhere), no larger than `room`.
 */
export const readMedia = Effect.fnUntraced(function* <E>(
  target: string,
  rules: Rules<E>,
  room: number,
) {
  const named = pathOf(target);

  if (named === undefined || !Path.isAbsolute(named) || named.includes("\0"))
    return refused("not an absolute path on this machine");

  if (secret(named)) return refused("a secret's name");

  if (!Path.isAbsolute(rules.home)) return refused("no home folder");

  const found = yield* resolved(named).pipe(Effect.result);

  if (Result.isFailure(found))
    return isAbsent(found.failure)
      ? ({ status: "missing", reason: "no such file" } satisfies Read)
      : refused("can't be resolved");

  const file = found.success;

  if (secret(file)) return refused("a secret's name");

  const real = (folder: string) =>
    resolved(folder).pipe(Effect.orElseSucceed(() => folder));

  const home = yield* real(rules.home);

  if (
    within(home, file) &&
    Path.relative(home, file)
      .split(Path.sep)
      .some((part) => closed.has(part.toLowerCase()))
  )
    return refused("a keys or settings folder");

  // Never the whole disk or home, whatever a folder resolves to
  const holds = (folder: string) =>
    Path.isAbsolute(folder) &&
    folder !== home &&
    !within(folder, home) &&
    within(folder, file);

  const own = holds(yield* real(rules.folder));
  const shared = (yield* Effect.forEach(rules.scratch, real)).some(holds);
  let given: ReadonlySet<string> | undefined;

  if (!own && !shared) {
    given = yield* rules.given();

    if (!given.has(file)) return refused("outside the session's folders");
  }

  return yield* Effect.acquireUseRelease(
    Effect.tryPromise(() =>
      open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ),
    ),
    (handle) =>
      Effect.gen(function* () {
        // What was opened is what was resolved, not one swapped in since
        const opened = yield* Effect.tryPromise(() =>
          readlink(`/proc/self/fd/${handle.fd}`),
        );

        if (opened !== file) return refused("changed while it was checked");

        const stat = yield* Effect.tryPromise(() => handle.stat());

        if (!stat.isFile()) return refused("not a file");

        if (stat.nlink > 1) return refused("a hard-linked file");

        if (stat.uid !== process.getuid?.())
          return refused("another user's file");

        if (!own && given === undefined && stat.mtimeMs < rules.since) {
          if (!(yield* rules.given()).has(file))
            return refused("older than the session");
        }

        if (stat.size > Math.min(maxAttachmentBytes, room))
          return {
            status: "too-big",
            reason: "over the size cap",
          } satisfies Read;

        const head = yield* Effect.tryPromise(() =>
          readAt(handle, Math.min(stat.size, sniffBytes)),
        );

        if (shown(head) === undefined) return refused("not a picture or video");

        const bytes = yield* Effect.tryPromise(() => readAt(handle, stat.size));

        // Judged again on the very bytes that are sent
        const mime = shown(bytes.subarray(0, sniffBytes));

        return mime === undefined
          ? refused("not a picture or video")
          : ({
              status: "kept",
              name: Path.basename(file),
              mime,
              bytes,
            } satisfies Read);
      }),
    (handle) => Effect.promise(() => handle.close()),
    // Only the file's own failures: one asking for the calls is worth retrying
  ).pipe(
    Effect.catchIf(Cause.isUnknownError, () =>
      Effect.succeed(refused("can't be read")),
    ),
  );
});

/** One reply's targets still to be sent. */
interface Job {
  readonly session: string;
  readonly message: string;
  readonly directory: string;
  readonly since: number;
  /** What's been kept of the message so far. */
  readonly bytes: number;
  readonly waiting: ReadonlyArray<{
    readonly path: string;
    readonly tries: number;
  }>;
}

export interface Options {
  readonly server: string;
  readonly token: Redacted.Redacted;
}

const decodeSession = Schema.decodeUnknownSync(SessionId);

const ofSession = Schema.decodeUnknownOption(
  Schema.Struct({ sessionID: Schema.String }),
);

const make = Effect.fnUntraced(function* (options: Options) {
  const oc = yield* OpenCode;
  const sessions = yield* SessionsService;
  const identity = yield* Identity;
  const http = yield* HttpClient.HttpClient;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));
  const scratch = ["/tmp/opencode", Path.join(home, ".cache/agent-scratch")];
  const queue = yield* Queue.unbounded<Job>();
  // The newest reply looked at in each session
  const seen = new Map<string, string>();
  let toldOld = false;

  const tooOld = Effect.suspend(() => {
    if (toldOld) return Effect.void;

    toldOld = true;

    return Effect.logWarning(
      "The server is older than this worker, so replies' pictures aren't kept",
    );
  });

  /** The paths given to the session's file tools, over its whole transcript. */
  const given = Effect.fnUntraced(function* (
    session: string,
    directory: string,
  ) {
    const paths = new Set<string>();
    let cursor: string | undefined;

    do {
      const page = yield* oc.messages(session, {
        limit: 200,
        order: "desc",
        cursor,
      });

      for (const path of givenPaths(page.messages, directory)) paths.add(path);

      cursor = page.messages.length === 0 ? undefined : page.next;
    } while (cursor !== undefined);

    return paths;
  });

  /** The server's file for these bytes; none from a server too old to take them. */
  const upload = (name: string, mime: string, bytes: Uint8Array) =>
    Effect.gen(function* () {
      const url = new URL(requestFilesPath, options.server);

      url.searchParams.set("name", name);

      const response = yield* http.execute(
        HttpClientRequest.post(url.toString()).pipe(
          HttpClientRequest.setHeader(
            authHeader,
            bearer(Redacted.value(options.token)),
          ),
          HttpClientRequest.bodyUint8Array(bytes, mime),
        ),
      );

      if (response.status === 403) return { status: "old" } as const;

      if (response.status === 413) return { status: "too-big" } as const;

      const { id } = yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(RequestFile)),
      );

      return { status: "kept", id } as const;
    }).pipe(Effect.timeout(uploadWithin), Effect.option);

  const send = Effect.fnUntraced(function* (job: Job) {
    let calls: ReadonlySet<string> | undefined;

    const rules: Rules<SessionError> = {
      home,
      scratch,
      folder: job.directory,
      since: job.since,
      given: () =>
        calls === undefined
          ? given(job.session, job.directory).pipe(
              Effect.tap((paths) => Effect.sync(() => (calls = paths))),
            )
          : Effect.succeed(calls),
    };

    const done: Array<{ item: Job["waiting"][number]; media: RecordedMedia }> =
      [];

    const failed: Array<Job["waiting"][number]> = [];
    let bytes = job.bytes;

    for (const item of job.waiting) {
      const { path } = item;

      const checked = yield* readMedia(
        path,
        rules,
        maxAttachmentsBytes - bytes,
      ).pipe(Effect.option);

      if (Option.isNone(checked)) {
        failed.push(item);
        continue;
      }

      const read = checked.value;

      if (read.status !== "kept") {
        yield* Effect.logInfo(`Not keeping ${path}: ${read.reason}`);
        done.push({ item, media: { path, status: read.status } });
        continue;
      }

      const sent = yield* upload(read.name, read.mime, read.bytes);

      if (Option.isNone(sent)) {
        failed.push(item);
        continue;
      }

      if (sent.value.status === "old") return yield* tooOld;

      if (sent.value.status === "kept") {
        bytes += read.bytes.length;
        done.push({
          item,
          media: { path, status: "kept", file: sent.value.id },
        });
      } else done.push({ item, media: { path, status: sent.value.status } });
    }

    if (done.length > 0) {
      const recorded = yield* sessions
        .recordMedia({
          session: decodeSession(job.session),
          message: job.message,
          media: done.map(({ media }) => media),
        })
        .pipe(
          Effect.as(true),
          Effect.timeout("30 seconds"),
          Effect.catchTag("SessionNotFound", () => Effect.succeed(true)),
          Effect.catchCause((cause) =>
            Cause.pretty(cause).includes("Unknown request tag")
              ? tooOld.pipe(Effect.as(true))
              : Effect.succeed(false),
          ),
        );

      if (!recorded) {
        failed.push(...done.map(({ item }) => item));
        bytes = job.bytes;
      }
    }

    const waiting = failed.flatMap(({ path, tries: tried }) =>
      tried + 1 < tries ? [{ path, tries: tried + 1 }] : [],
    );

    for (const { path, tries: tried } of failed)
      if (tried + 1 >= tries)
        yield* Effect.logWarning(
          `Couldn't send ${path} in ${tries} tries, so it isn't kept`,
        );

    if (waiting.length > 0)
      yield* Queue.offer(queue, { ...job, bytes, waiting }).pipe(
        Effect.delay(retryAfter),
        Effect.forkScoped,
      );
  });

  /** Queues what the replies of the session's last turn point at, if the server knows it as this machine's. */
  const look = Effect.fnUntraced(function* (session: string) {
    const known = yield* sessions
      .get({ session: decodeSession(session) })
      .pipe(
        Effect.catchTag("SessionNotFound", () => Effect.succeed(undefined)),
      );

    if (known?.machine !== identity.machine) return;

    const page = yield* oc.messages(session, { limit: 100, order: "desc" });
    const turn = turnOf(page.messages, seen.get(session));

    if (turn[0] === undefined) return;

    const { location, time } = yield* oc.get(session);

    seen.set(session, turn[0].id);

    for (const message of turn.toReversed()) {
      const reply = toTranscript(message);
      const targets = Option.isSome(reply) ? targetsOf(reply.value.text) : [];

      if (targets.length > 0)
        yield* Queue.offer(queue, {
          session,
          message: message.id,
          directory: location.directory,
          since: time.created,
          bytes: 0,
          waiting: targets.map((path) => ({ path, tries: 0 })),
        });
    }
  });

  const run = Effect.forever(
    Queue.take(queue).pipe(
      Effect.flatMap(send),
      Effect.catchCause((cause) =>
        Effect.logWarning("Couldn't keep a reply's pictures", cause),
      ),
    ),
  );

  /** This machine's sessions that aren't mid-turn, whose end may have gone unheard. */
  const stopped = Effect.gen(function* () {
    const active = new Set(yield* oc.active());

    const live = yield* sessions.list({
      machine: identity.machine,
      states: ["running", "waiting", "idle"],
    });

    return live.flatMap(({ id }) => (active.has(id) ? [] : [id]));
  }).pipe(Effect.orElseSucceed(() => []));

  const listen = Stream.merge(
    oc.events(undefined, turnEnds).pipe(
      Stream.map((event) => ofSession(event.data)),
      Stream.flatMap((data) =>
        Option.isSome(data)
          ? Stream.succeed<string>(data.value.sessionID)
          : Stream.empty,
      ),
    ),
    Stream.fromIterableEffect(stopped),
  ).pipe(
    Stream.runForEach((session) =>
      look(session).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`Couldn't read ${session}'s last replies`, cause),
        ),
      ),
    ),
    Effect.catchCause(() => Effect.void),
    Effect.andThen(Effect.sleep("5 seconds")),
    Effect.forever,
  );

  return { run, listen };
});

/** Replies' pictures and videos sent to the server for as long as the layer lives. */
export const layer = (options: Options) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const media = yield* make(options);

      yield* Effect.forkScoped(media.run);
      yield* Effect.forkScoped(media.listen);
    }),
  );
