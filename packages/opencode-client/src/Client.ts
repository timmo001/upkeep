/**
 * The one client for a machine's OpenCode service, over Effect's `HttpClient`
 * (so Tear's HTTP stand-in answers it): basic auth from the registration's
 * password, which is read again whenever a call can't reach the service so a
 * restarted one is found. Ids in paths are URI-encoded. Failures are typed:
 * `OpenCodeUnavailable` (no registration, refused connection), `SessionGone`
 * (a 404 on a session's path) and `OpenCodeRejected` (any other 4xx or 5xx,
 * or a body missing a required field). Unknown fields are ignored.
 */
import { SessionId } from "@upkeep/api/ids";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
  Stream,
} from "effect";
import { Sse } from "effect/encoding";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import {
  OpenCodeRejected,
  OpenCodeUnavailable,
  SessionGone,
} from "./Errors.ts";
import * as Registration from "./Registration.ts";
import * as Wire from "./Schema.ts";

export type CallError = OpenCodeUnavailable | OpenCodeRejected;

export type SessionError = CallError | SessionGone;

export interface CreateInput {
  readonly title: string;
  readonly directory: string;
  readonly model: { readonly providerID: string; readonly modelID: string };
  readonly variant?: string | undefined;
  readonly metadata: Schema.Json;
  readonly permission?: Schema.Json | undefined;
}

export interface UpdateInput {
  readonly title?: string | undefined;
  readonly archived?: boolean | undefined;
  readonly metadata?: Schema.Json | undefined;
}

export interface ListInput {
  /** Archived sessions instead of the live ones; live ones by default. */
  readonly archived?: boolean | undefined;
  /** Only the newest 100: there can be thousands archived, at a second or so a page. */
  readonly newest?: boolean | undefined;
}

/** A file that goes with a prompt: where OpenCode reads it, and the name it shows. */
export interface PromptFile {
  readonly uri: string;
  readonly name: string;
}

export interface MessagesInput {
  readonly limit?: number | undefined;
  readonly order?: "asc" | "desc" | undefined;
  readonly cursor?: string | undefined;
}

export interface MessagePage {
  readonly messages: ReadonlyArray<Wire.MessageInfo>;
  /** The cursor for the next page, when there is one. */
  readonly next?: string | undefined;
}

export type PermissionReply = "once" | "always" | "reject";

export interface PromptOptions {
  /** The message's id, starting `msg_`; OpenCode makes one without it. */
  readonly id?: string | undefined;
  /** Ids of the skills that go with it. */
  readonly skills?: ReadonlyArray<string> | undefined;
}

export interface CommandInput {
  readonly name: string;
  /** The command's arguments, "" for none. */
  readonly text: string;
  readonly files?: ReadonlyArray<PromptFile> | undefined;
  readonly skills?: ReadonlyArray<string> | undefined;
}

/** A message's files and skills, as a prompt and a command both take them. */
const carried = (
  files: ReadonlyArray<PromptFile> = [],
  skills: ReadonlyArray<string> = [],
) => ({
  ...(files.length > 0 && {
    files: files.map(({ uri, name }) => ({ uri, name })),
  }),
  ...(skills.length > 0 && { skills: skills.map((id) => ({ id })) }),
});

/** The query that scopes a list to a folder. */
const at = (directory: string) =>
  new URLSearchParams({ "location[directory]": directory }).toString();

/** A session's path, with its id escaped, and any further segments escaped too. */
export const sessionPath = (session: string, ...tail: ReadonlyArray<string>) =>
  ["/api/session", session, ...tail]
    .map((part, index) => (index === 0 ? part : encodeURIComponent(part)))
    .join("/");

const firstChars = 300;

/** For a request that answers only when it's done: Bun's fetch drops one that's been silent for 5 minutes, unless told not to. */
const noIdleTimeout: globalThis.RequestInit & { readonly timeout: false } = {
  timeout: false,
};

const toUnavailable = (error: { readonly message: string }) =>
  new OpenCodeUnavailable({ message: error.message });

