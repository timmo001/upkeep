/**
 * An OpenCode service in memory, for the client's and the runners' tests and
 * Tear models: the subset of its HTTP API the client calls, answered from
 * plain state, as an `HttpClient` so nothing listens on a port. It can go
 * down (every call fails to connect and open event streams drop) and come
 * back, and its sessions are changed from outside the way an agent and the
 * person would change them. Ids and times come from counters, never a clock.
 */
/* oxlint-disable timmo-effect/prefer-platform-services, anti-slop/no-unknown-returns, anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-shape-in-symbol-names, anti-slop-effect/no-manual-tag-comparison, anti-slop/no-array-filter-map -- the in-memory service stands in for a wire API: it reads request bodies as untyped JSON and its fixtures need synchronous real files, outside the client under test */
import { mkdirSync, writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { ConfigProvider, Effect, Layer, Predicate, Schema } from "effect";
import {
  HttpClient,
  HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { OpenCode } from "./Client.ts";
import { noticeLabel } from "./Schema.ts";

/** Writes the registration the service would, under `<root>/state`. */
export const register = (
  root: string,
  url = "http://127.0.0.1:4096",
  password = "secret",
) => {
  mkdirSync(`${root}/state/opencode`, { recursive: true });
  writeFileSync(
    `${root}/state/opencode/service.json`,
    JSON.stringify({ url, password, id: "one", pid: 1 }),
  );
};

/** Where the registration, the cache and "home" are, for the test, instead of the real ones. */
export const layerConfig = (root: string, path = "") =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      XDG_STATE_HOME: `${root}/state`,
      XDG_CACHE_HOME: `${root}/cache`,
      HOME: root,
      PATH: path,
    }),
  );

/** The real client over a fake service, finding it through the registration under `root`. */
export const layerClient = (fake: FakeOpenCode) =>
  OpenCode.layer.pipe(Layer.provide(fake.layer));

/** Everything the client needs beside the fake: files and paths, and the test's own config. */
export const layerPlatform = (root: string) =>
  BunServices.layer.pipe(Layer.provideMerge(layerConfig(root)));

export interface FakePermission {
  readonly id: string;
  readonly action: string;
  readonly resources: ReadonlyArray<string>;
  readonly message?: string;
  readonly metadata?: Readonly<Record<string, Schema.Json>>;
  readonly source?: {
    readonly type: "tool";
    readonly messageID: string;
    readonly id: string;
  };
}

export interface FakeMessage {
  readonly id: string;
  readonly type: "user" | "assistant" | "system" | "synthetic";
  readonly created: number;
  completed: number | undefined;
  readonly text?: string;
  readonly content?: ReadonlyArray<Schema.Json>;
  /** A user message's files, as the service returns them: inline ones carry their bytes as `data`. */
  readonly files?: ReadonlyArray<Schema.Json>;
}

export interface FakeSession {
  readonly id: string;
  title: string;
  readonly directory: string;
  metadata: Schema.Json;
  model: Schema.Json;
  readonly parentID?: string;
  archived: boolean;
  busy: boolean;
  readonly created: number;
  messages: Array<FakeMessage>;
  permissions: Array<FakePermission>;
  /** The permission rules it was made with. */
  rules: ReadonlyArray<typeof Rule.Type>;
  forms: Array<{ readonly id: string; readonly title: string }>;
  /** What the usage read says of the context window; a limit of 0 is one the service doesn't know. */
  context: { measured: number; limit: number };
  /** What was admitted while the service was holding. */
  inbox: Array<{
    readonly id: string;
    readonly type: string;
    readonly time?: { readonly created: number };
    readonly payload?: { readonly text: string; readonly description: string };
  }>;
}

export interface FakeReply {
  readonly session: string;
  readonly permission: string;
  readonly decision: string;
  readonly message?: string;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const bodyOf = (request: HttpClientRequest.HttpClientRequest): unknown => {
  if (!Predicate.isTagged(request.body, "Uint8Array")) return {};

  try {
    return JSON.parse(decoder.decode(request.body.body));
  } catch {
    return {};
  }
};

const Rule = Schema.Struct({
  action: Schema.String,
  resource: Schema.String,
  effect: Schema.String,
});

const Created = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  location: Schema.Struct({ directory: Schema.String }),
  metadata: Schema.optionalKey(Schema.Json),
  model: Schema.Json,
  permissions: Schema.optionalKey(Schema.Array(Rule)),
});

