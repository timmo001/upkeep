/**
 * The dashboard's state: the admin token, the Upkeep API as atoms, and the
 * route from the page's path. Everything resolves against the page's base, so
 * it works at `/` and under Home Assistant ingress alike.
 */
import { BrowserKeyValueStore } from "@effect/platform-browser";
import { Api, type Domain, type Reports } from "@upkeep/api";
import {
  Cause,
  Data,
  Deferred,
  Duration,
  Effect,
  FiberHandle,
  FiberMap,
  Layer,
  Match,
  Option,
  Predicate,
  Queue,
  Schedule,
  Schema,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
} from "effect/http";
import { HttpApiMiddleware } from "effect/http-api";
import { AsyncResult, Atom, AtomHttpApi, Reactivity } from "effect/reactivity";
import {
  emptyCapturePrefill,
  parseCaptureQuery,
  selectedChat,
  type CapturePrefill,
} from "./capture.ts";
import {
  activeToolOf,
  type ChatLivePart,
  livePartToChatPart,
  mergeChat,
  promotePartsToMessages,
  upsertReasoning,
  upsertText,
  upsertTool,
} from "./chat-merge.ts";
import { runHref } from "./hrefs.ts";
import { update, versioned } from "./update.ts";

const storage = Atom.runtime(BrowserKeyValueStore.layerLocalStorage);

/** The admin token, kept in the browser. Empty until someone signs in. */
export const token = Atom.kvs({
  runtime: storage,
  key: "upkeep-admin-token",
  schema: Schema.String,
  defaultValue: () => "",
});

const apiBaseOverride = (): string | undefined => {
  const value = sessionStorage.getItem("upkeep-api-base");

  return value !== null && value !== "" ? value : undefined;
};

export class UpkeepApi extends AtomHttpApi.Service<UpkeepApi>()(
  "@upkeep/dashboard/UpkeepApi",
  {
    api: Api.Api,
    httpClient: (get) => {
      const bearer: HttpApiMiddleware.HttpApiMiddlewareClient<
        never,
        never,
        never
      > = ({ next, request }) =>
        next(HttpClientRequest.bearerToken(request, get(token)));

      return Layer.mergeAll(
        FetchHttpClient.layer,
        HttpApiMiddleware.layerClient(Api.AdminAuthorization, bearer),
        HttpApiMiddleware.layerClient(Api.WorkerAuthorization, bearer),
      );
    },
    baseUrl: (apiBaseOverride() ?? new URL(".", document.baseURI).href).replace(
      /\/$/,
      "",
    ),
    // Covers the server restarting, so a poll doesn't show an error.
    transformClient: (http) =>
      HttpClient.retryTransient(versioned(http), {
        schedule: Schedule.exponential("250 millis"),
        times: 5,
      }),
  },
) {}

const runsKey = ["runs"];

const inboxKey = ["inbox"];

const attentionKey = ["attention"];

const attentionDetailKey = ["attention-detail"];

const catchUpKey = ["catch-up"];

const reportsKey = ["reports"];

const skillsKey = ["skills"];

const workersKey = ["workers"];

/** Which sessions are working, on any machine: the session lists and task sessions show it. */
const sessionsKey = ["sessions"];

const themeKey = ["theme"];

const settingsKey = ["settings"];

const adminTokensKey = ["admin-tokens"];

/** Admin tokens registered on the server, for Settings' Phone & tokens list. */
export const adminTokens = UpkeepApi.query("tokens", "list", {
  params: { scope: "admin" },
  reactivityKeys: adminTokensKey,
});

/** Revoke an admin token by name and refresh the list. */
export const revokeAdminToken = UpkeepApi.runtime.fn((name: string) =>
  UpkeepApi.use((client) =>
    client.tokens.remove({ params: { scope: "admin", name } }),
  ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(adminTokensKey))),
);

/** Refresh the admin tokens list after pairing or revoking. */
export const refreshAdminTokens = UpkeepApi.runtime.fn(() =>
  Reactivity.invalidate(adminTokensKey),
);

const releasesKey = ["releases"];

const timelineKey = ["timeline"];

const schedulesKey = ["schedules"];

const shepherdKey = ["shepherd"];

const tasksKey = ["tasks"];

const chatKey = ["chat"];

const issuesKey = ["issues"];

const inboxPairingsKey = ["inbox-pairings"];

const inboxThreadsKey = ["inbox-threads"];

const inboxThreadKey = ["inbox-thread"];

/** Requests that couldn't be made or understood are defects, as in queries. */
const asDefects = <A, E, R>(
  effect: Effect.Effect<
    A,
    E | HttpClientError.HttpClientError | Schema.SchemaError,
    R
  >,
) =>
  Effect.catchIf(
    effect,
    (error) =>
      Schema.isSchemaError(error) || HttpClientError.isHttpClientError(error),
    (error) => Effect.die(error),
  );

export const jobs = UpkeepApi.query("jobs", "list", {
  reactivityKeys: runsKey,
});

/** Each worker's agents, as it last told the server. */
export const agents = UpkeepApi.query("jobs", "agents", {
  reactivityKeys: workersKey,
});

/**
 * The worker on the machine the dashboard is open on, as the server can tell
 * from where the page and the workers call it from, for launching there.
 */
export const here = UpkeepApi.query("jobs", "here", {
  reactivityKeys: workersKey,
});

/**
 * Upkeep's one status, as the CLI, the bar and the OpenCode footer show it:
 * how it is, what needs you, the parked jobs and the live workers.
 */
export const status = UpkeepApi.query("status", "get", {
  reactivityKeys: [...runsKey, ...skillsKey, ...releasesKey, ...workersKey],
});

/** The server's version and since when it runs it, for the version drawer. */
export const serverVersion = UpkeepApi.query("system", "version", {});

/** The desktop's Omarchy theme, as a worker last sent it, for the picker. */
export const desktopTheme = UpkeepApi.query("theme", "get", {
  reactivityKeys: themeKey,
});

/** The chat display settings as the server has them. */
export const serverChatSettings = UpkeepApi.query("settings", "get", {
  reactivityKeys: settingsKey,
});

/** Keep the chat display settings on the server, for every device. */
export const saveChatSettings = UpkeepApi.runtime.fn(
  (payload: Domain.ChatSettings) =>
    UpkeepApi.use((client) => client.settings.put({ payload })).pipe(asDefects),
);

/** One device's notification settings as the server has them, by its push client id. */
export const notificationSettings = Atom.family((client: string) =>
  UpkeepApi.query("settings", "notifications", { params: { client } }),
);

/** Keep one device's notification settings on the server. */
export const saveNotificationSettings = UpkeepApi.runtime.fn(
  ({
    client,
    settings,
  }: {
    readonly client: string;
    readonly settings: Domain.NotificationSettings;
  }) =>
    UpkeepApi.use((api) =>
      api.settings.putNotifications({ params: { client }, payload: settings }),
    ).pipe(asDefects),
);

/** How many runs each list, and each older page of it, holds. */
export const runsPage = 50;

/** The latest runs, of every job or one. */
export const runs = Atom.family((job: string) =>
  UpkeepApi.query("runs", "list", {
    query: job === "" ? { limit: runsPage } : { job, limit: runsPage },
    reactivityKeys: runsKey,
  }),
);

/**
 * The latest runs of every job in one state, such as the ones running now
 * for the Home page, so a long run isn't lost under newer ones.
 */
export const runsIn = Atom.family((state: Domain.RunState) =>
  UpkeepApi.query("runs", "list", {
    query: { state, limit: runsPage },
    reactivityKeys: runsKey,
  }),
);

/**
 * A local day, `YYYY-MM-DD`, as the times it runs from and up to, so a day
 * that a clock change makes shorter or longer still covers all of it.
 */
export const dayRange = (day: string) => {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);

  return {
    since: new Date(year, month - 1, date).getTime(),
    until: new Date(year, month - 1, date + 1).getTime(),
  };
};

/** The query for one local day's runs, or none for every day. */
const dayQuery = (day: string) => (day === "" ? {} : dayRange(day));

/** The query part that keeps only failures nothing has settled yet. */
const openQuery = (open: boolean) => (open ? { open: "true" as const } : {});

/**
 * The latest runs of one local day (or every day when empty), of every job or
 * one, and only the failures still open when asked, keyed by all three as
 * `job\nday\nopen`. Refreshed by the server's changes, as today's still move.
 */
export const runsOn = Atom.family((key: string) => {
  const [job = "", day = "", open = ""] = key.split("\n");

  const query = {
    limit: runsPage,
    ...dayQuery(day),
    ...openQuery(open === "open"),
  };

  return UpkeepApi.query("runs", "list", {
    query: job === "" ? query : { ...query, job },
    reactivityKeys: runsKey,
  });
});

/** The key `runsOn` takes. None of the parts holds a line break. */
export const runsOnKey = (job: string, day: string, open: boolean) =>
  `${job}\n${day}\n${open ? "open" : ""}`;

/**
 * A page of older runs, of every job or one, queued before the run `before`,
 * in one of the states when any are given and on the day when one is, loaded
 * as a list of runs scrolls. Keyed by all of them, as a family takes one key
 * (see `olderRunsKey`). Not refreshed by the server's changes: runs this old
 * have finished, and the latest page keeps up with the rest.
 */
export const olderRuns = Atom.family((key: string) => {
  const [job = "", before = "", states = "", day = "", open = ""] =
    key.split("\n");

  const query = {
    before,
    limit: runsPage,
    ...dayQuery(day),
    ...openQuery(open === "open"),
  };

  const withStates = states === "" ? query : { ...query, states };

  return UpkeepApi.query("runs", "list", {
    query: job === "" ? withStates : { ...withStates, job },
  });
});

/**
 * The key `olderRuns` takes: the job, the run to load before, the states to
 * keep (all of them when empty), so a list filtered by state pages through
 * only the runs it shows, the day, or every day when empty, and whether to
 * keep only the failures still open. None of them holds a line break.
 */
export const olderRunsKey = (
  job: string,
  before: string,
  states: ReadonlyArray<string>,
  day: string,
  open: boolean,
) => `${job}\n${before}\n${states.join(",")}\n${day}\n${open ? "open" : ""}`;

/** The tracked repositories, with their titles and jobs. */
export const repos = UpkeepApi.query("repos", "list", {
  reactivityKeys: inboxKey,
});

/**
 * Name a tracked repository by hand, or clear its name with null so a
 * worker's name or its README title shows again.
 */
export const renameRepo = UpkeepApi.runtime.fn(
  ({ repo, name }: { readonly repo: string; readonly name: string | null }) => {
    const [owner = "", rest = ""] = repo.split("/");

    return UpkeepApi.use((client) =>
      client.repos.rename({ params: { owner, name: rest }, payload: { name } }),
    ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(inboxKey)));
  },
);

/** The Attention page: every item by section, and what moved lately. */
export const attention = UpkeepApi.query("attention", "get", {
  reactivityKeys: [...attentionKey, ...runsKey],
});

/**
 * An Attention item's page, by its URL: the detail last read, which a worker
 * reads again when it's from before the item's last change. A worker's read
 * landing, or the item changing, fetches it again.
 */
export const attentionDetail = Atom.family((url: string) =>
  UpkeepApi.query("attention", "detail", {
    query: { url },
    reactivityKeys: [...attentionDetailKey, ...attentionKey],
  }),
);

/**
 * Whether a page can be framed in a link tab, asked of the server once per
 * address since the browser can't read another site's headers.
 */
export const linkFraming = Atom.family((url: string) =>
  UpkeepApi.query("links", "framing", { query: { url } }),
);

/**
 * The Catch up page from `from` (milliseconds, as a string), or from each
 * context's mark with an empty key. What it reads moves with the timeline,
 * the Attention page and runs, so their changes refresh it too.
 */
export const catchUp = Atom.family((from: string) =>
  UpkeepApi.query("catchUp", "get", {
    query: from === "" ? {} : { from: Number(from) },
    reactivityKeys: [
      ...catchUpKey,
      ...timelineKey,
      ...attentionKey,
      ...runsKey,
    ],
  }),
);

/** Mark work, personal or both caught up, as of when the page was put together. */
export const caughtUp = UpkeepApi.runtime.fn((payload: Api.CaughtUp) =>
  UpkeepApi.use((client) => client.catchUp.caughtUp({ payload })).pipe(
    asDefects,
    Effect.ensuring(Reactivity.invalidate(catchUpKey)),
  ),
);

/**
 * Read the page again at once, and have the server bring it up to date in
 * the background, which shows as its runs finish.
 */
export const refreshCatchUp = UpkeepApi.runtime.fn(() =>
  Reactivity.invalidate(catchUpKey).pipe(
    Effect.andThen(
      UpkeepApi.use((client) => client.catchUp.refresh()).pipe(asDefects),
    ),
    Effect.ensuring(Reactivity.invalidate(runsKey)),
  ),
);

/**
 * Open an agent on a Catch up section, or one group or Needs doing now item
 * in it, on the worker given.
 */