export class OpenCode extends Context.Service<
  OpenCode,
  {
    readonly create: (
      input: CreateInput,
    ) => Effect.Effect<Wire.SessionInfo, CallError>;
    readonly get: (
      session: string,
    ) => Effect.Effect<Wire.SessionInfo, SessionError>;
    /** Every session that isn't archived, or with `archived`, the archived ones. */
    readonly list: (
      options?: ListInput,
    ) => Effect.Effect<ReadonlyArray<Wire.SessionInfo>, CallError>;
    /** The ids of the sessions running a turn now. */
    readonly active: () => Effect.Effect<ReadonlyArray<string>, CallError>;
    /**
     * Returns when queued, not when the turn ends. The files go with the
     * prompt, each a `file:` or `data:` URI, and the skills with it. Sending
     * the same `id` again adds nothing: OpenCode answers with the message it
     * already has.
     */
    readonly prompt: (
      session: string,
      text: string,
      files?: ReadonlyArray<PromptFile>,
      options?: PromptOptions,
    ) => Effect.Effect<void, SessionError>;
    /** Runs a slash command. Returns when it has queued what it makes, if anything. */
    readonly command: (
      session: string,
      input: CommandInput,
    ) => Effect.Effect<void, SessionError>;
    /** What waits in the session's inbox, not yet delivered to its agent, oldest first. */
    readonly inbox: (
      session: string,
    ) => Effect.Effect<(typeof Wire.Inbox.Type)["data"], SessionError>;
    /** The slash commands a folder offers. A folder OpenCode hasn't booted yet can answer none. */
    readonly commands: (
      directory: string,
    ) => Effect.Effect<Wire.Commands["data"], CallError>;
    /** The skills a folder offers, whether or not an agent may use them. */
    readonly skills: (
      directory: string,
    ) => Effect.Effect<Wire.Skills["data"], CallError>;
    /** A folder's agents, the default one first. */
    readonly agents: (
      directory: string,
    ) => Effect.Effect<Wire.Agents["data"], CallError>;
    /** The folders outside this one that its agents can be pointed at. */
    readonly references: (
      directory: string,
    ) => Effect.Effect<Wire.References["data"], CallError>;
    /** What the folder's config is read from, later entries over earlier ones. */
    readonly config: (
      directory: string,
    ) => Effect.Effect<Wire.Config, CallError>;
    /** The folders the service has loaded, each of which it rebuilds on a reload. */
    readonly loaded: () => Effect.Effect<ReadonlyArray<string>, CallError>;
    /** Lets go of a loaded folder; it loads again when next used. */
    readonly unload: (directory: string) => Effect.Effect<void, CallError>;
    /** The shell commands running in one folder; no other folder's are listed. */
    readonly shells: (
      directory: string,
    ) => Effect.Effect<Wire.Shells["data"], CallError>;
    /**
     * Ends a command and every process in its group, which wakes its session.
     * Without the command's own folder it answers and ends nothing.
     */
    readonly removeShell: (
      directory: string,
      shell: string,
    ) => Effect.Effect<void, CallError>;
    /** Returns once the session is idle. */
    readonly wait: (session: string) => Effect.Effect<void, SessionError>;
    readonly messages: (
      session: string,
      input?: MessagesInput,
    ) => Effect.Effect<MessagePage, SessionError>;
    /** One message of the session, by its id. */
    readonly message: (
      session: string,
      message: string,
    ) => Effect.Effect<Wire.MessageInfo, SessionError>;
    /** The text parts of the newest assistant message, joined with newlines, or "". */
    readonly lastAssistantText: (
      session: string,
    ) => Effect.Effect<string, SessionError>;
    readonly permissions: (
      session: string,
    ) => Effect.Effect<ReadonlyArray<Wire.PermissionRequest>, SessionError>;
    readonly forms: (
      session: string,
    ) => Effect.Effect<ReadonlyArray<Wire.FormInfo>, SessionError>;
    readonly replyPermission: (
      session: string,
      permission: string,
      reply: PermissionReply,
    ) => Effect.Effect<void, SessionError>;
    /** The share of its context window the session has used, 0 to 100, or none while the service doesn't know the window. */
    readonly contextPct: (
      session: string,
    ) => Effect.Effect<number | undefined, SessionError>;
    readonly interrupt: (session: string) => Effect.Effect<void, SessionError>;
    readonly update: (
      session: string,
      input: UpdateInput,
    ) => Effect.Effect<void, SessionError>;
    readonly compact: (session: string) => Effect.Effect<void, SessionError>;
    /** A session's subagents, archived or not. */
    readonly children: (
      session: string,
    ) => Effect.Effect<ReadonlyArray<Wire.SessionInfo>, CallError>;
    /** The session whole, as another machine's OpenCode imports it. */
    readonly exportSession: (
      session: string,
    ) => Effect.Effect<Wire.Transcript, SessionError>;
    /** Imports a session to work in `directory`; `exists` when OpenCode has it already, archived or not. */
    readonly importSession: (
      transcript: Wire.Transcript,
      directory: string,
    ) => Effect.Effect<"imported" | "exists", CallError>;
    /** A message the agent reads as the person's, starting a turn when `resume`. */
    readonly handoff: (
      session: string,
      text: string,
      resume: boolean,
    ) => Effect.Effect<void, SessionError>;
    /**
     * A notice from Upkeep, which the chat shows as one and never as the
     * person's. Without `resume` it waits in the inbox for the next turn.
     */
    readonly notice: (
      session: string,
      text: string,
      resume: boolean,
    ) => Effect.Effect<void, SessionError>;
    /** Deletes the session; there's no undoing it. */
    readonly remove: (session: string) => Effect.Effect<void, SessionError>;
    /** The chat models the service serves, as `provider/model`. */
    readonly models: () => Effect.Effect<ReadonlyArray<string>, CallError>;
    /** The models the service serves with their names and variants, the disabled ones left out. */
    readonly catalog: () => Effect.Effect<
      ReadonlyArray<Wire.ModelEntry>,
      CallError
    >;
    /** The providers the service knows, by id with their names. */
    readonly providers: () => Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly name?: string | undefined;
      }>,
      CallError
    >;
    /** Changes the model the session uses, from its next model call on. */
    readonly setModel: (
      session: string,
      model: {
        readonly providerID: string;
        readonly id: string;
        readonly variant?: string | undefined;
      },
    ) => Effect.Effect<void, SessionError>;
    /**
     * The service's event stream for one session, or for every session when
     * `session` is undefined, limited to the event `types` given when there
     * are any. The first element, `connected`, says the stream is open, so a
     * caller can read what it missed before it. It ends when the connection
     * does.
     */
    readonly events: (
      session: string | undefined,
      types?: ReadonlyArray<string>,
    ) => Stream.Stream<Wire.Event, CallError>;
  }