const decodeCreated = Schema.decodeUnknownOption(Created);

const Updated = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  archived: Schema.optionalKey(Schema.Boolean),
  metadata: Schema.optionalKey(Schema.Json),
});

const decodeUpdated = Schema.decodeUnknownOption(Updated);

const Prompted = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  text: Schema.String,
  files: Schema.optionalKey(
    Schema.Array(Schema.Struct({ uri: Schema.String, name: Schema.String })),
  ),
  skills: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String })),
  ),
});

const decodePrompted = Schema.decodeUnknownOption(Prompted);

const Commanded = Schema.Struct({
  name: Schema.String,
  ...Prompted.fields,
});

const decodeCommanded = Schema.decodeUnknownOption(Commanded);

const CommandNotFound = Schema.TaggedStruct("CommandNotFoundError", {
  message: Schema.String,
});

const CommandExecution = Schema.TaggedStruct("CommandExecutionError", {
  command: Schema.String,
  message: Schema.String,
});

const Replied = Schema.Struct({
  decision: Schema.String,
  message: Schema.optionalKey(Schema.String),
});

const decodeReplied = Schema.decodeUnknownOption(Replied);

const Switched = Schema.Struct({
  model: Schema.Struct({
    id: Schema.String,
    providerID: Schema.String,
    variant: Schema.optionalKey(Schema.String),
  }),
});

const decodeSwitched = Schema.decodeUnknownOption(Switched);

const Imported = Schema.Struct({
  info: Schema.Struct({
    id: Schema.String,
    title: Schema.optionalKey(Schema.NullOr(Schema.String)),
    parentID: Schema.optionalKey(Schema.NullOr(Schema.String)),
    model: Schema.optionalKey(Schema.Json),
    metadata: Schema.optionalKey(Schema.Json),
  }),
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      type: Schema.Literals(["user", "assistant", "system"]),
      time: Schema.Struct({
        created: Schema.Finite,
        completed: Schema.optionalKey(Schema.Finite),
      }),
      text: Schema.optionalKey(Schema.String),
      content: Schema.optionalKey(Schema.Array(Schema.Json)),
    }),
  ),
  location: Schema.Struct({ directory: Schema.String }),
});

const decodeImported = Schema.decodeUnknownOption(Imported);

const Handoff = Schema.Struct({
  text: Schema.String,
  resume: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String),
});

const decodeHandoff = Schema.decodeUnknownOption(Handoff);

export class FakeOpenCode {
  /** While false every call fails to connect. */
  up = true;
  /** Off for a machine whose Upkeep plugin is older than the worker. */
  liftsShellLock = true;

