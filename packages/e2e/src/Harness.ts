/**
 * Isolated real-world test harness for Upkeep.
 * Starts the compiled `dist/upkeep` server against a throwaway SQLite database
 * and data directories, a sandboxed `opencode2 serve` backed by a local stub
 * LLM, an optional throwaway Plannotator Inbox, and a real headless Chromium
 * browser driven through `playwright-core`.
 */
import { createServer } from "node:net";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import {
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  Predicate,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright-core";
import { startStubLlm, type StubLlm } from "./StubLlm.ts";

export class HarnessError extends Schema.TaggedError<HarnessError>()(
  "HarnessError",
  {
    message: Schema.String,
  },
) {}

const adminToken = "upkeep-real-test-admin-token-0000000000";

const viewports = {
  desktop: { width: 1280, height: 800 },
  phone: { width: 390, height: 844 },
} as const;

export type ViewportKind = keyof typeof viewports;

export interface HarnessOptions {
  readonly inbox?: boolean;
}

interface ManagedProcess {
  readonly isExited: () => Effect.Effect<Option.Option<number>>;
  readonly logs: () => string;
}

export interface OpenedPage {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly pageErrors: Array<string>;
  readonly close: () => Promise<void>;
}

const TaskRecord = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  state: Schema.String,
});

const SessionData = Schema.Struct({
  data: Schema.Struct({
    id: Schema.String,
    title: Schema.optionalKey(Schema.String),
  }),
});

const ChatMessageList = Schema.Struct({
  working: Schema.optionalKey(Schema.Boolean),
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      parts: Schema.Array(
        Schema.Struct({
          kind: Schema.String,
          text: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});

const InboxStatus = Schema.Struct({
  url: Schema.String,
});

const decodeInboxStatus = Schema.decodeUnknownOption(InboxStatus);

const InboxSendResult = Schema.Struct({
  thread_id: Schema.String,
  message_id: Schema.String,
});

export interface RealHarness {
  readonly root: string;
  readonly workspaceDir: string;
  readonly adminToken: string;
  readonly serverUrl: string;
  readonly opencodeUrl: string;
  readonly inboxUrl: string | null;
  readonly stubLlm: StubLlm;
  readonly browser: Browser;
  readonly openPage: (options?: {
    readonly viewport?: ViewportKind;
    readonly path?: string;
  }) => Promise<OpenedPage>;
  readonly readInboxThread: (threadId: string) => Promise<string>;
  readonly createTask: (input: {
    readonly title: string;
    readonly state?: "working" | "needs-you" | "done" | "failed";
    readonly summary?: string;
  }) => Promise<typeof TaskRecord.Type>;
  readonly linkTask: (
    taskId: string,
    link: {
      readonly kind: "thread" | "session" | "pane" | "issue" | "pull" | "run";
      readonly ref: string;
      readonly machine?: string;
    },
  ) => Promise<void>;
  readonly getTask: (taskId: string) => Promise<typeof TaskRecord.Type>;
  readonly createOpenCodeSession: (input: {
    readonly title: string;
    readonly agent?: string;
    readonly parentID?: string;
    readonly metadata?: Schema.JsonObject;
  }) => Promise<{ readonly id: string; readonly title: string }>;
  readonly sendOpenCodePrompt: (
    sessionId: string,
    text: string,
  ) => Promise<void>;
  readonly sendInboxMessage: (input: {
    readonly subject: string;
    readonly body: string;
    readonly thread: string;
  }) => Promise<typeof InboxSendResult.Type>;
  readonly close: () => Promise<void>;
}

const repoRoot = path.resolve(import.meta.dir, "../../..");
const upkeepBinary = path.join(repoRoot, "dist", "upkeep");

const allocatePort = (): Effect.Effect<number, HarnessError> =>
  Effect.callback<number, HarnessError>((resume) => {
    const server = createServer();

    server.once("error", (error) => {
      resume(
        Effect.fail(
          new HarnessError({
            message: `Failed to allocate a free port: ${error.message}`,
          }),
        ),
      );
    });

    server.listen(0, "127.0.0.1", () => {
      const address = server.address();

      if (address === null || Predicate.isString(address)) {
        server.close(() => {
          resume(
            Effect.fail(
              new HarnessError({ message: "Could not read allocated port" }),
            ),
          );
        });

        return;
      }

      const { port } = address;

      server.close(() => {
        resume(Effect.succeed(port));
      });
    });
  });

const collectStream = (stream: Stream.Stream<Uint8Array, unknown>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

const runCommand = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly extendEnv?: boolean;
  } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, [...args], {
          ...(options.cwd !== undefined && { cwd: options.cwd }),
          ...(options.env !== undefined && { env: options.env }),
          extendEnv: options.extendEnv ?? true,
          stdin: "ignore",
        }),
      );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectStream(handle.stdout),
          collectStream(handle.stderr),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );

      return { stdout, stderr, exitCode: Number(exitCode) };
    }),
  );
});