>()("@upkeep/opencode-client/Client/OpenCode") {
  static readonly layer = Layer.effect(
    OpenCode,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cached = yield* Ref.make(Option.none<Registration.Registration>());

      const reading = yield* Registration.Source;

      const read = reading.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );

      const registration: Effect.Effect<
        Registration.Registration,
        OpenCodeUnavailable
      > = Effect.gen(function* () {
        const found = yield* Ref.get(cached);

        if (Option.isSome(found)) return found.value;

        const fresh = yield* read;

        yield* Ref.set(cached, Option.some(fresh));

        return fresh;
      });

      const forget = Ref.set(cached, Option.none());

      type Method = "GET" | "POST" | "PATCH" | "DELETE";

      const open = (
        method: Method,
        target: string,
        body: Schema.Json | undefined,
      ): Effect.Effect<
        HttpClientResponse.HttpClientResponse,
        OpenCodeUnavailable
      > =>
        Effect.gen(function* () {
          const current = yield* registration;
          const base = yield* Registration.baseOf(current);

          const request = HttpClientRequest.make(method)(
            `${base}${target}`,
          ).pipe(
            HttpClientRequest.basicAuth("opencode", current.password),
            HttpClientRequest.acceptJson,
          );

          return yield* http
            .execute(
              body === undefined
                ? request
                : HttpClientRequest.bodyJsonUnsafe(request, body),
            )
            .pipe(Effect.mapError(toUnavailable));
        });

      /**
       * The response, read again from the registration once when the service
       * couldn't be reached or refused the password, since a restarted service
       * may be back on the same port with a new one. With `once`, a call the
       * service may already have carried out isn't sent again; a 401 still is,
       * since that one was refused.
       */
      const connect = (
        method: Method,
        target: string,
        body: Schema.Json | undefined,
        once = false,
      ): Effect.Effect<
        HttpClientResponse.HttpClientResponse,
        OpenCodeUnavailable
      > => {
        const again = forget.pipe(Effect.andThen(open(method, target, body)));

        return open(method, target, body).pipe(
          Effect.flatMap((response) =>
            response.status === 401 ? again : Effect.succeed(response),
          ),
          Effect.catchTag("OpenCodeUnavailable", (error) =>
            once ? Effect.andThen(forget, Effect.fail(error)) : again,
          ),
        );
      };

      const refused = (
        response: HttpClientResponse.HttpClientResponse,
        session: string | undefined,
      ): Effect.Effect<never, SessionError> =>
        response.text.pipe(
          Effect.orElseSucceed(() => ""),
          Effect.flatMap((text): Effect.Effect<never, SessionError> =>
            response.status === 404 && session !== undefined
              ? Effect.fail(new SessionGone({ session: toSession(session) }))
              : Effect.fail(
                  new OpenCodeRejected({
                    status: response.status,
                    message: text.slice(0, firstChars),
                  }),
                ),
          ),
        );

      interface Options {
        readonly body?: Schema.Json | undefined;
        readonly session?: string | undefined;
        readonly once?: boolean;
      }

      const send = (
        method: Method,
        target: string,
        options: Options = {},
      ): Effect.Effect<HttpClientResponse.HttpClientResponse, SessionError> =>
        Effect.flatMap(
          connect(method, target, options.body, options.once),
          (response) =>
            response.status >= 200 && response.status < 300
              ? Effect.succeed(response)
              : refused(response, options.session),
        );

      const decoded = <T>(
        schema: Schema.Decoder<T>,
        method: Method,
        target: string,
        options: Options = {},
      ): Effect.Effect<T, SessionError> =>
        send(method, target, options).pipe(
          Effect.flatMap((response) =>
            response.json.pipe(
              Effect.mapError(toUnavailable),
              Effect.flatMap((json) =>
                Schema.decodeUnknownEffect(schema)(json).pipe(
                  Effect.mapError(
                    (error) =>
                      new OpenCodeRejected({
                        status: response.status,
                        message:
                          `The answer to ${target} can't be read: ${error.message.split("\n")[0] ?? ""}`.slice(
                            0,
                            firstChars,
                          ),
                      }),
                  ),
                ),
              ),
            ),
          ),
        );

      const done = (
        effect: Effect.Effect<unknown, SessionError>,
      ): Effect.Effect<void, SessionError> => Effect.asVoid(effect);

      /** A call with no session in its path never finds one gone. */
      const plain = <A>(
        effect: Effect.Effect<A, SessionError>,
      ): Effect.Effect<A, CallError> =>
        Effect.catchTag(effect, "SessionGone", (gone) =>
          Effect.fail(
            new OpenCodeRejected({
              status: 404,
              message: `No session ${gone.session}`,
            }),
          ),
        );

      const pages = Effect.fnUntraced(function* (
        first: URLSearchParams,
        most = 100,
      ): Effect.fn.Return<ReadonlyArray<Wire.SessionInfo>, SessionError> {
        const found: Array<Wire.SessionInfo> = [];
        let cursor: string | undefined;

        for (let count = 0; count < most; count++) {
          // The cursor carries the filters and the order of the first page.
          const query =
            cursor === undefined
              ? first
              : new URLSearchParams({ cursor, limit: "100" });

          const page = yield* decoded(
            Wire.Page,
            "GET",
            `/api/session?${query.toString()}`,
          );

          found.push(...page.data);

          cursor = page.cursor?.next ?? undefined;

          if (cursor === undefined || page.data.length === 0) break;
        }

        return found;
      });

      const list = (options: ListInput = {}) =>
        pages(
          new URLSearchParams({
            archived: String(options.archived ?? false),
            order: "desc",
            limit: "100",
          }),
          options.newest === true ? 1 : undefined,
        );

      const messages = (session: string, input: MessagesInput = {}) => {
        const query = new URLSearchParams({
          limit: String(input.limit ?? 50),
        });

        // A cursor carries its own order, and the service refuses both.
        if (input.cursor === undefined)
          query.set("order", input.order ?? "desc");
        else query.set("cursor", input.cursor);

        return decoded(
          Wire.Messages,
          "GET",
          `${sessionPath(session, "message")}?${query.toString()}`,
          { session },
        ).pipe(
          Effect.map((page): MessagePage => ({
            messages: page.data,
            next: page.cursor?.next ?? undefined,
          })),
        );
      };

      const events = (
        session: string | undefined,
        types: ReadonlyArray<string> = [],
      ): Stream.Stream<Wire.Event, CallError> =>
        Stream.unwrap(
          connect(
            "GET",
            types.length === 0
              ? "/api/event"
              : `/api/event?${new URLSearchParams(types.map((type) => ["types", type])).toString()}`,
            undefined,
          ).pipe(
            Effect.flatMap((response) =>
              response.status >= 200 && response.status < 300
                ? Effect.succeed(response)
                : plain(refused(response, undefined)),
            ),
            Effect.map((response): Stream.Stream<Wire.Event, CallError> =>
              Stream.concat(
                Stream.succeed(connected),
                response.stream.pipe(
                  Stream.mapError(toUnavailable),
                  Stream.decodeText(),
                  Stream.pipeThroughChannel(Sse.decode()),
                  Stream.mapError((error): CallError =>
                    error instanceof OpenCodeUnavailable
                      ? error
                      : new OpenCodeUnavailable({
                          message: `The event stream broke: ${error._tag}`,
                        }),
                  ),
                  Stream.flatMap((event) =>
                    Option.match(eventOf(event.data, session), {
                      onNone: () => Stream.empty,
                      onSome: Stream.succeed,
                    }),
                  ),
                ),
              ),
            ),
          ),
        );

      return OpenCode.of({
        create: (input) =>
          plain(
            decoded(Wire.One, "POST", "/api/session", {
              body: {
                title: input.title,
                model: {
                  id: input.model.modelID,
                  providerID: input.model.providerID,
                  ...(input.variant !== undefined && {
                    variant: input.variant,
                  }),
                },
                location: { directory: input.directory },
                metadata: input.metadata,
                ...(input.permission !== undefined && {
                  permissions: input.permission,
                }),
              },
            }),
          ).pipe(Effect.map((one) => one.data)),
        get: (session) =>
          decoded(Wire.One, "GET", sessionPath(session), { session }).pipe(
            Effect.map((one) => one.data),
          ),
        list: (options) => plain(list(options)),
        active: () =>
          plain(decoded(Wire.Active, "GET", "/api/session/active")).pipe(
            Effect.map((active) => Object.keys(active.data)),
          ),
        prompt: (session, text, files, options) =>
          done(
            send("POST", sessionPath(session, "prompt"), {
              session,
              // Without an id, a second send would be a second message
              once: options?.id === undefined,
              body: {
                ...(options?.id !== undefined && { id: options.id }),
                text,
                ...carried(files, options?.skills),
              },
            }),
          ),
        command: (session, input) =>
          done(
            // An unknown command is a 404 as well, so only OpenCode naming the session means it is gone
            send("POST", sessionPath(session, "command"), {
              // Nothing tells two sends of a command apart
              once: true,
              body: {
                name: input.name,
                text: input.text,
                ...carried(input.files, input.skills),
              },
            }).pipe(
              Effect.catchTag("OpenCodeRejected", (rejected) =>
                Effect.fail(
                  Option.match(decodeRefusal(rejected.message), {
                    onNone: () => rejected,
                    onSome: ({ _tag, message }) =>
                      _tag === "SessionNotFoundError"
                        ? new SessionGone({ session: toSession(session) })
                        : new OpenCodeRejected({
                            status: rejected.status,
                            message,
                          }),
                  }),
                ),
              ),
            ),
          ),
        inbox: (session) =>
          decoded(Wire.Inbox, "GET", sessionPath(session, "inbox"), {
            session,
          }).pipe(Effect.map((found) => found.data)),
        commands: (directory) =>
          plain(
            decoded(Wire.Commands, "GET", `/api/command?${at(directory)}`),
          ).pipe(Effect.map((found) => found.data)),
        skills: (directory) =>
          plain(
            decoded(Wire.Skills, "GET", `/api/skill?${at(directory)}`),
          ).pipe(Effect.map((found) => found.data)),
        agents: (directory) =>
          plain(
            decoded(Wire.Agents, "GET", `/api/agent?${at(directory)}`),
          ).pipe(Effect.map((found) => found.data)),
        references: (directory) =>
          plain(
            decoded(Wire.References, "GET", `/api/reference?${at(directory)}`),
          ).pipe(Effect.map((found) => found.data)),
        config: (directory) =>
          plain(decoded(Wire.Config, "GET", `/api/config?${at(directory)}`)),
        loaded: () =>
          plain(decoded(Wire.Locations, "GET", "/api/debug/location")).pipe(
            Effect.map((all) => all.map((each) => each.directory)),
          ),
        // The folder goes in the query: in a body it answers 204 and unloads nothing
        unload: (directory) =>
          plain(done(send("DELETE", `/api/debug/location?${at(directory)}`))),
        shells: (directory) =>
          plain(
            decoded(Wire.Shells, "GET", `/api/shell?${at(directory)}`),
          ).pipe(Effect.map((found) => found.data)),
        removeShell: (directory, shell) =>
          plain(
            done(
              send(
                "DELETE",
                `/api/shell/${encodeURIComponent(shell)}?${at(directory)}`,
              ),
            ),
          ),
        wait: (session) =>
          done(
            send(
              "POST",
              `/api/experimental/session/${encodeURIComponent(session)}/wait`,
              {
                session,
              },
            ),
          ).pipe(
            Effect.provideService(FetchHttpClient.RequestInit, noIdleTimeout),
          ),
        messages,
        message: (session, message) =>
          decoded(
            Wire.Message,
            "GET",
            sessionPath(session, "message", message),
            { session },
          ).pipe(Effect.map((found) => found.data)),
        lastAssistantText: (session) =>
          messages(session, { order: "desc", limit: 20 }).pipe(
            Effect.map((page) => {
              const newest = page.messages.find(
                (message) => message.type === "assistant",
              );

              return newest === undefined ? "" : textOfParts(newest.content);
            }),
          ),
        permissions: (session) =>
          decoded(Wire.Permissions, "GET", sessionPath(session, "permission"), {
            session,
          }).pipe(Effect.map((found) => found.data)),
        forms: (session) =>
          decoded(Wire.Forms, "GET", sessionPath(session, "form"), {
            session,
          }).pipe(Effect.map((found) => found.data)),
        replyPermission: (session, permission, reply) =>
          done(
            send(
              "POST",
              sessionPath(session, "permission", permission, "reply"),
              { session, body: { decision: reply } },
            ),
          ),
        contextPct: (session) =>
          decoded(
            Wire.Usage,
            "GET",
            `/api/experimental/session/${encodeURIComponent(session)}/context/usage`,
            { session },
          ).pipe(
            Effect.map(({ data: { window } }) =>
              window === undefined || window === null || window.limit <= 0
                ? undefined
                : Math.min(
                    100,
                    Math.max(
                      0,
                      Math.round((window.measured / window.limit) * 100),
                    ),
                  ),
            ),
          ),
        interrupt: (session) =>
          done(send("POST", sessionPath(session, "interrupt"), { session })),
        update: (session, input) =>
          done(
            send("PATCH", sessionPath(session), {
              session,
              body: {
                ...(input.title !== undefined && { title: input.title }),
                ...(input.archived !== undefined && {
                  archived: input.archived,
                }),
                ...(input.metadata !== undefined && {
                  metadata: input.metadata,
                }),
              },
            }),
          ),
        compact: (session) =>
          done(
            send("POST", sessionPath(session, "compact"), {
              session,
              body: {},
            }),
          ),
        catalog: () =>
          plain(decoded(Wire.Models, "GET", "/api/model")).pipe(
            Effect.map((found) =>
              found.data.filter((model) => model.enabled !== false),
            ),
          ),
        models: () =>
          plain(decoded(Wire.Models, "GET", "/api/model")).pipe(
            Effect.map((found) =>
              found.data
                .filter((model) => model.enabled !== false)
                .map((model) => `${model.providerID}/${model.modelID}`),
            ),
          ),
        providers: () =>
          plain(decoded(Wire.Providers, "GET", "/api/provider")).pipe(
            Effect.map((found) => found.data),
          ),
        setModel: (session, model) =>
          done(
            send("POST", sessionPath(session, "model"), {
              session,
              body: {
                model: {
                  providerID: model.providerID,
                  id: model.id,
                  ...(model.variant !== undefined && {
                    variant: model.variant,
                  }),
                },
              },
            }),
          ),
        children: (session) =>
          plain(
            pages(new URLSearchParams({ parentID: session, limit: "100" })),
          ),
        exportSession: (session) =>
          decoded(
            Wire.Exported,
            "GET",
            `/api/experimental/session/${encodeURIComponent(session)}/export`,
            { session },
          ).pipe(Effect.map((exported) => exported.data)),
        importSession: (transcript, directory) =>
          connect("POST", "/api/experimental/session/import", {
            info: transcript.info,
            messages: transcript.messages,
            location: { directory },
          }).pipe(
            Effect.flatMap(
              (response): Effect.Effect<"imported" | "exists", CallError> =>
                response.status === 409
                  ? Effect.succeed("exists")
                  : response.status >= 200 && response.status < 300
                    ? Effect.succeed("imported")
                    : plain(refused(response, undefined)),
            ),
          ),
        handoff: (session, text, resume) =>
          done(
            send("POST", sessionPath(session, "synthetic"), {
              session,
              body: { text, description: "Moved by Upkeep", resume },
            }),
          ),
        notice: (session, text, resume) =>
          done(
            send("POST", sessionPath(session, "synthetic"), {
              session,
              body: { text, description: Wire.noticeLabel, resume },
            }),
          ),
        remove: (session) =>
          done(send("DELETE", sessionPath(session), { session })),
        events,
      });
    }),
  );

  /**
   * A client of its own for the service whose registration `reading` reads,
   * which `layer` would otherwise share.
   */
  static readonly layerReading = (reading: typeof Registration.read) =>
    Layer.fresh(OpenCode.layer).pipe(
      Layer.provide(Layer.succeed(Registration.Source, reading)),
    );

  /**
   * A machine without OpenCode: every call fails with `OpenCodeUnavailable`,
   * and nothing reads a registration or opens a connection.
   */
  static readonly layerNone = Layer.sync(OpenCode, () => {
    const none = Effect.fail(
      new OpenCodeUnavailable({
        message: "There's no OpenCode on this machine",
      }),
    );

    return OpenCode.of({
      create: () => none,
      get: () => none,
      list: () => none,
      active: () => none,
      prompt: () => none,
      command: () => none,
      inbox: () => none,
      commands: () => none,
      skills: () => none,
      agents: () => none,
      references: () => none,
      config: () => none,
      // Nothing is loaded where there's no OpenCode
      loaded: () => Effect.succeed([]),
      unload: () => none,
      shells: () => none,
      removeShell: () => none,
      wait: () => none,
      messages: () => none,
      message: () => none,
      lastAssistantText: () => none,
      permissions: () => none,
      forms: () => none,
      replyPermission: () => none,
      contextPct: () => none,
      interrupt: () => none,
      update: () => none,
      compact: () => none,
      children: () => none,
      exportSession: () => none,
      importSession: () => none,
      handoff: () => none,
      notice: () => none,
      remove: () => none,
      models: () => none,
      catalog: () => none,
      providers: () => none,
      setModel: () => none,
      events: () => Stream.fromEffect(none),
    });
  });
}