  /** An older plugin lifts the shell lock and leaves this one. */
  liftsCoverLock = true;
  readonly sessions = new Map<string, FakeSession>();
  /** Every prompt received, in order, with the files and skills it carried. */
  readonly prompts: Array<{
    session: string;
    text: string;
    files: ReadonlyArray<{ uri: string; name: string }>;
    skills: ReadonlyArray<string>;
  }> = [];
  /** The folders it has loaded, which the debug endpoints list and unload. */
  readonly loaded = new Set<string>();
  /** While set, the location endpoints never answer. */
  hung = false;
  /** Every command run, in order. */
  readonly commands: Array<{
    session: string;
    name: string;
    text: string;
    skills: ReadonlyArray<string>;
  }> = [];
  /** While set, what a prompt or command makes waits in the inbox instead of reaching the transcript. */
  holding = false;
  /** The names of pictures a command is refused over, as OpenCode can't decode them. */
  unreadable = new Set<string>();
  /** What each folder lists, the same for every folder. A command expands to `expands` with its arguments, or makes no message; one with `fails` is refused with it. */
  lists: {
    commands: ReadonlyArray<{
      readonly name: string;
      readonly description?: string;
      readonly expands?: string;
      readonly fails?: string;
    }>;
    skills: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    agents: ReadonlyArray<Schema.Json>;
    references: ReadonlyArray<Schema.Json>;
    /** What `/api/config` answers. */
    config?: ReadonlyArray<Schema.Json>;
  } = { commands: [], skills: [], agents: [], references: [] };
  /** How many more reads of each list answer nothing, as a folder still booting does. */
  cold = 0;
  private readonly coldReads = new Map<string, number>();
  /** The prompts and interrupts received, in the order they arrived: `prompt <session>` and `interrupt <session>`. */
  readonly trail: Array<string> = [];
  readonly replies: Array<FakeReply> = [];
  /** Every handoff (a synthetic message) received, in order. */
  readonly handoffs: Array<{
    session: string;
    text: string;
    resume: boolean;
  }> = [];
  /** The models it serves, and the providers' names. */
  models: ReadonlyArray<{
    readonly providerID: string;
    readonly modelID: string;
    readonly name?: string;
    readonly enabled?: boolean;
    readonly status?: string;
    readonly variants?: ReadonlyArray<string>;
  }> = [
    { providerID: "p", modelID: "m", name: "Model M", enabled: true },
    { providerID: "p", modelID: "off", enabled: false },
  ];
  providers: ReadonlyArray<{ readonly id: string; readonly name: string }> = [
    { id: "p", name: "Provider P" },
  ];
  /** Every model switch received, in order. */
  readonly switches: Array<{
    session: string;
    model: { id: string; providerID: string; variant?: string };
  }> = [];
  /** The event types each stream was opened for, in the order they opened; empty for one opened for them all. */
  readonly watched: Array<ReadonlyArray<string>> = [];
  /** Counts of calls by `METHOD path-shape`. */
  readonly calls = new Map<string, number>();
  private counter = 0;
  private readonly streams = new Set<{
    readonly types: ReadonlySet<string> | undefined;
    readonly push: (chunk: string) => void;
    readonly close: () => void;
  }>();
  /** The password the service wants; a restarted one may have a new one. */
  password = "secret";
  /** While set, a prompt waits for it before the service answers. */
  promptGate: Promise<void> | undefined;
  private readonly faults = new Map<string, number>();
  /** The next request whose path ends so is carried out, and its answer lost. */
  losing: string | undefined;
  /** The next request of this method is carried out, and the service goes down before answering it. */
  stoppingAfter: "PATCH" | undefined;
  /** Run once a command has been carried out. */
  afterCommand: (() => void) | undefined;

  /**
   * `name`, when given, goes into every session id this service makes, so
   * two services never hand out the same id, as two real ones don't.
   */
  constructor(private readonly name = "") {}