const resolveRealBinary = Effect.fnUntraced(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const miseBin = Bun.which("mise");

  if (miseBin !== null) {
    const resolved = yield* runCommand(miseBin, ["which", name]).pipe(
      Effect.option,
    );

    if (Option.isSome(resolved) && resolved.value.exitCode === 0) {
      const candidate = resolved.value.stdout.trim();

      if (candidate !== "") {
        const present = yield* fs
          .exists(candidate)
          .pipe(Effect.orElseSucceed(() => false));

        if (present) return candidate;
      }
    }
  }

  return Bun.which(name);
});

const buildIsolatedEnv = (
  dirs: {
    readonly home: string;
    readonly configHome: string;
    readonly dataHome: string;
    readonly stateHome: string;
    readonly cacheHome: string;
    readonly inboxDir: string;
    readonly dbPath: string;
  },
  extraPathDirs: ReadonlyArray<string>,
) => {
  const clean: Record<string, string> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;

    if (
      key.startsWith("OPENCODE_") ||
      key.startsWith("UPKEEP_") ||
      key.startsWith("PLANNOTATOR_") ||
      key.startsWith("HERDR_") ||
      key === "GH_TOKEN" ||
      key === "GITHUB_TOKEN"
    ) {
      continue;
    }

    clean[key] = value;
  }

  const basePath = clean.PATH ?? "";
  const pathPrefix = extraPathDirs.filter((entry) => entry !== "");

  const combinedPath =
    pathPrefix.length > 0
      ? [...pathPrefix, ...(basePath === "" ? [] : [basePath])].join(
          path.delimiter,
        )
      : basePath;

  return {
    ...clean,
    PATH: combinedPath,
    HOME: dirs.home,
    XDG_CONFIG_HOME: dirs.configHome,
    XDG_DATA_HOME: dirs.dataHome,
    XDG_STATE_HOME: dirs.stateHome,
    XDG_CACHE_HOME: dirs.cacheHome,
    PLANNOTATOR_DATA_DIR: dirs.inboxDir,
    PLANNOTATOR_INBOX_CONNECT: "0",
    UPKEEP_SERVER_DB: dirs.dbPath,
    UPKEEP_SERVER_ADMIN_TOKEN: adminToken,
    STUB_API_KEY: "stub-test-key",
  };
};