export const startCatchUpAgent = UpkeepApi.runtime.fn(
  (payload: {
    readonly worker: string;
    readonly section: string;
    readonly key: string | null;
  }) =>
    UpkeepApi.use((client) =>
      client.attention.command({
        payload: { kind: "catch-up-agent", ...payload, prompt: null },
      }),
    ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(runsKey))),
);

/**
 * Opening the Attention page: note the visit, so releases seen since the one
 * before show as new, then queue a collection when the last is old.
 */
export const openAttention = UpkeepApi.runtime.fn(() =>
  UpkeepApi.use((client) =>
    client.attention.looked().pipe(Effect.andThen(client.attention.refresh())),
  ).pipe(
    asDefects,
    Effect.ensuring(Reactivity.invalidate([...attentionKey, ...runsKey])),
  ),
);

/**
 * Hide an attention item until anything about it changes, hide it for good,
 * or show it.
 */
export const hideAttention = UpkeepApi.runtime.fn(
  (payload: { readonly url: string; readonly hide: Api.AttentionHide }) =>
    UpkeepApi.use((client) => client.attention.hide({ payload })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate(attentionKey)),
    ),
);

/** Mark a notification read on GitHub, through a worker. */
export const markNotificationRead = UpkeepApi.runtime.fn((thread: string) =>
  UpkeepApi.use((client) =>
    client.attention.command({ payload: { kind: "mark-read", thread } }),
  ).pipe(
    asDefects,
    Effect.ensuring(Reactivity.invalidate([...attentionKey, ...runsKey])),
  ),
);

/**
 * Review, comment on or merge an Attention item as you, through a worker.
 * The same command still waiting is the one returned.
 */
export const actOnItem = UpkeepApi.runtime.fn(
  (
    payload: Extract<
      Domain.Command,
      { readonly kind: "review" | "comment" | "merge" }
    >,
  ) =>
    UpkeepApi.use((client) => client.attention.command({ payload })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate(runsKey)),
    ),
);

/** Open a pull request's review in Plannotator, on the worker given. */
export const plannotatorReview = UpkeepApi.runtime.fn(
  (payload: { readonly worker: string; readonly url: string }) =>
    UpkeepApi.use((client) =>
      client.attention.command({
        payload: { kind: "plannotator-review", ...payload },
      }),
    ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(runsKey))),
);

/** Open an agent on an item, on the worker given, in the repository given. */
export const startAgent = UpkeepApi.runtime.fn(
  (payload: {
    readonly worker: string;
    readonly url: string;
    readonly repo: string;
    readonly prompt: string | null;
  }) =>
    UpkeepApi.use((client) =>
      client.attention.command({
        payload: { kind: "start-agent", ...payload },
      }),
    ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(runsKey))),
);

/*
 * The requests below that a button's `ActionTracker` follows are families,
 * one atom for each row the tracker keys them by. Setting a request atom
 * again interrupts the request it was making, and the tracker reads its
 * answer from the atom, so rows sharing one would cancel each other's
 * requests and take each other's answers.
 */

/**
 * Bring a worker's session or Herdr pane to the front on `worker`: a pane
 * worker is focused with `herdr agent focus` (through `herdr --machine` when
 * remote), and a headless session opens in a pane attached to
 * `opencode --session <id>`, over SSH when it's on another machine, and
 * focuses that.
 */
export const openSession = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn(
    (payload: {
      readonly worker: string;
      readonly session?: string;
      readonly pane?: string;
      readonly machine?: string | null;
      readonly directory?: string;
      readonly title?: string;
    }) =>
      UpkeepApi.use((client) =>
        client.attention.command({
          payload: { kind: "open-session", ...payload },
        }),
      ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(runsKey))),
  ),
);

/**
 * Answer a permission prompt an agent waits on: allow it once or always, or
 * deny it. The machine it waits on carries it out, and it leaves Needs you.
 */
export const answerPrompt = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn((payload: Api.PromptAnswer) =>
    UpkeepApi.use((client) => client.status.answerPrompt({ payload })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate(runsKey)),
    ),
  ),
);

/**
 * Have an agent's session that left work for you ask you what it needs in
 * the Plannotator Inbox, resumed in the background on the worker given.
 */
export const askInbox = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn(
    (payload: {
      readonly worker: string;
      readonly session: string;
      readonly directory: string;
      readonly title: string;
      readonly run: string;
    }) =>
      UpkeepApi.use((client) =>
        client.attention.command({
          payload: { kind: "ask-inbox", ...payload },
        }),
      ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(runsKey))),
  ),
);

/** Tell the context agent something about an item. */
export const commentAttention = UpkeepApi.runtime.fn(
  (payload: { readonly url: string; readonly text: string }) =>
    UpkeepApi.use((client) => client.attention.comment({ payload })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate([...attentionKey, ...runsKey])),
    ),
);

/** Every note the agents read, for each repository, Upkeep and attention. */
export const notes = UpkeepApi.query("notes", "list", {
  reactivityKeys: attentionKey,
});

const notesChanged = Reactivity.invalidate([...attentionKey, ...inboxKey]);

/** Keep a note for the agents working on a repository, Upkeep or attention. */
export const addNote = UpkeepApi.runtime.fn(
  (payload: {
    readonly scope: string;
    readonly text: string;
    readonly expiresAt: number | null;
  }) =>
    UpkeepApi.use((client) => client.notes.add({ payload })).pipe(
      asDefects,
      Effect.ensuring(notesChanged),
    ),
);

export const editNote = UpkeepApi.runtime.fn(
  ({
    id,
    ...payload
  }: {
    readonly id: string;
    readonly text: string;
    readonly expiresAt: number | null;
  }) =>
    UpkeepApi.use((client) =>
      client.notes.edit({ params: { id }, payload }),
    ).pipe(asDefects, Effect.ensuring(notesChanged)),
);

export const removeNote = UpkeepApi.runtime.fn((id: string) =>
  UpkeepApi.use((client) => client.notes.remove({ params: { id } })).pipe(
    asDefects,
    Effect.ensuring(notesChanged),
  ),
);

/** Keep a note an agent said is out of date. */
export const keepNote = UpkeepApi.runtime.fn((id: string) =>
  UpkeepApi.use((client) => client.notes.keep({ params: { id } })).pipe(
    asDefects,
    Effect.ensuring(notesChanged),
  ),
);

const backupsKey = ["backups"];

/** The backups of the store kept on the server, newest first. */
export const backups = UpkeepApi.query("backups", "list", {
  reactivityKeys: backupsKey,
});

/** Something to do with the backups, from the Backups panel. */
export type BackupAction =
  | { readonly kind: "make" }
  | { readonly kind: "download"; readonly name: string }
  | { readonly kind: "remove"; readonly name: string }
  | { readonly kind: "restore"; readonly name: string };

/** How a backup action went, to show beside the list. */
export interface BackupOutcome {
  readonly tone: "success" | "danger";
  readonly message: string;
  /** Whether the server is starting again on a restored store. */
  readonly restarting: boolean;
}

const outcome = (message: string, restarting = false): BackupOutcome => ({
  tone: "success",
  message,
  restarting,
});

/** Save what's at `path` under the page's base as a file, without leaving it. */
const saveFile = (path: string) =>
  Effect.sync(() => {
    const link = document.createElement("a");

    link.href = new URL(path, document.baseURI).href;
    link.download = "";
    link.click();
  });

/**
 * Make, download, remove or restore a backup. A backup that can't be made or
 * restored, or isn't there, comes back as a message rather than a failure.
 */
export const backupAction = UpkeepApi.runtime.fn((action: BackupAction) =>
  UpkeepApi.use((client) => {
    switch (action.kind) {
      case "make":
        return client.backups
          .create()
          .pipe(
            Effect.map((made) =>
              outcome(`Made ${made.name}. Download it to keep it elsewhere.`),
            ),
          );
      case "download":
        return client.backups.link({ params: { name: action.name } }).pipe(
          Effect.tap(({ path }) => saveFile(path)),
          Effect.as(outcome(`Downloading ${action.name}`)),
        );
      case "remove":
        return client.backups
          .remove({ params: { name: action.name } })
          .pipe(Effect.as(outcome(`Deleted ${action.name}`)));
      case "restore":
        return client.backups
          .restore({ params: { name: action.name } })
          .pipe(
            Effect.as(
              outcome(
                `Restoring ${action.name}. The server is starting again on it.`,
                true,
              ),
            ),
          );
    }
  }).pipe(
    Effect.catchTag(["BackupError", "UnknownBackup"], (error) =>
      Effect.succeed<BackupOutcome>({
        tone: "danger",
        message: error.message,
        restarting: false,
      }),
    ),
    asDefects,
    Effect.ensuring(Reactivity.invalidate(backupsKey)),
  ),
);

/**
 * Send a backup file from this device to restore, as the admin with `bearer`,
 * telling `progress` how much is sent. Ends with why it failed, or nothing
 * once the server has it. Not through fetch, which can't tell how much of a
 * file is sent.
 */
export const uploadBackup = (
  file: File,
  bearer: string,
  progress: (sent: number) => void,
) =>
  new Promise<string | undefined>((resolve) => {
    const request = new XMLHttpRequest();

    request.open("POST", new URL("api/backups/restore", document.baseURI));
    request.setRequestHeader("content-type", "application/octet-stream");
    request.setRequestHeader("authorization", `Bearer ${bearer}`);

    for (const [name, value] of Object.entries(update.headers)) {
      request.setRequestHeader(name, value);
    }

    request.upload.addEventListener("progress", (event) =>
      progress(event.loaded),
    );
    request.addEventListener("load", () =>
      resolve(
        request.status < 300
          ? undefined
          : Option.match(decodeFailure(request.responseText), {
              onNone: () => `The server said ${request.status}`,
              onSome: (failure) => failure.message,
            }),
      ),
    );
    request.addEventListener("error", () =>
      resolve("The upload stopped before the server had it all"),
    );
    request.send(file);
  });

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ message: Schema.String })),
);

/** Wait for the server to answer again after it restarts. */
export const serverBack = async () => {
  // It answers for a moment before it stops
  await new Promise((resolve) => setTimeout(resolve, 2000));

  for (;;) {
    const up = await fetch(new URL("api/health", document.baseURI)).then(
      (response) => response.ok,
      () => false,
    );

    if (up) return;

    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
};

/** Coordinator tasks: open only by default, or every task with `all`. */
export const tasks = Atom.family((all: boolean) =>
  UpkeepApi.query("tasks", "list", {
    query: all ? { all: "true" } : {},
    reactivityKeys: tasksKey,
  }),
);

/** Resolved OpenCode sessions linked across tasks, for worker titles and live states. */
export const taskSessions = UpkeepApi.query("tasks", "sessions", {
  reactivityKeys: [...tasksKey, ...sessionsKey],
});

/** One coordinator task, by its ID, with every link attached to it. */
export const task = Atom.family((id: string) =>
  UpkeepApi.query("tasks", "get", {
    params: { id },
    reactivityKeys: tasksKey,
  }),
);

/** Change a coordinator task's title, state or one-line summary. */
export const editTask = UpkeepApi.runtime.fn(
  ({ id, ...payload }: Api.TaskEdit & { readonly id: string }) =>
    UpkeepApi.use((client) =>
      client.tasks.edit({ params: { id }, payload }),
    ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(tasksKey))),
);

/** Delete a coordinator task for good; what's linked to it stays. */
export const removeTask = UpkeepApi.runtime.fn((id: string) =>
  UpkeepApi.use((client) => client.tasks.remove({ params: { id } })).pipe(
    asDefects,
    Effect.ensuring(Reactivity.invalidate(tasksKey)),
  ),
);

export type { ChatLivePart };

/** The chat with the general agent as the page shows it. */
export interface ChatView {
  /** The chat as last read, or null while the agent can't be reached. */
  readonly chat: Api.Chat | null;
  /** Why the agent can't be reached, such as OpenCode not running. */
  readonly unavailable: string | null;
  /** Live parts streaming into the active turn before the server history catches up. */
  readonly liveParts: ReadonlyArray<ChatLivePart>;
  readonly working: boolean;
  /** When the current working stretch began, in milliseconds, for the ticking elapsed timer. */
  readonly workingSince: number | null;
  /** The tool currently running or streaming, for the status lane. */
  readonly activeTool: string | null;
}

/** What reading the chat fails with, other than the agent being out of reach. */
type ChatLoadError =
  Api.Unauthorized | HttpClientError.HttpClientError | Schema.SchemaError;

/** Encode a `(session, machine)` pair as the `Atom.family` key for chat atoms. */
export const chatTargetKey = (session: string, machine = "") =>
  machine === "" ? session : `${machine}\0${session}`;

/** Decode a chat target key back into `{ session, machine }`. */
export const parseChatTarget = (
  key: string,
): { readonly session: string; readonly machine: string } => {
  const split = key.indexOf("\0");

  return split === -1
    ? { machine: "", session: key }
    : { machine: key.slice(0, split), session: key.slice(split + 1) };
};