const decodeSession = Schema.decodeUnknownSync(SessionId);

/** What OpenCode says of a refused call. */
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ _tag: Schema.String, message: Schema.String }),
  ),
);

const connected: Wire.Event = { type: "connected" };

const toSession = (session: string) => decodeSession(session);

const Body = Schema.Struct({
  type: Schema.String,
  data: Schema.optionalKey(Schema.Json),
});

const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Body));

const Inner = Schema.Struct({ sessionID: Schema.String });

const decodeInner = Schema.decodeUnknownOption(Inner);

/** An event off the stream, when it's for this session, or any when there's none. */
export const eventOf = (
  text: string,
  session: string | undefined,
): Option.Option<Wire.Event> =>
  decodeBody(text).pipe(
    Option.filter(
      (body) =>
        session === undefined ||
        decodeInner(body.data).pipe(
          Option.exists((inner) => inner.sessionID === session),
        ),
    ),
  );

/** The text parts of an assistant message, joined with newlines. */
export const textOfParts = (
  content: ReadonlyArray<Schema.Json> | undefined,
): string =>
  (content ?? [])
    .flatMap((part) => {
      const decoded = decodeTextPart(part);

      return Option.isSome(decoded) ? [decoded.value.text] : [];
    })
    .join("\n");

const TextPart = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});

const decodeTextPart = Schema.decodeUnknownOption(TextPart);