  readonly client: HttpClient.HttpClient = HttpClient.make((request, url) => {
    const answer = this.handle(request, url);

    const stops = request.method === this.stoppingAfter;

    const loses =
      this.losing !== undefined && url.pathname.endsWith(this.losing);

    if (!stops && !loses) return answer;

    if (loses) this.losing = undefined;

    if (stops) {
      this.stoppingAfter = undefined;
      this.down();
    }

    return Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request,
          description: "Connection reset",
        }),
      }),
    );
  });

  readonly layer = Layer.succeed(HttpClient.HttpClient, this.client);

  private next() {
    this.counter += 1;

    return this.counter;
  }

  private json(
    request: HttpClientRequest.HttpClientRequest,
    status: number,
    body?: unknown,
  ) {
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(body === undefined ? null : JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
  }

  private info(session: FakeSession) {
    return {
      id: session.id,
      title: session.title,
      ...(session.parentID !== undefined && { parentID: session.parentID }),
      model: session.model,
      location: { directory: session.directory },
      time: {
        created: session.created,
        updated: session.created + session.messages.length,
        ...(session.busy && { busy: session.created }),
        ...(session.archived && { archived: session.created }),
      },
      metadata: session.metadata,
      permissions: session.rules,
    };
  }

  /** Announces something that happened on a session to the event streams. */
  emit(session: string, type: string, data: Record<string, Schema.Json> = {}) {
    const chunk = `event: ${type}\ndata: ${JSON.stringify({
      id: `evt_${this.next()}`,
      type,
      data: { ...data, sessionID: session },
    })}\n\n`;

    for (const stream of this.streams)
      if (stream.types === undefined || stream.types.has(type))
        stream.push(chunk);
  }

  /** The next `times` calls of a shape, such as `POST api/session/:id/prompt`, fail with a 500. */
  failNext(shape: string, times = 1) {
    this.faults.set(shape, times);
  }

  /** The service goes down: calls fail and open streams drop. */
  down() {
    this.up = false;

    for (const stream of this.streams) stream.close();

    this.streams.clear();
  }

  /** The service comes back with every session it had. */
  back() {
    this.up = true;
  }

  /** A session made outside Upkeep, or by it. */
  seed(input: {
    readonly title: string;
    readonly directory: string;
    readonly metadata: Schema.Json;
    readonly parentID?: string;
  }): FakeSession {
    const id = `ses_${this.name}${this.next()}`;

    const session: FakeSession = {
      id,
      title: input.title,
      directory: input.directory,
      metadata: input.metadata,
      ...(input.parentID !== undefined && { parentID: input.parentID }),
      model: { id: "m", providerID: "p" },
      archived: false,
      busy: false,
      created: this.next(),
      messages: [],
      permissions: [],
      rules: [],
      forms: [],
      context: { measured: 0, limit: 0 },
      inbox: [],
    };

    this.sessions.set(id, session);

    return session;
  }

  /** A finished assistant message, or a user's. Returns its id. */
  write(
    session: string,
    type: FakeMessage["type"],
    text: string,
    options: {
      readonly open?: boolean;
      readonly files?: ReadonlyArray<Schema.Json>;
      readonly id?: string | undefined;
    } = {},
  ) {
    const found = this.sessions.get(session);

    if (found === undefined) return undefined;

    const n = this.next();
    const id = options.id ?? `msg_${String(n).padStart(8, "0")}`;

    found.messages.push({
      id,
      type,
      created: n,
      completed: type === "assistant" && options.open !== true ? n : undefined,
      ...(type === "assistant"
        ? { content: [{ type: "text", text }] }
        : { text }),
      ...(options.files !== undefined && { files: options.files }),
    });

    // Token deltas arrive for every assistant message; only a turn's end
    // and a delivered prompt are boundaries a follower looks at.
    if (type === "assistant") this.emit(session, "session.text.delta");

    if (type === "user") this.emit(session, "session.inbox.delivered");
    else if (options.open !== true) this.emit(session, "session.step.ended");

    if (type === "assistant" && options.open !== true) found.busy = false;

    return id;
  }

  /** An assistant message with a tool part in it, left open, as a turn is while a tool runs. Returns its id. */
  tool(
    session: string,
    name: string,
    status: "streaming" | "running" | "completed" | "error",
    metadata: Schema.Json = {},
  ) {
    const found = this.sessions.get(session);

    if (found === undefined) return undefined;

    const n = this.next();
    const id = `msg_${String(n).padStart(8, "0")}`;

    found.messages.push({
      id,
      type: "assistant",
      created: n,
      completed: undefined,
      content: [
        { type: "tool", name, id: `tool_${n}`, state: { status, metadata } },
      ],
    });

    return id;
  }

  /** Completes an assistant message left open. */
  complete(session: string, message: string) {
    const found = this.sessions
      .get(session)
      ?.messages.find((each) => each.id === message);

    if (found !== undefined && found.completed === undefined)
      found.completed = this.next();

    this.emit(session, "session.execution.succeeded");
  }

  ask(session: string, message?: string) {
    return this.raise(session, {
      action: "bash",
      resources: ["ls"],
      ...(message !== undefined && { message }),
    });
  }

  /** A permission prompt as the service raises it, with whatever it carries. */
  raise(session: string, permission: Omit<FakePermission, "id">) {
    const found = this.sessions.get(session);

    if (found === undefined) return undefined;

    const id = `per_${this.next()}`;

    found.permissions.push({ id, ...permission });

    this.emit(session, "permission.asked");

    return id;
  }

  count(key: string) {
    return this.calls.get(key) ?? 0;
  }

  /** How many event streams are open. */
  subscribers() {
    return this.streams.size;
  }

  /** The person answers a permission somewhere else, in OpenCode's own screen. */
  dismiss(session: string, reply?: "once" | "always" | "reject") {
    const found = this.sessions.get(session);

    if (found === undefined || found.permissions.length === 0) return false;

    const gone = found.permissions.shift();

    if (reply !== undefined && gone !== undefined) {
      this.emit(session, "permission.replied", { requestID: gone.id, reply });

      return true;
    }

    this.emit(session, "permission.replied");

    return true;
  }

  /** OpenCode's titler renames a session. */
  rename(session: string, title: string) {
    const found = this.sessions.get(session);

    if (found === undefined) return;

    found.title = title;
    this.emit(session, "session.renamed");
  }

  /** A page; its cursor is `<order>:<next index>`, so a later page needs no order of its own. */
  private page<T>(
    all: ReadonlyArray<T>,
    url: URL,
    order: string,
  ): { data: ReadonlyArray<T>; cursor: { next: string | null } } {
    const limit = Number(url.searchParams.get("limit") ?? "50");

    const start = Number(
      (url.searchParams.get("cursor") ?? "").split(":")[1] ?? "0",
    );

    const end = start + limit;

    return {
      data: all.slice(start, end),
      cursor: { next: end < all.length ? `${order}:${end}` : null },
    };
  }

  private messageOf(message: FakeMessage) {
    return {
      id: message.id,
      type: message.type,
      time: {
        created: message.created,
        ...(message.completed !== undefined && {
          completed: message.completed,
        }),
      },
      ...(message.text !== undefined && { text: message.text }),
      ...(message.content !== undefined && { content: message.content }),
      ...(message.files !== undefined && { files: message.files }),
    };
  }

  /** What the service keeps of a prompt's files: a data URI becomes an inline file with its bytes, any other address stays a reference. */
  private filesOf(files: ReadonlyArray<{ uri: string; name: string }>) {
    return files.map((file) => {
      const inline = /^data:([^;,]+);base64,(.*)$/s.exec(file.uri);

      return inline?.[1] === undefined
        ? { name: file.name, source: { type: "uri", uri: file.uri } }
        : {
            name: file.name,
            mime: inline[1],
            data: inline[2] ?? "",
            source: { type: "inline" },
          };
    });
  }

  /** A session as another OpenCode imported it, from what `export` handed over. */
  private imported(
    input: typeof Imported.Type,
    directory: string,
  ): FakeSession {
    const n = this.next();

    const session: FakeSession = {
      id: input.info.id,
      title: input.info.title ?? "",
      directory,
      metadata: input.info.metadata ?? {},
      ...(input.info.parentID !== undefined &&
        input.info.parentID !== null && { parentID: input.info.parentID }),
      model: input.info.model ?? { id: "m", providerID: "p" },
      archived: false,
      busy: false,
      created: n,
      messages: input.messages.map((message) => ({
        id: message.id,
        type: message.type,
        created: message.time.created,
        completed: message.time.completed,
        ...(message.text !== undefined && { text: message.text }),
        ...(message.content !== undefined && { content: message.content }),
      })),
      permissions: [],
      rules: [],
      forms: [],
      context: { measured: 0, limit: 0 },
      inbox: [],
    };

    this.sessions.set(session.id, session);

    return session;
  }

  private readonly listed = (
    request: HttpClientRequest.HttpClientRequest,
    root: "command" | "skill" | "agent" | "reference",
  ) => {
    const read = this.coldReads.get(root) ?? 0;

    this.coldReads.set(root, read + 1);

    const all = {
      command: this.lists.commands.map(({ name, description }) => ({
        name,
        ...(description !== undefined && { description }),
      })),
      skill: this.lists.skills,
      agent: this.lists.agents,
      reference: this.lists.references,
    }[root];

    return this.json(request, 200, { data: read < this.cold ? [] : all });
  };

  /** What a prompt or a command puts in a session: a message, or while `holding`, an inbox item. */
  private admit(
    session: FakeSession,
    text: string,
    options: {
      readonly files?: ReadonlyArray<Schema.Json>;
      readonly id?: string | undefined;
    } = {},
  ) {
    if (this.holding) {
      session.inbox.push({
        id: options.id ?? `msg_${String(this.next()).padStart(8, "0")}`,
        type: "user",
      });
    } else this.write(session.id, "user", text, options);
  }

  private handle(request: HttpClientRequest.HttpClientRequest, url: URL) {
    if (!this.up)
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: "Connection refused",
          }),
        }),
      );

    const parts = url.pathname
      .split("/")
      .filter((part) => part !== "")
      .map((part) => decodeURIComponent(part));

    const [api, root, id, sub, third, fourth] = parts;
    const shape = `${request.method} ${parts.map((part, index) => (index === 2 || index === 4 ? ":id" : part)).join("/")}`;

    this.calls.set(shape, (this.calls.get(shape) ?? 0) + 1);

    const faults = this.faults.get(shape) ?? 0;

    if (faults > 0) {
      this.faults.set(shape, faults - 1);

      return this.json(request, 500, { message: "Injected failure" });
    }

    if (api !== "api") return this.json(request, 404, { message: "no" });

    if (
      request.headers["authorization"] !==
      `Basic ${btoa(`opencode:${this.password}`)}`
    )
      return this.json(request, 401, { message: "Unauthorized" });

    if (root === "model" && request.method === "GET")
      return this.json(request, 200, {
        data: this.models.map((model) => ({
          providerID: model.providerID,
          id: model.modelID,
          modelID: model.modelID,
          ...(model.name !== undefined && { name: model.name }),
          ...(model.enabled !== undefined && { enabled: model.enabled }),
          ...(model.status !== undefined && { status: model.status }),
          variants: (model.variants ?? []).map((variant) => ({ id: variant })),
        })),
      });

    if (root === "provider" && request.method === "GET")
      return this.json(request, 200, { data: this.providers });

    if (
      request.method === "GET" &&
      (root === "command" ||
        root === "skill" ||
        root === "agent" ||
        root === "reference")
    )
      return this.listed(request, root);

    if (root === "debug" && id === "location") {
      if (this.hung) return Effect.never;

      if (request.method === "GET")
        return this.json(
          request,
          200,
          [...this.loaded].map((directory) => ({ directory })),
        );

      this.loaded.delete(url.searchParams.get("location[directory]") ?? "");

      return this.json(request, 204);
    }

    if (root === "config" && request.method === "GET")
      return this.json(request, 200, this.lists.config ?? []);

    if (root === "event") {
      this.watched.push(url.searchParams.getAll("types"));

      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                const stream = {
                  types: url.searchParams.has("types")
                    ? new Set(url.searchParams.getAll("types"))
                    : undefined,
                  push: (chunk: string) => {
                    try {
                      controller.enqueue(encoder.encode(chunk));
                    } catch {
                      this.streams.delete(stream);
                    }
                  },
                  close: () => {
                    try {
                      controller.close();
                    } catch {
                      this.streams.delete(stream);
                    }
                  },
                };

                this.streams.add(stream);
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
        ),
      );
    }

    if (root === "experimental" && id === "session" && fourth === "usage") {
      const found = this.sessions.get(sub ?? "");

      if (found === undefined)
        return this.json(request, 404, { message: `No session ${sub}` });

      return this.json(request, 200, {
        data: {
          sessionID: found.id,
          window: {
            measured: found.context.measured,
            limit: found.context.limit,
          },
        },
      });
    }

    if (root === "experimental" && id === "session" && third === "wait")
      return this.json(request, 204);

    if (
      root === "experimental" &&
      id === "session" &&
      sub === "import" &&
      request.method === "POST"
    ) {
      const input = decodeImported(bodyOf(request));

      if (input._tag === "None")
        return this.json(request, 400, { message: "bad body" });

      if (this.sessions.has(input.value.info.id))
        return this.json(request, 409, { message: "It exists" });

      const parent = input.value.info.parentID;

      if (parent !== undefined && parent !== null && !this.sessions.has(parent))
        return this.json(request, 400, { message: `No parent ${parent}` });

      this.trail.push(`import ${input.value.info.id}`);

      return this.json(request, 200, {
        data: this.info(
          this.imported(input.value, input.value.location.directory),
        ),
      });
    }

    if (
      root === "experimental" &&
      id === "session" &&
      third === "export" &&
      request.method === "GET"
    ) {
      const found = this.sessions.get(sub ?? "");

      if (found === undefined)
        return this.json(request, 404, { message: `No session ${sub}` });

      this.trail.push(`export ${found.id}`);

      return this.json(request, 200, {
        data: {
          info: this.info(found),
          messages: found.messages.map((message) => this.messageOf(message)),
        },
      });
    }

    if (root !== "session") return this.json(request, 404, { message: "no" });

    if (id === undefined) {
      if (request.method === "POST") {
        const input = decodeCreated(bodyOf(request));

        if (input._tag === "None")
          return this.json(request, 400, { message: "bad body" });

        const made = this.seed({
          title: input.value.title ?? "",
          directory: input.value.location.directory,
          metadata: input.value.metadata ?? {},
        });

        made.rules = input.value.permissions ?? [];

        return this.json(request, 200, { data: this.info(made) });
      }

      const archived = url.searchParams.get("archived");
      const parent = url.searchParams.get("parentID");

      const order =
        url.searchParams.get("cursor")?.split(":")[0] ??
        url.searchParams.get("order");

      const all = [...this.sessions.values()]
        .filter((each) =>
          parent === null
            ? each.archived === (archived === "true")
            : each.parentID === parent,
        )
        .map((each) => this.info(each));

      // Reversed first, so two changed at the same moment are newest first too
      const listed =
        order === "desc"
          ? all.toReversed().sort((a, b) => b.time.updated - a.time.updated)
          : all;

      return this.json(request, 200, this.page(listed, url, order ?? "desc"));
    }

    if (id === "active")
      return this.json(request, 200, {
        data: Object.fromEntries(
          [...this.sessions.values()]
            .filter((each) => each.busy && !each.archived)
            .map((each) => [each.id, { type: "running" }]),
        ),
      });

    const session = this.sessions.get(id);

    if (session === undefined)
      return this.json(request, 404, { message: `No session ${id}` });

    if (sub === undefined) {
      if (request.method === "DELETE") {
        this.sessions.delete(session.id);
        this.trail.push(`delete ${session.id}`);

        return this.json(request, 204);
      }

      if (request.method === "PATCH") {
        const input = decodeUpdated(bodyOf(request));

        if (input._tag === "None")
          return this.json(request, 400, { message: "bad body" });

        if (input.value.title !== undefined) session.title = input.value.title;

        if (input.value.archived !== undefined)
          session.archived = input.value.archived;

        if (input.value.metadata !== undefined)
          session.metadata = input.value.metadata;

        this.emit(session.id, "session.renamed");

        return this.json(request, 204);
      }

      return this.json(request, 200, { data: this.info(session) });
    }

    if (sub === "prompt") {
      const respond = () => {
        const input = decodePrompted(bodyOf(request));

        if (input._tag === "None")
          return this.json(request, 400, { message: "bad body" });

        const skills = (input.value.skills ?? []).map((each) => each.id);
        const { id } = input.value;

        this.prompts.push({
          session: session.id,
          text: input.value.text,
          files: input.value.files ?? [],
          skills,
        });
        this.trail.push(`prompt ${session.id}`);

        // As Upkeep's plugin does for a run's session
        if (this.liftsShellLock)
          session.rules = session.rules.filter(
            (rule) =>
              !(rule.action === "shell" && rule.resource === "*") &&
              !(this.liftsCoverLock && rule.action === "run-settings"),
          );

        // The same id again adds nothing, as OpenCode answers with what it has
        if (
          id === undefined ||
          !session.messages.some((each) => each.id === id)
        )
          this.admit(session, input.value.text, {
            id,
            ...(input.value.files !== undefined && {
              files: this.filesOf(input.value.files),
            }),
          });

        session.busy = true;

        return this.json(request, 200, { data: {} });
      };

      const gate = this.promptGate;

      return gate === undefined
        ? respond()
        : Effect.promise(() => gate).pipe(Effect.andThen(respond));
    }

    if (sub === "command") {
      const input = decodeCommanded(bodyOf(request));

      if (input._tag === "None")
        return this.json(request, 400, { message: "bad body" });

      const { name, text } = input.value;
      const command = this.lists.commands.find((each) => each.name === name);

      if (command === undefined)
        return this.json(
          request,
          404,
          CommandNotFound.make({ message: `Command not found: ${name}` }),
        );

      this.commands.push({
        session: session.id,
        name,
        text,
        skills: (input.value.skills ?? []).map((each) => each.id),
      });
      this.trail.push(`command ${session.id}`);

      const bad = (input.value.files ?? []).find((file) =>
        this.unreadable.has(file.name),
      );

      const failure =
        command.fails ??
        (bad === undefined
          ? undefined
          : `Image could not be decoded: ${bad.name}`);

      if (failure !== undefined)
        return this.json(
          request,
          500,
          CommandExecution.make({ command: name, message: failure }),
        );

      if (command.expands !== undefined)
        this.admit(session, `${command.expands}\n\n${text}`.trim());

      this.afterCommand?.();

      return this.json(request, 204);
    }

    if (sub === "inbox")
      return this.json(request, 200, { data: session.inbox });

    if (sub === "synthetic") {
      const input = decodeHandoff(bodyOf(request));

      if (input._tag === "None")
        return this.json(request, 400, { message: "bad body" });

      this.handoffs.push({
        session: session.id,
        text: input.value.text,
        resume: input.value.resume === true,
      });
      this.trail.push(`handoff ${session.id}`);

      // A notice that wakes nothing waits in the inbox, as OpenCode keeps it
      if (input.value.description === noticeLabel) {
        if (input.value.resume === true) {
          this.write(session.id, "synthetic", input.value.text);
          session.busy = true;
        } else {
          const n = this.next();

          session.inbox.push({
            id: `msg_${String(n).padStart(8, "0")}`,
            type: "synthetic",
            time: { created: n },
            payload: { text: input.value.text, description: noticeLabel },
          });
          this.emit(session.id, "session.inbox.enqueued");
        }

        return this.json(request, 200, { data: {} });
      }

      this.write(session.id, "user", input.value.text);
      session.busy = input.value.resume === true;

      return this.json(request, 200, { data: {} });
    }

    if (sub === "message" && third !== undefined) {
      const found = session.messages.find((each) => each.id === third);

      return found === undefined
        ? this.json(request, 404, { message: "No such message" })
        : this.json(request, 200, { data: this.messageOf(found) });
    }

    if (sub === "message") {
      const cursor = url.searchParams.get("cursor");
      const given = url.searchParams.get("order");

      if (cursor !== null && given !== null)
        return this.json(request, 400, {
          error: "InvalidCursorError",
          message: "A cursor can't be combined with order",
        });

      const order = cursor?.split(":")[0] ?? given ?? "desc";

      const ordered = [...session.messages].sort((a, b) =>
        order === "asc" ? a.created - b.created : b.created - a.created,
      );

      const paged = this.page(ordered, url, order);

      return this.json(request, 200, {
        data: paged.data.map((message) => this.messageOf(message)),
        cursor: paged.cursor,
      });
    }

    if (sub === "permission" && third === undefined)
      return this.json(request, 200, {
        data: session.permissions.map((each) => ({
          ...each,
          sessionID: session.id,
        })),
      });

    if (sub === "permission" && fourth === "reply") {
      const found = session.permissions.find((each) => each.id === third);
      const input = decodeReplied(bodyOf(request));

      if (found === undefined || input._tag === "None")
        return this.json(request, 404, { message: "No such permission" });

      session.permissions = session.permissions.filter(
        (each) => each.id !== third,
      );

      this.replies.push({
        session: session.id,
        permission: found.id,
        ...input.value,
      });
      this.emit(session.id, "permission.replied", {
        requestID: found.id,
        reply: input.value.decision,
      });

      return this.json(request, 204);
    }

    if (sub === "form")
      return this.json(request, 200, {
        data: session.forms.map((each) => ({ ...each, sessionID: session.id })),
      });

    if (sub === "interrupt") {
      session.busy = false;
      this.trail.push(`interrupt ${session.id}`);

      return this.json(request, 200);
    }

    if (sub === "model" && request.method === "POST") {
      const input = decodeSwitched(bodyOf(request));

      if (input._tag === "None")
        return this.json(request, 400, { message: "bad body" });

      session.model = input.value.model;
      this.switches.push({ session: session.id, model: input.value.model });
      this.trail.push(`model ${session.id}`);

      return this.json(request, 204);
    }

    if (sub === "compact") return this.json(request, 200);

    return this.json(request, 404, { message: "no" });
  }
}