/** Client-side per-session cache so switching sessions shows the cached view at once. */
const chatCache = new Map<string, ChatView>();

const saveChatCache = (targetKey: string, view: ChatView) => {
  chatCache.set(targetKey, view);

  const resolved = view.chat?.session;

  if (resolved !== null && resolved !== undefined) {
    const resolvedKey = chatTargetKey(resolved.id, resolved.machine);

    if (resolvedKey !== targetKey) chatCache.set(resolvedKey, view);

    // Capture opens its session by id alone, so it finds the cache too
    if (resolved.id !== targetKey) chatCache.set(resolved.id, view);
  }
};

interface LocalUserMessage {
  readonly session?: string;
  readonly machine?: string;
  readonly text: string;
  readonly files: ReadonlyArray<Api.ChatAttachment>;
  readonly at: number;
}

const localSentListeners = new Set<(sent: LocalUserMessage) => void>();

const notifyLocalSent = (sent: LocalUserMessage) => {
  for (const listener of localSentListeners) listener(sent);
};

/** Schedule a flush on the next animation frame (or 16ms timer when hidden). */
const scheduleFrame = (fn: () => void): (() => void) => {
  if (document.visibilityState === "visible") {
    const id = window.requestAnimationFrame(fn);

    return () => window.cancelAnimationFrame(id);
  }

  const id = window.setTimeout(fn, 16);

  return () => window.clearTimeout(id);
};

const withChatMessages = (
  current: Api.Chat,
  messages: ReadonlyArray<Api.ChatMessage>,
  working = current.working,
): Api.Chat => ({
  session: current.session,
  working,
  messages,
  sessions: current.sessions,
  projects: current.projects,
});

/**
 * The chat with its session's state following a `Working` event as it
 * arrives, so the Session panel never reads a turn's state from before it
 * started. A turn that ends leaves an outcome, which the server reads as
 * finished; a blocked session stays blocked until its prompt is answered.
 */
const withSessionWorking = (
  current: Api.Chat,
  working: boolean,
  at: number,
): Api.Chat => {
  const session = current.session;

  if (session === null || session.archived) return current;

  const state: Api.ChatSessionState = working
    ? session.state === "blocked"
      ? "blocked"
      : "working"
    : "finished";

  if (session.state === state) return current;

  return {
    session: { ...session, state, stateSince: at },
    working: current.working,
    messages: current.messages,
    sessions: current.sessions,
    projects: current.projects,
  };
};

/**
 * A preview's chat key: its target, and how many of the latest messages of
 * each kind it reads, so a preview reads a few messages and nothing else.
 */
export const chatPreviewKey = (target: string, limit: number) =>
  `${target}\u0001${limit}`;

/** Split a chat key into its target and, for a preview, its message limit. */
const parseChatKey = (
  key: string,
): { readonly target: string; readonly limit: number | undefined } => {
  const split = key.indexOf("\u0001");

  return split === -1
    ? { target: key, limit: undefined }
    : { target: key.slice(0, split), limit: Number(key.slice(split + 1)) };
};

/** How long a dropped events connection waits before trying again. */
const followRetry = Duration.seconds(3);

/** One chat atom following a target's events. */
interface ChatFollower {
  readonly target: string;
  /** Whether the connection carries the target yet. */
  covered: boolean;
  readonly ready: Deferred.Deferred<void, ChatLoadError>;
  readonly queue: Queue.Queue<Api.ChatEvent, ChatLoadError | Cause.Done>;
}

/** One `/api/chat/events` connection, for one set of targets. */
interface ChatConnection {
  readonly id: number;
  readonly targets: ReadonlySet<string>;
  /** The targets whose first `Changed` it has sent. */
  readonly seen: Set<string>;
  /** Targets handed over from the connection before it, whose followers missed nothing. */
  readonly quiet: ReadonlySet<string>;
}

/**
 * The page's one chat events connection, which every chat it shows follows:
 * the main chat and each worker preview, so a browser's few connections per
 * host aren't spent on chats. Chats start and stop following together (a
 * drawer's previews as it opens or closes), and when the set changes it opens
 * a connection for the new set and hands over once that one is carrying
 * events, so nothing is missed and nobody reads again. When a connection
 * drops, the next one's `Changed` has each follower read again.
 */
const chatEvents = Atom.keepAlive(
  UpkeepApi.runtime.atom(
    UpkeepApi.use((client) =>
      Effect.gen(function* () {
        const followers = new Set<ChatFollower>();
        const connections = yield* FiberMap.make<number>();
        const runConnection = yield* FiberMap.runtime(connections)();
        const runLater = yield* FiberHandle.makeRuntime<never>();
        let active: ChatConnection | null = null;
        let next: ChatConnection | null = null;
        let ids = 0;

        const stop = (connection: ChatConnection | null) => {
          if (connection !== null)
            Effect.runFork(FiberMap.remove(connections, connection.id));
        };

        const deliver = (
          connection: ChatConnection,
          frame: Api.ChatStreamEvent,
        ) => {
          // The new connection carries events now, so the old one goes
          if (connection === next) {
            stop(active);
            active = connection;
            next = null;
          }

          if (connection !== active) return;

          const target = chatTargetKey(frame.session, frame.machine);

          if (
            Predicate.isTagged(frame.event, "Changed") &&
            !connection.seen.has(target)
          ) {
            connection.seen.add(target);

            for (const follower of followers) {
              if (follower.target !== target) continue;

              if (!follower.covered) {
                follower.covered = true;
                Deferred.doneUnsafe(follower.ready, Effect.void);
              } else if (!connection.quiet.has(target))
                Queue.offerUnsafe(follower.queue, frame.event);
            }

            return;
          }

          for (const follower of followers)
            if (follower.target === target && follower.covered)
              Queue.offerUnsafe(follower.queue, frame.event);
        };

        /** Open a connection for the targets followed now, unless the latest already has them. */
        const reconcile = () => {
          const wanted = new Set([...followers].map((each) => each.target));
          const latest = next ?? active;

          if (
            latest !== null &&
            latest.targets.size === wanted.size &&
            [...wanted].every((target) => latest.targets.has(target))
          )
            return;

          stop(next);
          next = null;

          if (wanted.size === 0) {
            stop(active);
            active = null;

            return;
          }

          const previous = active;

          const connection: ChatConnection = {
            id: ids++,
            targets: wanted,
            seen: new Set(),
            quiet: new Set(
              [...(previous?.seen ?? [])].filter((target) =>
                wanted.has(target),
              ),
            ),
          };

          if (previous === null) active = connection;
          else next = connection;

          runConnection(
            connection.id,
            client.chat
              .events({
                query: { targets: [...wanted].map(parseChatTarget) },
              })
              .pipe(
                Effect.flatMap((stream) =>
                  Stream.runForEach(stream, (frame) =>
                    Effect.sync(() => deliver(connection, frame)),
                  ),
                ),
                Effect.catchTag("Unauthorized", (error) =>
                  Effect.sync(() => refuse(connection, error)),
                ),
                Effect.catchCause(() => Effect.void),
                Effect.andThen(Effect.sync(() => lost(connection))),
              ),
          );
        };

        // Chats that start or stop following together, such as a drawer's
        // previews as it opens or closes, change the connection once
        let settling = false;

        const settle = () => {
          if (settling) return;

          settling = true;

          queueMicrotask(() => {
            settling = false;
            reconcile();
          });
        };

        /** A connection ended: try again shortly, and have the next one's `Changed` read everything again. */
        const lost = (connection: ChatConnection) => {
          if (connection === next) next = null;
          else if (connection === active) active = null;
          else return;

          runLater(
            Effect.sleep(followRetry).pipe(
              Effect.andThen(Effect.sync(reconcile)),
            ),
          );
        };

        /** The server refused the token: every follower fails with that, as its own read would. */
        const refuse = (
          connection: ChatConnection,
          error: Api.Unauthorized,
        ) => {
          if (connection !== active && connection !== next) return;

          for (const follower of followers) {
            Deferred.doneUnsafe(follower.ready, Effect.fail(error));
            Queue.failCauseUnsafe(follower.queue, Cause.fail(error));
          }

          stop(active);
          stop(next);
          active = null;
          next = null;
        };

        /**
         * Follow `target`'s events for as long as the scope lasts. Ready once
         * the connection carries them, so a read after it misses nothing.
         */
        const follow = Effect.fnUntraced(function* (target: string) {
          const follower: ChatFollower = {
            target,
            covered: active?.seen.has(target) ?? false,
            ready: yield* Deferred.make<void, ChatLoadError>(),
            queue: yield* Queue.unbounded<
              Api.ChatEvent,
              ChatLoadError | Cause.Done
            >(),
          };

          if (follower.covered)
            Deferred.doneUnsafe(follower.ready, Effect.void);

          followers.add(follower);

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              followers.delete(follower);
              settle();
            }),
          );

          settle();

          yield* Deferred.await(follower.ready);

          return Stream.fromQueue(follower.queue);
        });

        return { follow };
      }),
    ),
  ),
);

/**
 * One session's chat view as read from the server, keyed by session ID
 * (empty string = default coordinator session), kept up incrementally:
 * - Text, reasoning and tool deltas are batched per animation frame.
 * - Ending a part or finishing a turn promotes streamed parts into the
 *   transcript locally with zero `chat.get` reload.
 * - Full reloads run only on initial load, reconnect or explicit mutations,
 *   coalesced and merged to preserve object identity for unchanged turns.
 */