const spawnManaged = Effect.fnUntraced(function* (
  label: string,
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const handle = yield* spawner
    .spawn(
      ChildProcess.make(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        extendEnv: false,
        stdin: "ignore",
      }),
    )
    .pipe(
      Effect.mapError(
        (error) =>
          new HarnessError({
            message: `Failed to spawn ${label}: ${String(error)}`,
          }),
      ),
    );

  const chunks: Array<string> = [];

  const push = (prefix: string, text: string) => {
    if (text === "") return;

    chunks.push(`[${prefix}] ${text}`);

    if (chunks.length > 80) chunks.splice(0, chunks.length - 80);
  };

  yield* Effect.forkScoped(
    handle.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.sync(() => push(`${label}:out`, chunk)),
      ),
      Effect.ignore,
    ),
  );

  yield* Effect.forkScoped(
    handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.sync(() => push(`${label}:err`, chunk)),
      ),
      Effect.ignore,
    ),
  );

  let exited: Option.Option<number> = Option.none();

  yield* Effect.forkScoped(
    handle.exitCode.pipe(
      Effect.tap((code) =>
        Effect.sync(() => {
          exited = Option.some(Number(code));
        }),
      ),
      Effect.ignore,
    ),
  );

  return {
    isExited: () => Effect.sync(() => exited),
    logs: () => chunks.join(""),
  } satisfies ManagedProcess;
});

const waitUntilReady = <R>(
  label: string,
  managed: ManagedProcess,
  probe: () => Effect.Effect<boolean, never, R>,
  timeoutMs = 20_000,
): Effect.Effect<void, HarnessError, R> => {
  const attempt = Effect.gen(function* () {
    const exited = yield* managed.isExited();

    if (Option.isSome(exited)) {
      return yield* Effect.fail(
        new HarnessError({
          message: `${label} exited early with code ${exited.value}\n${managed.logs()}`,
        }),
      );
    }

    const ok = yield* probe();

    if (!ok) {
      return yield* Effect.fail(new HarnessError({ message: "not ready" }));
    }
  });

  return attempt.pipe(
    Effect.retry({
      schedule: Schedule.spaced(Duration.millis(50)),
      while: (error) => error.message === "not ready",
    }),
    Effect.timeout(Duration.millis(timeoutMs)),
    Effect.catchTag("TimeoutError", () =>
      Effect.fail(
        new HarnessError({
          message: `Timed out waiting for ${label} after ${timeoutMs}ms\n${managed.logs()}`,
        }),
      ),
    ),
  );
};

const findChromiumExecutable = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const override = process.env.UPKEEP_TEST_BROWSER;

  if (override !== undefined && override !== "") {
    const present = yield* fs
      .exists(override)
      .pipe(Effect.orElseSucceed(() => false));

    if (present) return override;
  }

  for (const candidate of [
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ]) {
    const present = yield* fs
      .exists(candidate)
      .pipe(Effect.orElseSucceed(() => false));

    if (present) return candidate;
  }

  const playwrightPath = chromium.executablePath();

  const present = yield* fs
    .exists(playwrightPath)
    .pipe(Effect.orElseSucceed(() => false));

  return present ? playwrightPath : undefined;
});

const probeOk = (url: string, headers?: Record<string, string>) =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(
        url,
        headers === undefined ? undefined : { headers },
      );

      return response.ok;
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));