const chatLoaded = Atom.family((targetKey: string) =>
  UpkeepApi.runtime.atom((get) =>
    Stream.unwrap(
      UpkeepApi.use((client) =>
        Effect.gen(function* () {
          const reactivity = yield* Reactivity.Reactivity;
          const { target, limit } = parseChatKey(targetKey);

          const { session: sessionId, machine: targetMachine } =
            parseChatTarget(target);

          const query = {
            ...(sessionId !== "" && { session: sessionId }),
            ...(targetMachine !== "" && { machine: targetMachine }),
            ...(limit !== undefined && { limit }),
          };

          const load = (before: ChatView | null) =>
            client.chat.get({ query }).pipe(
              Effect.map((read): ChatView => {
                const merged = mergeChat(before?.chat ?? null, read);

                return {
                  chat: merged,
                  unavailable: null,
                  liveParts: before?.liveParts ?? [],
                  working: read.working,
                  workingSince: read.working
                    ? (before?.workingSince ?? Date.now())
                    : null,
                  activeTool: read.working
                    ? (before?.activeTool ?? null)
                    : null,
                };
              }),
              Effect.catchTag("ChatUnavailable", (error) =>
                Effect.succeed<ChatView>({
                  chat: null,
                  unavailable: error.message,
                  liveParts: [],
                  working: false,
                  workingSince: null,
                  activeTool: null,
                }),
              ),
            );

          // Followed before the first read, so nothing said between is missed
          const { follow } = yield* get.result(chatEvents);
          const events = yield* follow(target);
          const cached = chatCache.get(targetKey) ?? null;

          return Stream.callback<ChatView, ChatLoadError>((queue) =>
            Effect.gen(function* () {
              let view: ChatView =
                cached ??
                ({
                  chat: null,
                  unavailable: null,
                  liveParts: [],
                  working: false,
                  workingSince: null,
                  activeTool: null,
                } satisfies ChatView);

              const emit = (next: ChatView) => {
                view = next;
                saveChatCache(targetKey, next);
                Queue.offerUnsafe(queue, next);
              };

              const initial = yield* load(cached);

              emit(initial);

              // Buffered streaming events flushed at most once per animation frame
              let pendingTexts = new Map<string, string>();
              let pendingReasonings = new Map<string, string>();
              let pendingTools: Array<typeof Api.ChatToolUpdate.Type> = [];
              let cancelFrame: (() => void) | null = null;

              const flushStreaming = () => {
                if (cancelFrame !== null) {
                  cancelFrame();
                  cancelFrame = null;
                }

                if (
                  pendingTexts.size === 0 &&
                  pendingReasonings.size === 0 &&
                  pendingTools.length === 0
                )
                  return;

                let parts = view.liveParts;

                for (const [key, delta] of pendingTexts)
                  parts = upsertText(parts, key, delta);

                for (const [key, delta] of pendingReasonings)
                  parts = upsertReasoning(parts, key, delta);

                for (const update of pendingTools)
                  parts = upsertTool(parts, update);

                pendingTexts = new Map();
                pendingReasonings = new Map();
                pendingTools = [];

                emit({
                  ...view,
                  working: true,
                  workingSince: view.workingSince ?? Date.now(),
                  liveParts: parts,
                  activeTool: activeToolOf(parts),
                });
              };

              const queueFrame = () => {
                if (cancelFrame !== null) return;

                cancelFrame = scheduleFrame(() => {
                  cancelFrame = null;
                  flushStreaming();
                });
              };

              // Coalesced full reload (only on reconnect, inbox delivery, or local mutations)
              let reloading = false;
              let reloadAgain = false;
              const reloadQueue = yield* Queue.unbounded<void>();

              const requestReload = () => {
                if (reloading) {
                  reloadAgain = true;

                  return;
                }

                reloading = true;
                Queue.offerUnsafe(reloadQueue, undefined);
              };

              yield* Effect.forkScoped(
                Effect.forever(
                  Queue.take(reloadQueue).pipe(
                    Effect.andThen(
                      Effect.suspend(() => load(view)).pipe(
                        Effect.tap((read) => Effect.sync(() => emit(read))),
                        Effect.catch((error) => Queue.fail(queue, error)),
                        Effect.ensuring(
                          Effect.sync(() => {
                            reloading = false;

                            if (reloadAgain) {
                              reloadAgain = false;
                              requestReload();
                            }
                          }),
                        ),
                      ),
                    ),
                  ),
                ),
              );

              const onEvent = (event: Api.ChatEvent) => {
                Match.value(event).pipe(
                  Match.tagsExhaustive({
                    Delta: ({ message, part, text }) => {
                      const key = `${message}:text:${part}`;

                      pendingTexts.set(
                        key,
                        (pendingTexts.get(key) ?? "") + text,
                      );
                      queueFrame();
                    },
                    ReasoningDelta: ({ message, part, text }) => {
                      const key = `${message}:reasoning:${part}`;

                      pendingReasonings.set(
                        key,
                        (pendingReasonings.get(key) ?? "") + text,
                      );
                      queueFrame();
                    },
                    ToolUpdate: (update) => {
                      pendingTools.push(update);
                      queueFrame();
                    },
                    Ended: ({ message, part }) => {
                      flushStreaming();

                      const key = `${message}:text:${part}`;

                      const finished = view.liveParts.find(
                        (each) => each.kind === "text" && each.key === key,
                      );

                      const remaining = view.liveParts.filter(
                        (each) => !(each.kind === "text" && each.key === key),
                      );

                      const now = Date.now();

                      const promoted =
                        finished === undefined
                          ? null
                          : livePartToChatPart(finished, now);

                      const nextChat =
                        view.chat !== null && promoted !== null
                          ? withChatMessages(
                              view.chat,
                              promotePartsToMessages(
                                view.chat.messages,
                                [promoted],
                                message,
                                now,
                              ),
                            )
                          : view.chat;

                      emit({
                        ...view,
                        chat: nextChat,
                        working: true,
                        liveParts: remaining,
                        activeTool: activeToolOf(remaining),
                      });
                    },
                    ReasoningEnded: ({ message, part }) => {
                      flushStreaming();

                      const key = `${message}:reasoning:${part}`;

                      const finished = view.liveParts.find(
                        (each) => each.kind === "reasoning" && each.key === key,
                      );

                      const remaining = view.liveParts.filter(
                        (each) =>
                          !(each.kind === "reasoning" && each.key === key),
                      );

                      const now = Date.now();

                      const promoted =
                        finished === undefined
                          ? null
                          : livePartToChatPart(finished, now);

                      const nextChat =
                        view.chat !== null && promoted !== null
                          ? withChatMessages(
                              view.chat,
                              promotePartsToMessages(
                                view.chat.messages,
                                [promoted],
                                message,
                                now,
                              ),
                            )
                          : view.chat;

                      emit({
                        ...view,
                        chat: nextChat,
                        working: true,
                        liveParts: remaining,
                        activeTool: activeToolOf(remaining),
                      });
                    },
                    Working: ({ working }) => {
                      if (working) {
                        const now = Date.now();

                        const nextChat =
                          view.chat === null
                            ? null
                            : withSessionWorking(view.chat, true, now);

                        if (!view.working || nextChat !== view.chat) {
                          emit({
                            ...view,
                            chat: nextChat,
                            working: true,
                            workingSince: view.workingSince ?? now,
                          });
                        }

                        return;
                      }

                      flushStreaming();

                      const now = Date.now();

                      const promoted = view.liveParts
                        .map((part) => livePartToChatPart(part, now))
                        .filter((part) => part !== null);

                      const nextChat =
                        view.chat !== null && promoted.length > 0
                          ? withChatMessages(
                              view.chat,
                              promotePartsToMessages(
                                view.chat.messages,
                                promoted,
                                `live-${now}`,
                                now,
                              ),
                              false,
                            )
                          : view.chat !== null
                            ? withChatMessages(
                                view.chat,
                                view.chat.messages,
                                false,
                              )
                            : null;

                      emit({
                        ...view,
                        chat:
                          nextChat === null
                            ? null
                            : withSessionWorking(nextChat, false, now),
                        working: false,
                        workingSince: null,
                        liveParts: [],
                        activeTool: null,
                      });
                    },
                    // The connection dropped and came back, or a message was delivered
                    Changed: requestReload,
                  }),
                );
              };

              // Local mutations (rename, archive, model switch, new session) trigger a coalesced reload
              const cancelReactivity = reactivity.registerUnsafe(
                chatKey,
                requestReload,
              );

              // Optimistic local append when this tab sends a message
              const onLocalSent = (sent: LocalUserMessage) => {
                const target = view.chat?.session?.id ?? sessionId;
                const machine = view.chat?.session?.machine ?? targetMachine;

                if (target.startsWith("pane:")) return;

                if (
                  sent.session !== undefined &&
                  target !== "" &&
                  sent.session !== target
                )
                  return;

                if (
                  sent.machine !== undefined &&
                  machine !== "" &&
                  sent.machine !== machine
                )
                  return;

                if (view.chat === null) return;

                const userMsg: Api.ChatMessage = {
                  id: `local-user-${sent.at}`,
                  role: "user",
                  time: sent.at,
                  parts:
                    sent.text === ""
                      ? []
                      : [
                          {
                            kind: "text",
                            id: `local-user-${sent.at}:0`,
                            text: sent.text,
                          },
                        ],
                  ...(sent.files.length > 0 && { files: sent.files }),
                };

                emit({
                  ...view,
                  chat: withChatMessages(view.chat, [
                    ...view.chat.messages,
                    userMsg,
                  ]),
                });
              };

              localSentListeners.add(onLocalSent);

              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  cancelReactivity();
                  localSentListeners.delete(onLocalSent);
                  cancelFrame?.();
                  cancelFrame = null;
                }),
              );

              yield* Effect.forkScoped(
                Stream.runForEach(events, (event) =>
                  Effect.sync(() => onEvent(event)),
                ).pipe(
                  Effect.andThen(Queue.end(queue)),
                  Effect.catch(() => Queue.end(queue)),
                ),
              );
            }),
          );
        }),
      ),
    ).pipe(
      // Anything but a refusal ends this connection, to be tried again
      Stream.catchIf(
        (error): error is Exclude<typeof error, Api.Unauthorized> =>
          !Predicate.isTagged(error, "Unauthorized"),
        () => Stream.empty,
      ),
      Stream.concat(
        Stream.fromEffect(Effect.sleep("3 seconds")).pipe(Stream.drain),
      ),
      Stream.repeat(Schedule.forever),
    ),
  ),
);

/**
 * One session's chat view. A session already opened in this tab shows from
 * the client cache straight away, waiting, while its first read and events
 * connection catch up in the background, so switching back to it never shows
 * a skeleton.
 */
export const chat = Atom.family((sessionId: string) =>
  Atom.readable((get) => {
    const result = get(chatLoaded(sessionId));
    const cached = chatCache.get(sessionId);

    return AsyncResult.isInitial(result) && cached !== undefined
      ? AsyncResult.success(cached, { waiting: true })
      : result;
  }),
);

/**
 * Memoised transcript slice: only changes when messages, availability or the
 * read's state change, never on a streamed token. The result itself is kept,
 * not only what it holds, as the shell redraws whenever it's a new one.
 */
export const chatTranscript = Atom.family((sessionId: string) => {
  let prevMessages: ReadonlyArray<Api.ChatMessage> | undefined;
  let prevUnavailable: string | null | undefined;

  let prevSlice:
    | {
        readonly messages: ReadonlyArray<Api.ChatMessage>;
        readonly unavailable: string | null;
      }
    | undefined;

  const slice = Atom.mapResult(chat(sessionId), (view) => {
    const messages = view.chat?.messages ?? [];

    if (
      prevSlice !== undefined &&
      prevMessages === messages &&
      prevUnavailable === view.unavailable
    )
      return prevSlice;

    prevMessages = messages;
    prevUnavailable = view.unavailable;
    prevSlice = { messages, unavailable: view.unavailable };

    return prevSlice;
  });

  let prev: Atom.Type<typeof slice> | undefined;

  return Atom.map(slice, (result) => {
    if (
      prev !== undefined &&
      AsyncResult.isSuccess(prev) &&
      AsyncResult.isSuccess(result) &&
      prev.value === result.value &&
      prev.waiting === result.waiting
    )
      return prev;

    prev = result;

    return result;
  });
});

/** Live streaming parts slice: changes per animation frame while streaming, subscribed only by the live area. */
export const chatLive = Atom.family((sessionId: string) => {
  const empty: ReadonlyArray<ChatLivePart> = [];

  return Atom.map(chat(sessionId), (result) =>
    AsyncResult.isSuccess(result) ? result.value.liveParts : empty,
  );
});

/** Working status slice: changes only when working, activeTool, or streamingText flips. */
export const chatStatus = Atom.family((sessionId: string) => {
  let prev:
    | {
        readonly working: boolean;
        readonly workingSince: number | null;
        readonly activeTool: string | null;
        readonly streamingText: boolean;
      }
    | undefined;

  return Atom.map(chat(sessionId), (result) => {
    const view = AsyncResult.isSuccess(result) ? result.value : null;
    const working = view?.working ?? false;
    const workingSince = view?.workingSince ?? null;
    const activeTool = view?.activeTool ?? null;

    const streamingText =
      view?.liveParts.some(
        (part) => part.kind === "text" && part.text.trim() !== "",
      ) ?? false;

    if (
      prev !== undefined &&
      prev.working === working &&
      prev.workingSince === workingSince &&
      prev.activeTool === activeTool &&
      prev.streamingText === streamingText
    )
      return prev;

    prev = { working, workingSince, activeTool, streamingText };

    return prev;
  });
});

/** Whether the session works: the chat shell's only need from the status, so a tool starting never redraws it. */
export const chatWorking = Atom.family((sessionId: string) =>
  Atom.map(chatStatus(sessionId), (status) => status.working),
);

/** Session metadata slice: active session, session list and projects, never waking on streamed tokens. */
export const chatMeta = Atom.family((sessionId: string) => {
  const emptySessions: ReadonlyArray<Api.ChatSessionSummary> = [];
  const emptyProjects: ReadonlyArray<Api.ChatProject> = [];

  let prev:
    | {
        readonly session: Api.Chat["session"];
        readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
        readonly projects: ReadonlyArray<Api.ChatProject>;
        readonly unavailable: string | null;
      }
    | undefined;

  return Atom.map(chat(sessionId), (result) => {
    const view = AsyncResult.isSuccess(result) ? result.value : null;
    const session = view?.chat?.session ?? null;
    const sessions = view?.chat?.sessions ?? emptySessions;
    const projects = view?.chat?.projects ?? emptyProjects;
    const unavailable = view?.unavailable ?? null;

    if (
      prev !== undefined &&
      prev.session === session &&
      prev.sessions === sessions &&
      prev.projects === projects &&
      prev.unavailable === unavailable
    )
      return prev;

    prev = { session, sessions, projects, unavailable };

    return prev;
  });
});

/** Active session metadata slice alone, waking metadata consumers only when the open session's metadata changes. */
export const chatSessionMeta = Atom.family((sessionId: string) =>
  Atom.map(chatMeta(sessionId), (slice) => slice.session),
);

/**
 * One read of a preview's chat (keyed by `chatPreviewKey`) with no events, for
 * a finished worker: nothing new arrives, so there's nothing to follow.
 */
export const chatSnapshot = Atom.family((key: string) => {
  const { target, limit } = parseChatKey(key);
  const { session, machine } = parseChatTarget(target);

  return UpkeepApi.query("chat", "get", {
    query: {
      session,
      ...(machine !== "" && { machine }),
      ...(limit !== undefined && { limit }),
    },
    reactivityKeys: chatKey,
  });
});

/** Available chat models and their variants from a machine's OpenCode service. */
export const chatModels = Atom.family((machine: string) =>
  UpkeepApi.query("chat", "models", {
    query: machine === "" ? {} : { machine },
  }),
);

/** Merged sessions across every machine, with per-machine reachability and loading states. */
export interface ChatSessionsView {
  readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
  readonly machines: ReadonlyArray<Api.ChatMachineState>;
  readonly loadingMachines: ReadonlyArray<string>;
}

/** Client-side per-machine cache keyed by `filterKey\0machine`, so switching views never reloads everything. */
const sessionsMachineCache = new Map<
  string,
  {
    readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
    readonly state: Api.ChatMachineState;
  }
>();

const mergeMachineSessions = (
  orderedMachines: ReadonlyArray<string>,
  byMachine: ReadonlyMap<
    string,
    {
      readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
      readonly state: Api.ChatMachineState;
    }
  >,
  loading: ReadonlySet<string>,
): ChatSessionsView => {
  const names =
    orderedMachines.length > 0 ? orderedMachines : [...byMachine.keys()];

  const sessions = names
    .flatMap((name) => byMachine.get(name)?.sessions ?? [])
    .toSorted(
      (a, b) =>
        Number(b.isCoordinator && !b.archived) -
          Number(a.isCoordinator && !a.archived) || b.updatedAt - a.updatedAt,
    );

  const machines = names.flatMap((name) => {
    const entry = byMachine.get(name);

    return entry === undefined ? [] : [entry.state];
  });

  const loadingMachines = names.filter((name) => loading.has(name));

  return { sessions, machines, loadingMachines };
};

/**
 * Merged sessions across every machine, filtered by search text and whether
 * archived/former sessions are included, keyed as
 * `archived\nsearch\nmachines`.
 *
 * When the known machines list is provided, each machine is fetched
 * concurrently through `GET /api/chat/sessions?machine=<name>` and merged
 * incrementally as its response arrives, so a slow or offline machine never
 * holds up Station's sessions. Cached per machine and invalidated by `chat`,
 * `workers` and `sessions` events, never polling.
 */
export const chatSessions = Atom.family((key: string) => {
  const [archived = "", search = "", machinesCsv = ""] = key.split("\n");

  const filterKey = `${archived}\n${search}`;

  const knownMachines =
    machinesCsv === ""
      ? []
      : machinesCsv.split(",").filter((each) => each !== "");

  const baseQuery = {
    ...(archived === "true" && { archived: "true" as const }),
    ...(search !== "" && { search }),
  };

  return UpkeepApi.runtime.atom(
    Stream.unwrap(
      UpkeepApi.use((client) =>
        Effect.gen(function* () {
          const reactivity = yield* Reactivity.Reactivity;

          return Stream.callback<ChatSessionsView, ChatLoadError>((queue) =>
            Effect.gen(function* () {
              const byMachine = new Map<
                string,
                {
                  readonly sessions: ReadonlyArray<Api.ChatSessionSummary>;
                  readonly state: Api.ChatMachineState;
                }
              >();

              for (const name of knownMachines) {
                const cached = sessionsMachineCache.get(
                  `${filterKey}\0${name}`,
                );

                if (cached !== undefined) byMachine.set(name, cached);
              }

              const loading = new Set<string>();
              let generation = 0;

              const emit = () => {
                Queue.offerUnsafe(
                  queue,
                  mergeMachineSessions(knownMachines, byMachine, loading),
                );
              };

              const refresh = Effect.gen(function* () {
                generation += 1;
                const currentGen = generation;

                if (knownMachines.length === 0) {
                  const response = yield* client.chat
                    .sessions({ query: baseQuery })
                    .pipe(
                      Effect.catchTag("ChatUnavailable", () =>
                        Effect.succeed<Api.ChatSessionsResponse>({
                          sessions: [],
                          machines: [],
                        }),
                      ),
                    );

                  if (currentGen !== generation) return;

                  byMachine.clear();

                  for (const state of response.machines) {
                    const entry = {
                      sessions: response.sessions.filter(
                        (s) => s.machine === state.machine,
                      ),
                      state,
                    };

                    byMachine.set(state.machine, entry);
                    sessionsMachineCache.set(
                      `${filterKey}\0${state.machine}`,
                      entry,
                    );
                  }

                  emit();

                  return;
                }

                for (const name of knownMachines) {
                  if (!byMachine.has(name)) loading.add(name);
                }

                emit();

                yield* Effect.forEach(
                  knownMachines,
                  (name) =>
                    client.chat
                      .sessions({ query: { ...baseQuery, machine: name } })
                      .pipe(
                        Effect.catchTag("ChatUnavailable", (error) =>
                          Effect.succeed<Api.ChatSessionsResponse>({
                            sessions: [],
                            machines: [
                              {
                                machine: name,
                                online: false,
                                error: error.message,
                                capped: false,
                              },
                            ],
                          }),
                        ),
                        Effect.tap((response) =>
                          Effect.sync(() => {
                            if (currentGen !== generation) return;

                            const state = response.machines[0] ?? {
                              machine: name,
                              online: true,
                              error: null,
                              capped: false,
                            };

                            const entry = {
                              sessions: response.sessions,
                              state,
                            };

                            byMachine.set(name, entry);
                            sessionsMachineCache.set(
                              `${filterKey}\0${name}`,
                              entry,
                            );
                            loading.delete(name);
                            emit();
                          }),
                        ),
                      ),
                  { concurrency: "unbounded", discard: true },
                );
              }).pipe(
                Effect.catchTags({
                  HttpClientError: () =>
                    Effect.sync(() => {
                      loading.clear();
                      emit();
                    }),
                  SchemaError: () =>
                    Effect.sync(() => {
                      loading.clear();
                      emit();
                    }),
                  Unauthorized: (error) => Queue.fail(queue, error),
                }),
              );

              let refreshing = false;
              let pendingRefresh = false;

              const triggerRefresh = () => {
                if (refreshing) {
                  pendingRefresh = true;

                  return;
                }

                refreshing = true;

                void Effect.runPromise(
                  refresh.pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        refreshing = false;

                        if (pendingRefresh) {
                          pendingRefresh = false;
                          triggerRefresh();
                        }
                      }),
                    ),
                  ),
                );
              };

              const cancelChat = reactivity.registerUnsafe(
                chatKey,
                triggerRefresh,
              );

              const cancelWorkers = reactivity.registerUnsafe(
                [...workersKey, ...sessionsKey],
                triggerRefresh,
              );

              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  generation += 1;
                  cancelChat();
                  cancelWorkers();
                }),
              );

              triggerRefresh();
            }),
          );
        }),
      ),
    ),
  );
});

export const chatSessionsKey = (
  includeArchived: boolean,
  search: string,
  machines: ReadonlyArray<string> = [],
) => `${includeArchived ? "true" : ""}\n${search}\n${machines.join(",")}`;

/** Start a new self-contained project session or coordinator session. */
export const createChatSession = UpkeepApi.runtime.fn(
  (payload: Api.ChatSessionCreate) =>
    UpkeepApi.use((client) => client.chat.createSession({ payload })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate(chatKey)),
    ),
);

/** Rename an OpenCode session on its machine. */
export const renameChatSession = UpkeepApi.runtime.fn(
  ({
    id,
    title,
    machine,
  }: {
    readonly id: string;
    readonly title: string;
    readonly machine?: string;
  }) =>
    UpkeepApi.use((client) =>
      client.chat.renameSession({
        params: { id },
        query: machine !== undefined && machine !== "" ? { machine } : {},
        payload: { title },
      }),
    ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(chatKey))),
);

/**
 * The sessions moving to another machine or just moved, and the machines a
 * session can move to. A move's changes come as `workers`.
 */
export const sessionMoves = UpkeepApi.query("chat", "moves", {
  reactivityKeys: workersKey,
});

/** What came of asking for a move: the moves started, or why it couldn't. */
export type MoveAnswer =
  | { readonly kind: "started"; readonly moves: ReadonlyArray<Api.SessionMove> }
  | { readonly kind: "refused"; readonly message: string };

const moveAnswer = <R>(
  effect: Effect.Effect<
    ReadonlyArray<Api.SessionMove>,
    | Api.MoveRefused
    | Api.Unauthorized
    | HttpClientError.HttpClientError
    | Schema.SchemaError,
    R
  >,
) =>
  effect.pipe(
    Effect.map((moves): MoveAnswer => ({ kind: "started", moves })),
    Effect.catchTag("MoveRefused", (error) =>
      Effect.succeed<MoveAnswer>({ kind: "refused", message: error.message }),
    ),
    asDefects,
    Effect.ensuring(Reactivity.invalidate([...workersKey, ...chatKey])),
  );

/** Move a session and everything under it to another machine. */
export const moveSession = UpkeepApi.runtime.fn(
  (payload: {
    readonly session: string;
    readonly from: string;
    readonly to: string;
  }) =>
    moveAnswer(
      UpkeepApi.use((client) => client.chat.move({ payload })).pipe(
        Effect.map((move) => [move]),
      ),
    ),
);

/** Move every session a machine used in the last day to another. */
export const moveAllSessions = UpkeepApi.runtime.fn(
  (payload: { readonly from: string; readonly to: string }) =>
    moveAnswer(UpkeepApi.use((client) => client.chat.moveAll({ payload }))),
);

/** Cancel a move that's waiting for its machine. */
export const cancelMove = UpkeepApi.runtime.fn((id: string) =>
  moveAnswer(
    UpkeepApi.use((client) => client.chat.cancelMove({ params: { id } })).pipe(
      Effect.map((move) => [move]),
    ),
  ),
);

/** Archive an OpenCode session on its machine. */
export const archiveChatSession = UpkeepApi.runtime.fn(
  ({ id, machine }: { readonly id: string; readonly machine?: string }) =>
    UpkeepApi.use((client) =>
      client.chat.archiveSession({
        params: { id },
        query: machine !== undefined && machine !== "" ? { machine } : {},
      }),
    ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(chatKey))),
);

/** Send a message (with optional session, machine, files and delivery). */
export const sendChat = UpkeepApi.runtime.fn((payload: Api.ChatSendInput) =>
  UpkeepApi.use((client) => client.chat.send({ payload })).pipe(
    asDefects,
    Effect.tap(() =>
      payload.session?.startsWith("pane:") === true
        ? Reactivity.invalidate(chatKey)
        : Effect.sync(() => {
            const files: ReadonlyArray<Api.ChatAttachment> = (
              payload.files ?? []
            ).map((file) => {
              const mime =
                /^data:([^;,]+)/.exec(file.uri)?.[1] ??
                "application/octet-stream";

              return {
                mime,
                ...(file.name !== undefined && { name: file.name }),
                ...(file.uri.startsWith("data:") && { dataUrl: file.uri }),
              };
            });

            notifyLocalSent({
              ...(payload.session !== undefined && {
                session: payload.session,
              }),
              ...(payload.machine !== undefined && {
                machine: payload.machine,
              }),
              text: payload.text,
              files,
              at: Date.now(),
            });
          }),
    ),
  ),
);

/** Switch the model and optional variant used by a session on its machine. */
export const setChatModel = UpkeepApi.runtime.fn(
  (payload: {
    readonly machine?: string;
    readonly session?: string;
    readonly model: Api.ChatModelRef;
  }) =>
    UpkeepApi.use((client) => client.chat.setModel({ payload })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate(chatKey)),
    ),
);

/** Queue a compaction summary of a session's history on its machine. */
export const compactChat = UpkeepApi.runtime.fn(
  (payload: { readonly machine?: string; readonly session?: string }) =>
    UpkeepApi.use((client) =>
      client.chat.compact({
        payload: {
          ...(payload.machine !== undefined &&
            payload.machine !== "" && { machine: payload.machine }),
          ...(payload.session !== undefined &&
            payload.session !== "" && { session: payload.session }),
        },
      }),
    ).pipe(asDefects),
);

/** Stop what the agent is doing in a session on its machine. */
export const stopChat = UpkeepApi.runtime.fn(
  (payload: { readonly machine?: string; readonly session?: string }) =>
    UpkeepApi.use((client) =>
      client.chat.stop({
        payload: {
          ...(payload.machine !== undefined &&
            payload.machine !== "" && { machine: payload.machine }),
          ...(payload.session !== undefined &&
            payload.session !== "" && { session: payload.session }),
        },
      }),
    ).pipe(asDefects),
);

/** Open GitHub issues across tracked repositories, narrowed to an owner (`""` = your own, `*` = all) and optionally one repository. */
export const trackedIssues = Atom.family((owner: string) =>
  Atom.family((repo: string) =>
    UpkeepApi.query("issues", "list", {
      query: {
        ...(owner !== "" && { owner }),
        ...(repo !== "" && { repo }),
      },
      reactivityKeys: [...issuesKey, ...tasksKey],
    }),
  ),
);

/** The GitHub login the Issues panel's default owner filter uses. */
export const issuesViewer = UpkeepApi.query("issues", "viewer", {});

/** Force a fresh read of open GitHub issues from GitHub, bypassing the 2-minute server cache. */
export const refreshTrackedIssues = UpkeepApi.runtime.fn(
  (filter: { readonly owner: string; readonly repo: string }) =>
    UpkeepApi.use((client) =>
      client.issues.list({
        query: {
          refresh: "true" as const,
          ...(filter.owner !== "" && { owner: filter.owner }),
          ...(filter.repo !== "" && { repo: filter.repo }),
        },
      }),
    ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(issuesKey))),
);

/**
 * Hand an open GitHub issue to the general agent: creates a task and prompts
 * the coordinator chat that's selected, which the task links.
 */
export const launchIssue = UpkeepApi.runtime.fn(
  (payload: Api.IssueLaunchInput) =>
    UpkeepApi.use((client) =>
      client.issues.launch({
        payload: Object.assign({}, selectedChat(), payload),
      }),
    ).pipe(
      asDefects,
      Effect.ensuring(
        Reactivity.invalidate([...tasksKey, ...chatKey, ...issuesKey]),
      ),
    ),
);