const startHarnessScoped = Effect.fn("RealHarness.start")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;

  const hasBinary = yield* fs
    .exists(upkeepBinary)
    .pipe(Effect.orElseSucceed(() => false));

  if (!hasBinary) {
    return yield* Effect.fail(
      new HarnessError({
        message: `Built upkeep binary not found at ${upkeepBinary}. Run \`mise run build\` first.`,
      }),
    );
  }

  const opencodeBin = yield* resolveRealBinary("opencode2");

  if (opencodeBin === null) {
    return yield* Effect.fail(
      new HarnessError({
        message: "`opencode2` was not found on PATH.",
      }),
    );
  }

  const plannotatorBin = yield* resolveRealBinary("plannotator");

  if (options.inbox === true && plannotatorBin === null) {
    return yield* Effect.fail(
      new HarnessError({
        message: "`plannotator` was not found on PATH for Inbox test.",
      }),
    );
  }

  const executablePath = yield* findChromiumExecutable();

  if (executablePath === undefined) {
    return yield* Effect.fail(
      new HarnessError({
        message:
          "No Chromium executable found. Install chromium or set UPKEEP_TEST_BROWSER.",
      }),
    );
  }

  const root = yield* fs
    .makeTempDirectoryScoped({ prefix: "upkeep-real-" })
    .pipe(
      Effect.mapError(
        (error) =>
          new HarnessError({
            message: `Failed to create temp directory: ${String(error)}`,
          }),
      ),
    );

  for (const sub of [
    "home",
    "config/opencode",
    "data",
    "state/opencode",
    "cache",
    "plannotator",
    "workspace",
  ]) {
    yield* fs.makeDirectory(path.join(root, sub), { recursive: true }).pipe(
      Effect.mapError(
        (error) =>
          new HarnessError({
            message: `Failed to create ${sub}: ${String(error)}`,
          }),
      ),
    );
  }

  const dirs = {
    home: path.join(root, "home"),
    configHome: path.join(root, "config"),
    dataHome: path.join(root, "data"),
    stateHome: path.join(root, "state"),
    cacheHome: path.join(root, "cache"),
    inboxDir: path.join(root, "plannotator"),
    dbPath: path.join(root, "server.db"),
    workspaceDir: path.join(root, "workspace"),
  };

  const env = buildIsolatedEnv(dirs, [
    path.dirname(opencodeBin),
    ...(plannotatorBin !== null ? [path.dirname(plannotatorBin)] : []),
  ]);

  const stubLlm = yield* startStubLlm;

  yield* fs
    .writeFileString(
      path.join(dirs.configHome, "opencode", "opencode.json"),
      JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          model: "stub/test-model",
          providers: {
            stub: {
              name: "Stub",
              env: ["STUB_API_KEY"],
              package: "@opencode/ai/providers/openai-compatible",
              settings: {
                baseURL: stubLlm.baseUrl,
              },
              models: {
                "test-model": {
                  name: "Test Model",
                  limit: {
                    context: 100000,
                    output: 16000,
                  },
                },
              },
            },
          },
          agents: {
            coordinator: {
              description: "Sandboxed test coordinator",
              prompt: "You are a concise test coordinator.",
            },
          },
        },
        null,
        2,
      ),
    )
    .pipe(
      Effect.mapError(
        (error) =>
          new HarnessError({
            message: `Failed to write opencode.json: ${String(error)}`,
          }),
      ),
    );

  const opencodePort = yield* allocatePort();
  const opencodeUrl = `http://127.0.0.1:${opencodePort}`;

  const opencodeProc = yield* spawnManaged(
    "opencode2",
    opencodeBin,
    ["serve", "--hostname", "127.0.0.1", "--port", String(opencodePort)],
    { cwd: dirs.workspaceDir, env },
  );

  let opencodePassword = "";

  yield* waitUntilReady("opencode2 serve", opencodeProc, () =>
    Effect.gen(function* () {
      const match = /server password (\S+)/.exec(opencodeProc.logs());

      if (match?.[1] === undefined) return false;

      opencodePassword = match[1];

      return yield* probeOk(`${opencodeUrl}/api/session`, {
        authorization: `Basic ${Buffer.from(`opencode:${opencodePassword}`).toString("base64")}`,
      });
    }),
  );

  const opencodeAuth = `Basic ${Buffer.from(`opencode:${opencodePassword}`).toString("base64")}`;

  yield* fs
    .writeFileString(
      path.join(dirs.stateHome, "opencode", "service.json"),
      JSON.stringify({ url: opencodeUrl, password: opencodePassword }),
    )
    .pipe(
      Effect.mapError(
        (error) =>
          new HarnessError({
            message: `Failed to write service.json: ${String(error)}`,
          }),
      ),
    );

  let inboxUrl: string | null = null;

  if (options.inbox === true && plannotatorBin !== null) {
    const inboxProc = yield* spawnManaged(
      "plannotator-inbox",
      plannotatorBin,
      ["inbox", "--no-open"],
      { cwd: dirs.workspaceDir, env },
    );

    yield* waitUntilReady("plannotator inbox", inboxProc, () =>
      Effect.gen(function* () {
        const status = yield* runCommand(
          plannotatorBin,
          ["inbox", "status", "--json"],
          { cwd: dirs.workspaceDir, env, extendEnv: false },
        ).pipe(Effect.option);

        if (Option.isNone(status) || status.value.exitCode !== 0) return false;

        const parsed = Option.flatMap(
          Effect.runSync(
            Effect.try(() => JSON.parse(status.value.stdout.trim())).pipe(
              Effect.option,
            ),
          ),
          decodeInboxStatus,
        );

        if (Option.isNone(parsed)) return false;

        const healthy = yield* probeOk(`${parsed.value.url}/api/inbox/health`);

        if (!healthy) return false;

        inboxUrl = parsed.value.url;

        return true;
      }),
    );
  }

  const serverPort = yield* allocatePort();
  const serverUrl = `http://127.0.0.1:${serverPort}`;

  const serverProc = yield* spawnManaged(
    "upkeep-server",
    upkeepBinary,
    ["serve", "--hostname", "127.0.0.1", "--port", String(serverPort)],
    { cwd: dirs.workspaceDir, env },
  );

  yield* waitUntilReady("upkeep serve", serverProc, () =>
    probeOk(`${serverUrl}/api/health`),
  );

  const browser = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        chromium.launch({
          executablePath,
          headless: true,
          args: ["--no-sandbox", "--disable-gpu"],
        }),
      catch: (error) =>
        new HarnessError({
          message: `Failed to launch Chromium: ${error instanceof Error ? error.message : String(error)}`,
        }),
    }),
    (instance) =>
      Effect.promise(async () => {
        await instance.close().catch(() => undefined);
      }),
  );

  const apiRequest = async (
    apiPath: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${adminToken}`);

    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    const response = await fetch(`${serverUrl}${apiPath}`, {
      ...init,
      headers,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");

      throw new Error(
        `Upkeep API ${init.method ?? "GET"} ${apiPath} failed (${response.status}): ${text}`,
      );
    }

    return response;
  };

  const opencodeRequest = async (
    apiPath: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set("authorization", opencodeAuth);

    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    const response = await fetch(`${opencodeUrl}${apiPath}`, {
      ...init,
      headers,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");

      throw new Error(
        `OpenCode API ${init.method ?? "GET"} ${apiPath} failed (${response.status}): ${text}`,
      );
    }

    return response;
  };

  const openPage: RealHarness["openPage"] = async (pageOptions = {}) => {
    const viewport = viewports[pageOptions.viewport ?? "desktop"];
    const context = await browser.newContext({ viewport });

    await context.addInitScript((token: string) => {
      window.localStorage.setItem("upkeep-admin-token", JSON.stringify(token));
    }, adminToken);

    const page = await context.newPage();
    const pageErrors: Array<string> = [];

    page.on("pageerror", (error) => {
      pageErrors.push(error.message);
    });

    const targetPath = pageOptions.path ?? "/";
    await page.goto(`${serverUrl}${targetPath}`, {
      waitUntil: "domcontentloaded",
    });

    return {
      context,
      page,
      pageErrors,
      close: async () => {
        await context.close();
      },
    };
  };

  const readInboxThread: RealHarness["readInboxThread"] = async (threadId) => {
    const response = await apiRequest("/api/inbox/agent/read_thread", {
      method: "POST",
      body: JSON.stringify({ thread_id: threadId }),
    });

    return response.text();
  };

  const createTask: RealHarness["createTask"] = async (input) => {
    const response = await apiRequest("/api/tasks", {
      method: "POST",
      body: JSON.stringify(input),
    });

    return Schema.decodeUnknownSync(TaskRecord)(await response.json());
  };

  const linkTask: RealHarness["linkTask"] = async (taskId, link) => {
    await apiRequest(`/api/tasks/${encodeURIComponent(taskId)}/links`, {
      method: "POST",
      body: JSON.stringify(link),
    });
  };

  const getTask: RealHarness["getTask"] = async (taskId) => {
    const response = await apiRequest(
      `/api/tasks/${encodeURIComponent(taskId)}`,
    );

    return Schema.decodeUnknownSync(TaskRecord)(await response.json());
  };

  const createOpenCodeSession: RealHarness["createOpenCodeSession"] = async (
    input,
  ) => {
    const response = await opencodeRequest("/api/session", {
      method: "POST",
      body: JSON.stringify({
        title: input.title,
        ...(input.agent !== undefined && { agent: input.agent }),
        ...(input.parentID !== undefined && { parentID: input.parentID }),
        ...(input.metadata !== undefined && { metadata: input.metadata }),
        location: { directory: dirs.workspaceDir },
      }),
    });

    const decoded = Schema.decodeUnknownSync(SessionData)(
      await response.json(),
    );

    return {
      id: decoded.data.id,
      title: decoded.data.title ?? input.title,
    };
  };

  const sendOpenCodePrompt: RealHarness["sendOpenCodePrompt"] = async (
    sessionId,
    text,
  ) => {
    await opencodeRequest(
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: "POST",
        body: JSON.stringify({ text }),
      },
    );

    const deadline = Date.now() + 15_000;

    while (Date.now() < deadline) {
      const response = await apiRequest(
        `/api/chat?session=${encodeURIComponent(sessionId)}`,
      );

      const decoded = Schema.decodeUnknownSync(ChatMessageList)(
        await response.json(),
      );

      const hasReply = decoded.messages.some(
        (message) =>
          message.role === "assistant" &&
          message.parts.some(
            (part) =>
              part.kind === "text" && (part.text ?? "").includes("Stub reply:"),
          ),
      );

      if (hasReply && decoded.working !== true) return;

      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }

    throw new Error(
      `Timed out waiting for stub assistant reply in OpenCode session ${sessionId}`,
    );
  };

  const sendInboxMessage: RealHarness["sendInboxMessage"] = async (input) => {
    if (plannotatorBin === null || inboxUrl === null) {
      throw new Error("Throwaway Plannotator Inbox is not started.");
    }

    const result = await Effect.runPromise(
      runCommand(
        plannotatorBin,
        [
          "inbox",
          "call",
          "send_message",
          JSON.stringify({
            subject: input.subject,
            body: input.body,
            thread: input.thread,
          }),
        ],
        { cwd: dirs.workspaceDir, env, extendEnv: false },
      ).pipe(Effect.provide(BunServices.layer)),
    );

    if (result.exitCode !== 0) {
      throw new Error(`plannotator inbox call failed: ${result.stderr}`);
    }

    return Schema.decodeUnknownSync(InboxSendResult)(
      JSON.parse(result.stdout.trim()),
    );
  };

  return {
    root,
    workspaceDir: dirs.workspaceDir,
    adminToken,
    serverUrl,
    opencodeUrl,
    inboxUrl,
    stubLlm,
    browser,
    openPage,
    readInboxThread,
    createTask,
    linkTask,
    getTask,
    createOpenCodeSession,
    sendOpenCodePrompt,
    sendInboxMessage,
  };
});

/** Start an isolated real-world test harness; call `harness.close()` in teardown. */
export const startRealHarness = async (
  options: HarnessOptions = {},
): Promise<RealHarness> => {
  const scope = Effect.runSync(Scope.make());

  try {
    const started = await Effect.runPromise(
      startHarnessScoped(options).pipe(
        Scope.provide(scope),
        Effect.provide(BunServices.layer),
      ),
    );

    return {
      ...started,
      close: async () => {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      },
    };
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
};