/**
 * Set to true when a command outside `upkeep-chat` (such as the quick search
 * menu) asks to open the Issues picker sheet on the one-page app.
 */
export const issuesSheetRequest = Atom.make(false);

/** Capture a note, link or idea: creates a coordinator task and prompts the general agent. */
export const captureTask = UpkeepApi.runtime.fn(
  (payload: Api.TaskCaptureInput) =>
    UpkeepApi.use((client) => client.tasks.capture({ payload })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate([...tasksKey, ...chatKey])),
    ),
);

export interface CaptureSheetRequest {
  readonly seq: number;
  readonly prefill: CapturePrefill;
}

/**
 * Incremented whenever a command outside `upkeep-chat` (such as quick search
 * or an incoming PWA share) asks to open the Capture sheet with optional text.
 */
export const captureSheetRequest = Atom.make<CaptureSheetRequest>({
  seq: 0,
  prefill: emptyCapturePrefill,
});

/** Connected Plannotator Inboxes and their live connection states. */
export const inboxPairings = UpkeepApi.query("inbox", "pairings", {
  reactivityKeys: inboxPairingsKey,
});

/** Threads in one connected Plannotator Inbox, by section, read again when that Inbox changes. */
export const inboxThreads = Atom.family((id: string) =>
  UpkeepApi.query("inbox", "threads", {
    params: { id },
    reactivityKeys: [...inboxThreadsKey, `inbox-threads:${id}`],
  }),
);

/** One thread of a connected Plannotator Inbox, keyed by `${pairingId}\0${threadId}`. */
export const inboxThread = Atom.family((key: string) => {
  const split = key.indexOf("\0");
  const id = split === -1 ? "" : key.slice(0, split);
  const target = split === -1 ? key : key.slice(split + 1);

  return UpkeepApi.query("inbox", "thread", {
    params: { id, target },
    reactivityKeys: [...inboxThreadKey, `inbox-thread:${id}`],
  });
});

/** Key for {@link inboxThread}. */
export const inboxThreadAtomKey = (pairingId: string, threadId: string) =>
  `${pairingId}\0${threadId}`;

/** Mark an Inbox thread seen through its latest message sequence. */
export const markInboxThreadSeen = UpkeepApi.runtime.fn(
  (input: {
    readonly pairingId: string;
    readonly threadId: string;
    readonly payload: Schema.JsonObject;
  }) =>
    UpkeepApi.use((client) =>
      client.inbox.seen({
        params: { id: input.pairingId, target: input.threadId },
        payload: input.payload,
      }),
    ).pipe(
      asDefects,
      Effect.ensuring(
        Reactivity.invalidate([...inboxThreadsKey, ...inboxThreadKey]),
      ),
    ),
);

/** Save draft picks on an Inbox message's questions. */
export const saveInboxPicks = UpkeepApi.runtime.fn(
  (input: {
    readonly pairingId: string;
    readonly messageId: string;
    readonly payload: Schema.JsonObject;
  }) =>
    UpkeepApi.use((client) =>
      client.inbox.picks({
        params: { id: input.pairingId, target: input.messageId },
        payload: input.payload,
      }),
    ).pipe(
      asDefects,
      Effect.ensuring(
        Reactivity.invalidate([...inboxThreadsKey, ...inboxThreadKey]),
      ),
    ),
);

/** Reply to an Inbox message, optionally answering or skipping questions. */
export const replyInboxMessage = UpkeepApi.runtime.fn(
  (input: {
    readonly pairingId: string;
    readonly messageId: string;
    readonly payload: Schema.JsonObject;
  }) =>
    UpkeepApi.use((client) =>
      client.inbox.reply({
        params: { id: input.pairingId, target: input.messageId },
        payload: input.payload,
      }),
    ).pipe(
      asDefects,
      Effect.ensuring(
        Reactivity.invalidate([...inboxThreadsKey, ...inboxThreadKey]),
      ),
    ),
);

/** Archive or reopen an Inbox thread. */
export const resolveInboxThread = UpkeepApi.runtime.fn(
  (input: {
    readonly pairingId: string;
    readonly messageId: string;
    readonly resolved: boolean;
  }) =>
    UpkeepApi.use((client) =>
      client.inbox.resolve({
        params: { id: input.pairingId, target: input.messageId },
        payload: { resolved: input.resolved },
      }),
    ).pipe(
      asDefects,
      Effect.ensuring(
        Reactivity.invalidate([...inboxThreadsKey, ...inboxThreadKey]),
      ),
    ),
);

/** Connect Upkeep to a Plannotator Inbox from its pasted link offer. */
export const pairInbox = UpkeepApi.runtime.fn((link: string) =>
  UpkeepApi.use((client) => client.inbox.pair({ payload: { link } })).pipe(
    asDefects,
    Effect.ensuring(
      Reactivity.invalidate([
        ...inboxPairingsKey,
        ...inboxThreadsKey,
        ...inboxThreadKey,
      ]),
    ),
  ),
);

/** Unlink Upkeep from a connected Plannotator Inbox. */
export const unpairInbox = UpkeepApi.runtime.fn((id: string) =>
  UpkeepApi.use((client) => client.inbox.unpair({ params: { id } })).pipe(
    asDefects,
    Effect.ensuring(
      Reactivity.invalidate([
        ...inboxPairingsKey,
        ...inboxThreadsKey,
        ...inboxThreadKey,
      ]),
    ),
  ),
);

export const run = Atom.family((id: string) =>
  UpkeepApi.query("runs", "get", {
    params: { id },
    reactivityKeys: runsKey,
  }),
);

/** The schedules on the agent's session a run worked in. */
export const runSchedules = Atom.family((id: string) =>
  UpkeepApi.query("runs", "schedules", {
    params: { id },
    reactivityKeys: schedulesKey,
  }),
);

/**
 * Change a schedule on an agent's session, or add one, through a command
 * run on the worker the session is on. The list updates once the worker
 * reports back.
 */
export const scheduleCommand = UpkeepApi.runtime.fn(
  (
    payload: Extract<
      Domain.Command,
      {
        readonly kind:
          | "schedule-pause"
          | "schedule-resume"
          | "schedule-delete"
          | "schedule-add";
      }
    >,
  ) =>
    UpkeepApi.use((client) => client.attention.command({ payload })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate(runsKey)),
    ),
);

/**
 * Queue an assist for an issue or pull request. The draft waits for your
 * answer in the Inbox, and one already queued or running for the URL is
 * returned instead of a second.
 */
export const assistCommand = UpkeepApi.runtime.fn(
  (payload: Extract<Domain.Command, { readonly kind: "assist" }>) =>
    UpkeepApi.use((client) => client.attention.command({ payload })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate(runsKey)),
    ),
);

const ended = (state: Domain.RunState) =>
  state !== "queued" && state !== "running";

/** What a change from the server touched, as the keys of the atoms showing it. */
const touched = (change: Domain.StateChange) => {
  switch (change.topic) {
    case "runs":
      return runsKey;
    case "log":
      return { log: [change.run ?? ""] };
    case "inbox":
      return inboxKey;
    case "attention":
      return attentionKey;
    case "attention-detail":
      return attentionDetailKey;
    case "catch-up":
      return catchUpKey;
    case "reports":
      return reportsKey;
    case "skills":
      return skillsKey;
    case "workers":
      return workersKey;
    case "sessions":
      return sessionsKey;
    case "theme":
      return themeKey;
    case "settings":
      return settingsKey;
    case "releases":
      return releasesKey;
    case "timeline":
      return timelineKey;
    case "schedules":
      return schedulesKey;
    case "shepherd":
      return shepherdKey;
    case "tasks":
      return tasksKey;
    case "plannotator":
      // One Inbox's change reads its own threads again, and the pairings for
      // its state; a change to which Inboxes are connected reads them all
      return change.pairing === undefined
        ? [...inboxPairingsKey, ...inboxThreadsKey, ...inboxThreadKey]
        : [
            ...inboxPairingsKey,
            `inbox-threads:${change.pairing}`,
            `inbox-thread:${change.pairing}`,
          ];
  }
};

const everything = [
  ...shepherdKey,
  ...tasksKey,
  ...inboxPairingsKey,
  ...inboxThreadsKey,
  ...inboxThreadKey,
  ...runsKey,
  ...inboxKey,
  ...attentionKey,
  ...attentionDetailKey,
  ...catchUpKey,
  ...reportsKey,
  ...skillsKey,
  ...workersKey,
  ...sessionsKey,
  ...themeKey,
  ...settingsKey,
  ...releasesKey,
  ...timelineKey,
];

/**
 * Whether the server's changes are reaching the page. While connected, each
 * change fetches again what it touched, and the pages' own polling slows to
 * a fallback. A dropped connection is tried again every few seconds, and
 * everything is fetched again once it's back, for what changed meanwhile.
 */
export const live = UpkeepApi.runtime.atom(
  Stream.suspend(() => {
    let dropped = false;

    // Connected once the server answers, before its first change
    const connect = Stream.unwrap(
      UpkeepApi.use((client) =>
        client.status.changes().pipe(
          Effect.tap(() =>
            dropped ? Reactivity.invalidate(everything) : Effect.void,
          ),
          Effect.map((changes) =>
            Stream.make(true).pipe(
              Stream.concat(
                changes.pipe(
                  Stream.tap((change) =>
                    Reactivity.invalidate(touched(change)),
                  ),
                  Stream.as(true),
                ),
              ),
            ),
          ),
        ),
      ),
    ).pipe(Stream.catchCause(() => Stream.make()));

    return connect.pipe(
      Stream.concat(
        Stream.fromEffect(
          Effect.sync(() => {
            dropped = true;

            return false;
          }),
        ),
      ),
      Stream.concat(
        Stream.fromEffect(Effect.sleep("5 seconds")).pipe(Stream.drain),
      ),
      Stream.repeat(Schedule.forever),
    );
  }),
);

/** Wait for the server to say a run's log grew, or `fallback` at most. */
const logGrew = (id: string, fallback: Duration.Input) =>
  Effect.gen(function* () {
    const reactivity = yield* Reactivity.Reactivity;

    yield* Effect.callback<void>((resume) => {
      const cancel = reactivity.registerUnsafe({ log: [id] }, () =>
        resume(Effect.void),
      );

      return Effect.sync(cancel);
    }).pipe(Effect.timeoutOption(fallback));
  });

/**
 * A run's log as it grows: every line so far, fetched a page at a time and
 * then again whenever the server says it grew, until the run ends. Without
 * the server's changes it falls back to every few seconds. The run is read
 * before each page, so once it has ended that page holds the last of its
 * lines.
 */
export const runLog = Atom.family((id: string) =>
  UpkeepApi.runtime.atom(
    Stream.paginate({ after: 0, wait: false }, ({ after, wait }) =>
      UpkeepApi.use((client) =>
        Effect.gen(function* () {
          if (wait) yield* logGrew(id, "5 seconds");

          const current = yield* client.runs.get({ params: { id } });

          const lines = yield* client.runs.log({
            params: { id },
            query: { after },
          });

          const next = lines.at(-1)?.seq ?? after;

          if (lines.length >= Api.maxLogLines) {
            return [lines, Option.some({ after: next, wait: false })] as const;
          }

          return [
            lines,
            ended(current.state)
              ? Option.none()
              : Option.some({ after: next, wait: true }),
          ] as const;
        }),
      ).pipe(asDefects),
    ).pipe(
      Stream.chunks,
      Stream.scan(
        (): ReadonlyArray<Domain.LogLine> => [],
        (all, lines): ReadonlyArray<Domain.LogLine> => [...all, ...lines],
      ),
    ),
  ),
);

/** Queue a run of a job by hand, then refresh everything showing runs. */
export const runJob = UpkeepApi.runtime.fn((job: string) =>
  UpkeepApi.use((client) =>
    client.jobs.run({ params: { id: job }, payload: {} }),
  ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(runsKey))),
);

export const unparkJob = UpkeepApi.runtime.fn((job: string) =>
  UpkeepApi.use((client) => client.jobs.unpark({ params: { id: job } })).pipe(
    asDefects,
    Effect.ensuring(Reactivity.invalidate([...runsKey, ...inboxKey])),
  ),
);

export const pauseJob = UpkeepApi.runtime.fn(
  (input: { readonly job: string; readonly reason: string }) =>
    UpkeepApi.use((client) =>
      client.jobs.pause({
        params: { id: input.job },
        payload: { reason: input.reason },
      }),
    ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(runsKey))),
);

export const resumeJob = UpkeepApi.runtime.fn((job: string) =>
  UpkeepApi.use((client) => client.jobs.resume({ params: { id: job } })).pipe(
    asDefects,
    Effect.ensuring(Reactivity.invalidate(runsKey)),
  ),
);

export const cancelRun = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn((id: string) =>
    UpkeepApi.use((client) => client.runs.cancel({ params: { id } })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate(runsKey)),
    ),
  ),
);

/** Run a finished run again, then show the new run. */
export const retryRun = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn((id: string) =>
    UpkeepApi.use((client) => client.runs.retry({ params: { id } })).pipe(
      asDefects,
      Effect.tap((queued) =>
        Effect.sync(() => {
          history.pushState(
            null,
            "",
            new URL(runHref(queued.id), document.baseURI).href,
          );
          window.dispatchEvent(new PopStateEvent("popstate"));
        }),
      ),
      Effect.ensuring(Reactivity.invalidate([...runsKey, ...inboxKey])),
    ),
  ),
);

/** Clear what a run left for a person, and its inbox entry. */
export const dismissRun = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn((id: string) =>
    UpkeepApi.use((client) => client.runs.dismiss({ params: { id } })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate([...runsKey, ...inboxKey])),
    ),
  ),
);

/** The Skills page: each repository's skills, the held changes and workers. */
export const skillsPage = UpkeepApi.query("skills", "get", {
  reactivityKeys: [...skillsKey, ...runsKey],
});

const afterSkills = Effect.ensuring(
  Reactivity.invalidate([...skillsKey, ...runsKey]),
);

/** Push a held skill change. */
export const approveSkillChange = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn((id: string) =>
    UpkeepApi.use((client) => client.skills.approve({ params: { id } })).pipe(
      asDefects,
      afterSkills,
    ),
  ),
);

/**
 * Ask for changes to a held change: `here` resumes its agent on the worker
 * that holds it, otherwise any worker starts again from the default branch.
 */
export const reviseSkillChange = UpkeepApi.runtime.fn(
  ({
    id,
    comment,
    here,
  }: {
    readonly id: string;
    readonly comment: string;
    readonly here: boolean;
  }) =>
    UpkeepApi.use((client) =>
      client.skills.revise({ params: { id }, payload: { comment, here } }),
    ).pipe(asDefects, afterSkills),
);

/** Drop a held change without pushing it. */
export const dropSkillChange = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn((id: string) =>
    UpkeepApi.use((client) => client.skills.drop({ params: { id } })).pipe(
      asDefects,
      afterSkills,
    ),
  ),
);

/** Open an agent on a held change, on the worker that holds it. */
export const openSkillChange = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn((id: string) =>
    UpkeepApi.use((client) => client.skills.open({ params: { id } })).pipe(
      asDefects,
      afterSkills,
    ),
  ),
);

/** Ask an agent for a change to a skill, held for approval once made. */
export const requestSkillChange = UpkeepApi.runtime.fn(
  (payload: {
    readonly repo: string;
    readonly skill: string;
    readonly prompt: string;
  }) =>
    UpkeepApi.use((client) => client.skills.request({ payload })).pipe(
      asDefects,
      afterSkills,
    ),
);

/** What source reviews proposed: those waiting or put off, then the latest decided. */
export const proposalsPage = UpkeepApi.query("proposals", "list", {
  reactivityKeys: [...inboxKey, ...runsKey],
});

/** Your answer to a proposal. */
export const answerProposal = UpkeepApi.runtime.fn(
  ({
    id,
    ...payload
  }: {
    readonly id: string;
    readonly answer: Api.ProposalAnswer["answer"];
    readonly note: string | null;
  }) =>
    UpkeepApi.use((client) =>
      client.proposals.answer({ params: { id }, payload }),
    ).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate([...inboxKey, ...runsKey])),
    ),
);

/** What the sources job last saw of each source a repository follows. */
export const sourcesPage = UpkeepApi.query("sources", "list", {
  reactivityKeys: runsKey,
});

/** Every configured report with its latest run summary and active run state. */
export const reportsPage = UpkeepApi.query("reports", "list", {
  reactivityKeys: [...reportsKey, ...runsKey],
});

/** One report's definition, selected entry (latest by default) and run history. */
export const reportDetail = Atom.family((key: string) => {
  const [id = "", entry = ""] = key.split("\0");

  return UpkeepApi.query("reports", "get", {
    params: { id },
    query: entry === "" ? {} : { entry },
    reactivityKeys: [...reportsKey, ...runsKey],
  });
});

/** Create a new report configuration in Upkeep. */
export const createReport = UpkeepApi.runtime.fn(
  (payload: Reports.ReportCreate) =>
    UpkeepApi.use((client) => client.reports.create({ payload })).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate([...reportsKey, ...runsKey])),
    ),
);

/** Update an existing report configuration in Upkeep. */
export const updateReport = UpkeepApi.runtime.fn(
  ({
    id,
    ...payload
  }: { readonly id: Reports.ReportId } & Reports.ReportUpdate) =>
    UpkeepApi.use((client) =>
      client.reports.update({ params: { id }, payload }),
    ).pipe(
      asDefects,
      Effect.ensuring(Reactivity.invalidate([...reportsKey, ...runsKey])),
    ),
);

/** Delete a report configuration and its saved run history. */
export const deleteReport = UpkeepApi.runtime.fn((id: Reports.ReportId) =>
  UpkeepApi.use((client) => client.reports.remove({ params: { id } })).pipe(
    asDefects,
    Effect.ensuring(Reactivity.invalidate([...reportsKey, ...runsKey])),
  ),
);

/** An address under the API, as the client's own requests go. */
export const apiUrl = (path: string) =>
  `${(apiBaseOverride() ?? new URL(".", document.baseURI).href).replace(/\/$/, "")}/${path}`;

/** Queue a manual run of a configured report now. */
export const runReport = UpkeepApi.runtime.fn((id: Reports.ReportId) =>
  UpkeepApi.use((client) => client.reports.run({ params: { id } })).pipe(
    asDefects,
    Effect.ensuring(Reactivity.invalidate([...reportsKey, ...runsKey])),
  ),
);

/** The latest entries sent for the wiki, and how each was filed. */
export const wikiEntries = UpkeepApi.query("wiki", "entries", {
  reactivityKeys: runsKey,
});

/** Every page of the wiki, as the wiki job last read it. */
export const wikiPages = UpkeepApi.query("wiki", "pages", {
  reactivityKeys: runsKey,
});

/**
 * The wiki's pages matching a search: by words, or by meaning through QMD
 * when the key starts with `meaning:`.
 */
export const wikiSearch = Atom.family((key: string) =>
  UpkeepApi.query("wiki", "search", {
    query: key.startsWith("meaning:")
      ? { q: key.slice("meaning:".length), meaning: "true" }
      : { q: key },
    reactivityKeys: runsKey,
  }),
);

/** The Releases page: each repository's comparison with its last release. */
export const releasesPage = UpkeepApi.query("releases", "get", {
  reactivityKeys: [...releasesKey, ...runsKey],
});

/** How many groups each page of the Activity page holds. */
export const timelinePage = 50;

const isTimelineWho = (value: string): value is Domain.TimelineWho =>
  value === "you" || value === "bots" || value === "others";

/** The Activity page's filters, as the server takes them. */
const timelineQuery = (key: string) => {
  const [kinds = "", repos = "", who = ""] = key.split("\n");

  return {
    limit: timelinePage,
    ...(kinds !== "" && { kinds }),
    ...(repos !== "" && { repos }),
    ...(isTimelineWho(who) && { who }),
  };
};

/**
 * The Activity page's latest groups, with the filters given as `timelineKey`
 * makes them. Refreshed by the server's changes, as the latest still move.
 */
export const timeline = Atom.family((key: string) =>
  UpkeepApi.query("timeline", "get", {
    query: timelineQuery(key),
    reactivityKeys: timelineKey,
  }),
);

/**
 * A page of older Activity groups, after the cursor `before`, keyed by it and
 * the filters as `olderTimelineKey` makes them. Not refreshed by the
 * server's changes, as the latest page keeps up with what's new.
 */
export const olderTimeline = Atom.family((key: string) => {
  const [before = "", ...filters] = key.split("\n");

  return UpkeepApi.query("timeline", "get", {
    query: { ...timelineQuery(filters.join("\n")), before },
  });
});

/**
 * The key `timeline` takes: the kinds and the repositories (each
 * comma-separated) and who, each empty for any. None of them holds a line
 * break.
 */
export const timelineFilterKey = (
  kinds: ReadonlyArray<string>,
  repos: ReadonlyArray<string>,
  who: string,
) => `${kinds.join(",")}\n${repos.join(",")}\n${who}`;

/** The key `olderTimeline` takes: the cursor and `timelineFilterKey`. */
export const olderTimelineKey = (before: string, filters: string) =>
  `${before}\n${filters}`;

const afterReleases = Effect.ensuring(
  Reactivity.invalidate([...releasesKey, ...runsKey]),
);

/** `owner` and `name` of a repository, for the API's paths. */
const repoParams = (repo: string) => {
  const [owner = "", name = ""] = repo.split("/");

  return { owner, name };
};

/**
 * Choose an impact for findings, or `overall`, or clear the choice with
 * `auto`, on the comparison the page showed.
 */
export const reviewRelease = UpkeepApi.runtime.fn(
  ({
    repo,
    ...payload
  }: {
    readonly repo: string;
    readonly snapshot: string;
    readonly targets: ReadonlyArray<string>;
    readonly impact: Domain.Impact | "auto";
  }) =>
    UpkeepApi.use((client) =>
      client.releases.review({ params: repoParams(repo), payload }),
    ).pipe(asDefects, afterReleases),
);

/** Compare a repository with its last release again, now. */
export const refreshRelease = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn((repo: string) =>
    UpkeepApi.use((client) =>
      client.releases.refresh({ params: repoParams(repo) }),
    ).pipe(asDefects, afterReleases),
  ),
);

/** Open an agent to prepare and publish the release, on the worker given. */
export const releaseAgent = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn(
    ({
      repo,
      ...payload
    }: {
      readonly repo: string;
      readonly snapshot: string;
      readonly worker: string;
    }) =>
      UpkeepApi.use((client) =>
        client.releases.agent({ params: repoParams(repo), payload }),
      ).pipe(asDefects, afterReleases),
  ),
);

/** Every pull request Shepherd looks after, and the repositories' settings. */
export const shepherdPage = UpkeepApi.query("shepherd", "get", {
  reactivityKeys: shepherdKey,
});

/** What Shepherd noticed on a pull request, newest first. */
export const shepherdEvents = Atom.family((id: string) =>
  UpkeepApi.query("shepherd", "events", {
    params: { id },
    reactivityKeys: shepherdKey,
  }),
);

/** The fixes Shepherd made on a pull request, newest first. */
export const shepherdFixes = Atom.family((id: string) =>
  UpkeepApi.query("shepherd", "fixes", {
    params: { id },
    reactivityKeys: shepherdKey,
  }),
);

const afterShepherd = Effect.ensuring(Reactivity.invalidate(shepherdKey));

/** Hand Shepherd one of your open pull requests; its first read finds its branch. */
export const addShepherdPr = UpkeepApi.runtime.fn(
  (pull: {
    readonly repo: string;
    readonly number: number;
    readonly title: string;
  }) =>
    UpkeepApi.use((client) => client.shepherd.add({ payload: pull })).pipe(
      asDefects,
      afterShepherd,
    ),
);

/**
 * Give a pull request its own setting, or null for its repository's. Either
 * answers someone else's pull request waiting for one.
 */
export const levelShepherdPr = UpkeepApi.runtime.fn(
  ({
    id,
    setting,
  }: {
    readonly id: string;
    readonly setting: Domain.ShepherdSetting | null;
  }) =>
    UpkeepApi.use((client) =>
      client.shepherd.level({ params: { id }, payload: { setting } }),
    ).pipe(asDefects, afterShepherd),
);

/**
 * Merge one of Shepherd's pull requests through a worker: a squash now when
 * it's ready, else auto-merge, so it merges once it is.
 */
export const mergeShepherdPr = Atom.family((_row: string) =>
  UpkeepApi.runtime.fn(
    (pull: { readonly repo: string; readonly number: number }) =>
      UpkeepApi.use((client) =>
        client.attention.command({
          payload: { kind: "shepherd-merge", ...pull },
        }),
      ).pipe(asDefects, Effect.ensuring(Reactivity.invalidate(runsKey))),
  ),
);

/**
 * Answer a held fix: Approve has its worker push it, Send back gives the
 * next fix your note, and Drop lets it go.
 */
export const answerShepherdFix = UpkeepApi.runtime.fn(
  ({
    run,
    answer,
    note,
  }: {
    readonly run: string;
    readonly answer: Domain.ShepherdDecision;
    readonly note?: string;
  }) =>
    UpkeepApi.use((client) =>
      client.shepherd.answer({
        params: { run },
        payload: note === undefined ? { answer } : { answer, note },
      }),
    ).pipe(asDefects, afterShepherd),
);

/** A pull request's own hours, or null to take its repository's. */
export const setShepherdHours = UpkeepApi.runtime.fn(
  ({
    id,
    hours,
  }: {
    readonly id: string;
    readonly hours: Domain.ShepherdHours | null;
  }) =>
    UpkeepApi.use((client) =>
      client.shepherd.hours({ params: { id }, payload: { hours } }),
    ).pipe(asDefects, afterShepherd),
);

/** A repository's hours, or null for where its work sites put it. */
export const setShepherdRepoHours = UpkeepApi.runtime.fn(
  ({
    repo,
    hours,
  }: {
    readonly repo: string;
    readonly hours: Domain.ShepherdHours | null;
  }) =>
    UpkeepApi.use((client) =>
      client.shepherd.repoHours({
        params: repoParams(repo),
        payload: { hours },
      }),
    ).pipe(asDefects, afterShepherd),
);

/** Pause all of Shepherd, or carry on. */
export const pauseShepherd = UpkeepApi.runtime.fn((paused: boolean) =>
  UpkeepApi.use((client) =>
    client.shepherd.pause({ payload: { paused } }),
  ).pipe(asDefects, afterShepherd),
);

/** Stop fixing a pull request until it's resumed. */
export const stopShepherdPr = UpkeepApi.runtime.fn((id: string) =>
  UpkeepApi.use((client) =>
    client.shepherd.stop({
      params: { id },
      payload: { reason: "Stopped from the dashboard" },
    }),
  ).pipe(asDefects, afterShepherd),
);

export const resumeShepherdPr = UpkeepApi.runtime.fn((id: string) =>
  UpkeepApi.use((client) => client.shepherd.resume({ params: { id } })).pipe(
    asDefects,
    afterShepherd,
  ),
);

/** Stop looking after a pull request, deleting what's kept of it. */
export const removeShepherdPr = UpkeepApi.runtime.fn((id: string) =>
  UpkeepApi.use((client) => client.shepherd.remove({ params: { id } })).pipe(
    asDefects,
    afterShepherd,
  ),
);

/** Set a repository's setting, or null for the one it starts on. */
export const setShepherdRepo = UpkeepApi.runtime.fn(
  ({
    repo,
    setting,
  }: {
    readonly repo: string;
    readonly setting: Domain.ShepherdSetting | null;
  }) =>
    UpkeepApi.use((client) =>
      client.shepherd.repo({ params: repoParams(repo), payload: { setting } }),
    ).pipe(asDefects, afterShepherd),
);

/**
 * The wiki's views: its home, or one group's pages, the gaps still to fill,
 * the filing log, and what was sent for it.
 */
export type WikiTab = "pages" | "gaps" | "log" | "sent";

export type Route = Data.TaggedEnum<{
  Chat: {
    readonly session: string;
    readonly machine: string;
  };
  Capture: {
    readonly text: string;
    readonly title: string;
    readonly repo: string;
  };
  Task: { readonly id: string };
  Thread: { readonly id: string };
  Shepherd: {};
  ShepherdPr: { readonly id: string };
  Activity: {};
  Attention: {};
  AttentionItem: { readonly url: string };
  Skills: {};
  Sources: {};
  Proposals: {};
  Reports: {};
  Report: { readonly id: string; readonly entry: string };
  /** A view of the wiki; `group` narrows its pages, such as `kind/spec`, or is empty. */
  Wiki: { readonly tab: WikiTab; readonly group: string };
  WikiPage: { readonly path: string };
  Releases: {};
  Release: { readonly repo: string };
  Repos: {};
  Repo: { readonly repo: string };
  Jobs: {};
  Job: { readonly id: string };
  Runs: {};
  Run: { readonly id: string };
}>;

export const Route = Data.taggedEnum<Route>();

/** Where the dashboard lives, from the page's `<base>`. */
const basePath = new URL(document.baseURI).pathname;

const jobsPattern = new URLPattern({ pathname: "/jobs{/}?" });

const capturePattern = new URLPattern({ pathname: "/capture{/}?" });

const runsPattern = new URLPattern({ pathname: "/runs{/}?" });

const reposPattern = new URLPattern({ pathname: "/repos{/}?" });

const attentionPattern = new URLPattern({ pathname: "/attention{/}?" });

/** An item's page, by its path on GitHub. */
const attentionItemPattern = new URLPattern({
  pathname: "/attention/:owner/:name/:kind(pull|issues)/:number(\\d+)",
});

const activityPattern = new URLPattern({ pathname: "/activity{/}?" });

const skillsPattern = new URLPattern({ pathname: "/skills{/}?" });

const sourcesPattern = new URLPattern({ pathname: "/sources{/}?" });

const proposalsPattern = new URLPattern({ pathname: "/proposals{/}?" });

const reportsPattern = new URLPattern({ pathname: "/reports{/}?" });

const reportPattern = new URLPattern({ pathname: "/reports/:id{/}?" });

const wikiPattern = new URLPattern({ pathname: "/wiki{/}?" });

const wikiTabPattern = new URLPattern({
  pathname: "/wiki/:tab(gaps|log|sent){/}?",
});

/** One group of the wiki's pages: a kind of source, or an owner's repositories. */
const wikiGroupPattern = new URLPattern({
  pathname: "/wiki/:by(kind|owner)/:name{/}?",
});

/** A wiki page, by its path in the wiki, such as `sources/wcag-2-2`. */
const wikiPagePattern = new URLPattern({ pathname: "/wiki/:path+" });

const repoPattern = new URLPattern({ pathname: "/repos/:owner/:name" });

const releasesPattern = new URLPattern({ pathname: "/releases{/}?" });

const releasePattern = new URLPattern({
  pathname: "/releases/:owner/:name",
});

const jobPattern = new URLPattern({ pathname: "/jobs/:id" });

const taskPattern = new URLPattern({ pathname: "/tasks/:id" });

const threadPattern = new URLPattern({ pathname: "/threads/:id" });

const shepherdPattern = new URLPattern({ pathname: "/shepherd{/}?" });

const shepherdPrPattern = new URLPattern({ pathname: "/shepherd/:id" });

const runPattern = new URLPattern({ pathname: "/runs/:id" });

const parseRoute = (): Route => {
  const path = location.pathname.startsWith(basePath)
    ? `/${location.pathname.slice(basePath.length)}`
    : location.pathname;

  if (jobsPattern.test({ pathname: path })) return Route.Jobs();

  if (capturePattern.test({ pathname: path }))
    return Route.Capture(parseCaptureQuery(location.search));

  if (runsPattern.test({ pathname: path })) return Route.Runs();

  if (reposPattern.test({ pathname: path })) return Route.Repos();

  if (attentionPattern.test({ pathname: path })) return Route.Attention();

  const item = attentionItemPattern.exec({ pathname: path })?.pathname.groups;

  if (
    item?.["owner"] !== undefined &&
    item["name"] !== undefined &&
    item["kind"] !== undefined &&
    item["number"] !== undefined
  ) {
    return Route.AttentionItem({
      url: `https://github.com/${decodeURIComponent(item["owner"])}/${decodeURIComponent(item["name"])}/${item["kind"]}/${item["number"]}`,
    });
  }

  if (activityPattern.test({ pathname: path })) return Route.Activity();

  if (skillsPattern.test({ pathname: path })) return Route.Skills();

  if (sourcesPattern.test({ pathname: path })) return Route.Sources();

  if (proposalsPattern.test({ pathname: path })) return Route.Proposals();

  if (reportsPattern.test({ pathname: path })) return Route.Reports();

  const reportId = reportPattern.exec({ pathname: path })?.pathname.groups[
    "id"
  ];

  if (reportId !== undefined) {
    const entry = new URLSearchParams(location.search).get("entry") ?? "";

    return Route.Report({ id: decodeURIComponent(reportId), entry });
  }

  if (wikiPattern.test({ pathname: path }))
    return Route.Wiki({ tab: "pages", group: "" });

  const wikiTab = wikiTabPattern.exec({ pathname: path })?.pathname.groups[
    "tab"
  ];

  if (wikiTab === "gaps" || wikiTab === "log" || wikiTab === "sent")
    return Route.Wiki({ tab: wikiTab, group: "" });

  const wikiGroup = wikiGroupPattern.exec({ pathname: path })?.pathname.groups;

  if (wikiGroup?.["by"] !== undefined && wikiGroup["name"] !== undefined) {
    return Route.Wiki({
      tab: "pages",
      group: `${wikiGroup["by"]}/${decodeURIComponent(wikiGroup["name"])}`,
    });
  }

  const wikiPage = wikiPagePattern.exec({ pathname: path })?.pathname.groups[
    "path"
  ];

  if (wikiPage !== undefined) {
    return Route.WikiPage({
      path: wikiPage.split("/").map(decodeURIComponent).join("/"),
    });
  }

  if (releasesPattern.test({ pathname: path })) return Route.Releases();

  const taskId = taskPattern.exec({ pathname: path })?.pathname.groups["id"];

  if (taskId !== undefined)
    return Route.Task({ id: decodeURIComponent(taskId) });

  const threadId = threadPattern.exec({ pathname: path })?.pathname.groups[
    "id"
  ];

  if (threadId !== undefined)
    return Route.Thread({ id: decodeURIComponent(threadId) });

  if (shepherdPattern.test({ pathname: path })) return Route.Shepherd();

  const shepherdPr = shepherdPrPattern.exec({ pathname: path })?.pathname
    .groups["id"];

  if (shepherdPr !== undefined)
    return Route.ShepherdPr({ id: decodeURIComponent(shepherdPr) });

  const release = releasePattern.exec({ pathname: path })?.pathname.groups;

  if (release?.["owner"] !== undefined && release["name"] !== undefined) {
    return Route.Release({
      repo: `${decodeURIComponent(release["owner"])}/${decodeURIComponent(release["name"])}`,
    });
  }

  const repo = repoPattern.exec({ pathname: path })?.pathname.groups;

  if (repo?.["owner"] !== undefined && repo["name"] !== undefined) {
    return Route.Repo({
      repo: `${decodeURIComponent(repo["owner"])}/${decodeURIComponent(repo["name"])}`,
    });
  }

  const job = jobPattern.exec({ pathname: path })?.pathname.groups["id"];

  if (job !== undefined) return Route.Job({ id: decodeURIComponent(job) });

  const id = runPattern.exec({ pathname: path })?.pathname.groups["id"];

  // The chat with the general agent is where the app opens
  if (id === undefined) {
    const params = new URLSearchParams(location.search);

    return Route.Chat({
      session: params.get("session")?.trim() ?? "",
      machine: params.get("machine")?.trim() ?? "",
    });
  }

  return Route.Run({ id: decodeURIComponent(id) });
};

/** The link within the dashboard that a click lands on, if any. */
const appLink = (event: MouseEvent) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return undefined;
  }

  const link = event
    .composedPath()
    .find((target) => target instanceof HTMLAnchorElement);

  if (
    link === undefined ||
    link.target !== "" ||
    link.hasAttribute("download") ||
    link.origin !== location.origin ||
    !link.pathname.startsWith(basePath)
  ) {
    return undefined;
  }

  return link;
};

/** Show another page of the dashboard without a full reload. */
export const navigate = (href: string) => {
  const next = new URL(href, document.baseURI).href;

  if (next !== location.href) {
    history.pushState(null, "", next);
    window.scrollTo(0, 0);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }
};

/**
 * The page to show, from the URL's path. Links within the dashboard change the
 * path without reloading, and the back and forward buttons follow it.
 */
export const route = Atom.readable((get) => {
  const update = () => get.setSelf(parseRoute());

  const onClick = (event: MouseEvent) => {
    const link = appLink(event);

    if (link === undefined) return;

    event.preventDefault();

    if (link.href !== location.href) {
      history.pushState(null, "", link.href);
      window.scrollTo(0, 0);
      update();
    }
  };

  window.addEventListener("popstate", update);
  document.addEventListener("click", onClick);
  get.addFinalizer(() => {
    window.removeEventListener("popstate", update);
    document.removeEventListener("click", onClick);
  });

  return parseRoute();
});

const HomeAssistantProperties = Schema.Struct({
  type: Schema.Literal("home-assistant/properties"),
});

/**
 * Whether Home Assistant hides its sidebar and header around the dashboard.
 * Under ingress the page asks for Home Assistant's kiosk mode, and it's on
 * once Home Assistant answers, so an older one that ignores kiosk mode keeps
 * its own sidebar and header and the page offers no second way to them.
 */
export const homeAssistantKiosk = Atom.readable((get) => {
  if (window.parent === window) return false;

  const onMessage = (event: MessageEvent) => {
    if (
      event.source === window.parent &&
      Schema.is(HomeAssistantProperties)(event.data)
    ) {
      get.setSelf(true);
    }
  };

  window.addEventListener("message", onMessage);
  get.addFinalizer(() => window.removeEventListener("message", onMessage));
  window.parent.postMessage(
    { type: "home-assistant/subscribe-properties", kioskMode: true },
    "*",
  );

  return false;
});

/** Shows or hides Home Assistant's sidebar over the page, in kiosk mode. */
export const toggleHomeAssistantSidebar = () =>
  window.parent.postMessage({ type: "home-assistant/toggle-menu" }, "*");

/** Links resolve against the page's base, so they work under any prefix. */
export * from "./hrefs.ts";
