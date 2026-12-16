/**
 * Watches this machine's OpenCode for agents stuck on a permission prompt, and
 * lets you answer them from anywhere. Every 15 seconds the worker asks the
 * background service, found from its registration file, for the prompts
 * waiting in each place it has loaded. Once one has waited a minute, so a
 * prompt answered at once never shows, the worker tells the server, which
 * shows it as needing you with Allow once, Always and Deny, and asks it in
 * your Plannotator Inbox, one thread for each session's prompts. An answer
 * from any of those is carried out here through OpenCode's reply endpoint. A
 * prompt answered anywhere else (the OpenCode app, the dashboard, a phone)
 * has its Inbox question withdrawn, so nothing asks about one that's gone.
 * Once none of a session's prompts waits, its thread is archived. It
 * sends the whole set each time it changes, so a prompt answered or lost to a
 * restart clears, and a machine without OpenCode sends none. The watcher
 * reads the same prompts to mark a worker blocked. What each prompt says
 * about its call (why, what it runs, where and how far it reaches) is read
 * once per prompt by `PromptDetail`.
 */
import { Api } from "@timmo001/effect-gh";
import { Client, Domain } from "@upkeep/api";
import { Clock, Effect, Option, Ref, Schedule, Schema } from "effect";
import {
  type HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { run } from "./Command";
import { reason as reasonOfCause } from "./Failure";
import * as InboxTell from "./InboxTell";
import * as Detail from "./PromptDetail";
import * as Settings from "./settings";
import * as Watch from "./workers/Watch";
import { WorkerFailed } from "./workers/Panes";

/** How long a prompt waits before it counts as needing you. */
export const patience = 60_000;

/** How long GitHub or git may take to say what a prompt reaches before it's shown without. */
const lookupLimit = "3 seconds";

/** How a prompt is answered, and what a denial tells the agent. */
export interface Reply {
  readonly decision: Domain.PromptDecision;
  readonly message?: string;
}

/** The Inbox question's choices; `always` is saved per project, so it says which. */
export const choicesFor = Domain.promptChoices;

/** The project OpenCode saves an Always for. */
export const projectOf = Domain.promptProject;

const Answer = Schema.Struct({
  selected: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
  other: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/** Your answer to a prompt's question as OpenCode takes it, or none. */
export const replyOf = (answer: typeof Answer.Type): Option.Option<Reply> => {
  const chosen = answer.selected?.[0] ?? "";

  const note = [answer.note, answer.other]
    .flatMap((text) => (text?.trim() ? [text.trim()] : []))
    .join("\n\n");

  const denied: Reply =
    note === ""
      ? { decision: "reject" }
      : { decision: "reject", message: note };

  if (chosen === "Allow once") return Option.some({ decision: "once" });

  if (chosen.startsWith("Always")) return Option.some({ decision: "always" });

  if (chosen === "Deny" || chosen === "Deny with a note")
    return Option.some(denied);

  // A note of your own instead of a choice denies it with the note
  return note === "" ? Option.none() : Option.some(denied);
};

/** What the Inbox question says: what's wanted, what it runs, where, how far it reaches, why and the choices. */
export const questionBody = (
  prompt: Domain.PermissionPrompt,
  task: string | null,
) => {
  const project = projectOf(prompt.directory);
  const choices = choicesFor(project, prompt.savesAlways);

  return [
    `### ${prompt.title ?? "An agent"} is waiting on permission`,
    "",
    ":::question",
    `Allow ${Domain.promptWants(prompt)}?`,
    "",
    [
      `Session: ${prompt.title ?? prompt.session} (${prompt.session})`,
      ...(task === null ? [] : [`Task: ${task}`]),
      ...(prompt.command === null ? [] : [`Runs: ${prompt.command}`]),
      prompt.where === null
        ? `In: ${prompt.directory}`
        : `Where: ${prompt.where}`,
      ...(prompt.exposure === null ? [] : [`Exposure: ${prompt.exposure}`]),
      ...(prompt.reason === null ? [] : [`Why: ${prompt.reason}`]),
      prompt.savesAlways
        ? `Always is saved for the ${project} project, not everywhere.`
        : "Always isn't offered: this tool asks every time.",
    ].join("\n"),
    "",
    `- [ ] ${choices.once}`,
    ...(choices.always === null ? [] : [`- [ ] ${choices.always}`]),
    `- [ ] ${choices.deny}`,
    `- [ ] ${choices.note}`,
    "Stopped: the agent waits on this",
    ":::",
  ].join("\n");
};

/** The `owner/repo` a prompt's tool targets, from words such as `timmo001/system-bridge#12`. */
const reposOf = (prompt: Domain.PermissionPrompt) =>
  new Set(
    [prompt.action, ...prompt.resources]
      .flatMap((text) => text.split(/\s+/))
      .flatMap((word) => {
        const match = /^([\w.-]+\/[\w.-]+?)(?:#\d+)?[,.:;]?$/.exec(word);

        return match?.[1] === undefined ? [] : [match[1].toLowerCase()];
      }),
  );

/** Whether a task is about a repo: one of its issues or pull requests, or its name in the title. */
const taskTouches = (task: Domain.Task, repo: string) => {
  const name = repo.split("/")[1] ?? repo;

  const words = (text: string) =>
    text.toLowerCase().replaceAll(/[-_\s]+/g, " ");

  return (
    task.links.some(
      (link) =>
        (link.kind === "issue" || link.kind === "pull") &&
        link.ref.toLowerCase().includes(repo),
    ) || words(task.title).includes(words(name))
  );
};

/**
 * The open task a prompt belongs to, of those linked to its session: the one
 * about the repo its tool targets, else the one the session was linked to
 * last. None when that isn't clear, rather than a guess.
 */
export const taskFor = (
  tasks: ReadonlyArray<Domain.Task>,
  prompt: Domain.PermissionPrompt,
): Domain.Task | null => {
  const linkedAt = (task: Domain.Task) =>
    Math.max(
      ...task.links
        .filter(
          (link) => link.kind === "session" && link.ref === prompt.session,
        )
        .map((link) => link.at),
    );

  const candidates = tasks.filter(
    (task) => task.endedAt === null && Number.isFinite(linkedAt(task)),
  );

  const repos = reposOf(prompt);

  if (repos.size > 0) {
    const touching = candidates.filter((task) =>
      [...repos].some((repo) => taskTouches(task, repo)),
    );

    if (touching.length === 1) return touching[0] ?? null;

    if (touching.length > 1) return null;
  }

  if (candidates.length <= 1) return candidates[0] ?? null;

  const [latest, next] = candidates.toSorted(
    (a, b) => linkedAt(b) - linkedAt(a),
  );

  return latest !== undefined &&
    next !== undefined &&
    linkedAt(latest) > linkedAt(next)
    ? latest
    : null;
};

/** The Inbox thread a task follows its work in, if it has one. */
const threadOf = (task: Domain.Task | null) =>
  task?.links.findLast((link) => link.kind === "thread")?.ref ?? null;

/** Where a prompt's question was asked: `<message>/<question>`. */
export interface Asked {
  readonly message: string;
  readonly key: string;
  readonly project: string;
  /** The thread of the task it belongs to, where its follow-up lives. */
  readonly followUp: string | null;
}

/** What the lifecycle does in the world, so a test can stand in for it. */
export interface Ports<E, R> {
  /** Ask the prompt in the Inbox. Asking again for one asked returns the first. */
  readonly ask: (prompt: Domain.PermissionPrompt) => Effect.Effect<Asked, E, R>;
  /** Your answer to its question, or none while it waits. */
  readonly answer: (asked: Asked) => Effect.Effect<Option.Option<Reply>, E, R>;
  /** Reply to OpenCode. */
  readonly reply: (
    prompt: Domain.PermissionPrompt,
    reply: Reply,
  ) => Effect.Effect<void, E, R>;
  /** Take its question back, as the prompt was answered elsewhere. */
  readonly withdraw: (
    asked: Asked,
    prompt: Domain.PermissionPrompt,
  ) => Effect.Effect<void, E, R>;
  /** Archive the session's prompt thread, as nothing in it waits any more. */
  readonly archive: (asked: Asked) => Effect.Effect<void, E, R>;
}

interface Kept {
  readonly prompt: Domain.PermissionPrompt;
  readonly asked: Asked;
  /** Answered or gone, and its question settled; kept until its thread is archived. */
  readonly settled: boolean;
}

/**
 * The Inbox side of the prompts: a pass gets the prompts that have waited
 * past `patience` and the ids of every one still pending, asks each new one
 * once, carries out an answer once, withdraws the question of one that
 * vanished unanswered, and archives a session's thread once none of its
 * prompts waits, however each was answered or the session stopped.
 */
export const lifecycle = <E, R>(ports: Ports<E, R>) =>
  Effect.gen(function* () {
    const kept = yield* Ref.make<ReadonlyMap<string, Kept>>(new Map());

    const failed = (what: string, id: string) =>
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `Couldn't ${what} for permission prompt ${id}: ${reasonOfCause(cause)}`,
        ),
      );

    const set = (id: string, value: Kept | null) =>
      Ref.update(kept, (before) => {
        const next = new Map(before);

        if (value === null) next.delete(id);
        else next.set(id, value);

        return next;
      });

    return Effect.fnUntraced(function* (
      waiting: ReadonlyArray<Domain.PermissionPrompt>,
      live: ReadonlySet<string>,
    ) {
      for (const [id, entry] of yield* Ref.get(kept)) {
        if (entry.settled) continue;

        if (!live.has(id)) {
          yield* ports
            .withdraw(entry.asked, entry.prompt)
            .pipe(
              Effect.andThen(set(id, { ...entry, settled: true })),
              failed("withdraw its question", id),
            );

          continue;
        }

        yield* ports.answer(entry.asked).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (reply) =>
                ports
                  .reply(entry.prompt, reply)
                  .pipe(Effect.andThen(set(id, { ...entry, settled: true }))),
            }),
          ),
          failed("read or carry out your answer", id),
        );
      }

      // Taken before any is archived, so one settled this pass isn't asked again
      const asking = yield* Ref.get(kept);

      for (const [session, entries] of Map.groupBy(
        asking.values(),
        (entry) => entry.prompt.session,
      )) {
        const [first] = entries;

        if (first === undefined || entries.some((entry) => !entry.settled))
          continue;

        yield* ports
          .archive(first.asked)
          .pipe(
            Effect.andThen(
              Effect.forEach(entries, (entry) => set(entry.prompt.id, null)),
            ),
            failed("archive the prompt thread", session),
          );
      }

      for (const prompt of waiting) {
        if (asking.has(prompt.id)) continue;

        yield* ports.ask(prompt).pipe(
          Effect.flatMap((asked) =>
            set(prompt.id, { prompt, asked, settled: false }),
          ),
          failed("ask in the Inbox", prompt.id),
        );
      }
    });
  });

const Thread = Schema.fromJsonString(
  Schema.Struct({
    thread: Schema.Struct({
      messages: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          questions: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                key: Schema.String,
                state: Schema.String,
                answer: Schema.optionalKey(Schema.NullOr(Answer)),
              }),
            ),
          ),
        }),
      ),
    }),
  }),
);

/** This machine's OpenCode service, once it's registered. */
type Service =
  Effect.Success<typeof Watch.openCodeService> extends Option.Option<infer S>
    ? S
    : never;

/** The ports on this machine: the Plannotator Inbox here, and OpenCode's reply endpoint. */
const realPorts = (service: Service) => {
  const { client } = service;

  const send = (message: InboxTell.Message) => InboxTell.send(message);

  const ports = {
    ask: Effect.fnUntraced(function* (prompt: Domain.PermissionPrompt) {
      const project = InboxTell.projectOf(yield* Settings.load());

      const task = yield* Client.pipe(
        Effect.flatMap((upkeep) => upkeep.work.tasks()),
        Effect.map((tasks) => taskFor(tasks, prompt)),
        Effect.orElseSucceed(() => null),
      );

      const sent = yield* send({
        project_path: project,
        thread: `Permission prompts: ${prompt.session}`,
        subject: `Permission prompts: ${prompt.title ?? prompt.session}`,
        body: questionBody(prompt, task?.title ?? null),
        idempotency_key: `upkeep-permission-${prompt.id}`,
      });

      return {
        message: sent.message_id,
        key: sent.questions?.at(-1)?.key ?? "",
        project,
        followUp: threadOf(task),
      };
    }),
    answer: (asked: Asked) =>
      run(
        "plannotator",
        [
          "inbox",
          "call",
          "read_thread",
          JSON.stringify({
            project_path: asked.project,
            message_id: asked.message,
            format: "full",
            include_resolved: true,
            limit: 20,
          }),
        ],
        { cwd: asked.project, trusted: "" },
      ).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Thread)),
        Effect.map(({ thread }) => {
          const question = thread.messages
            .find(({ id }) => id === asked.message)
            ?.questions?.find(
              (each) => asked.key === "" || each.key === asked.key,
            );

          return question?.state === "sent" && question.answer != null
            ? replyOf(question.answer)
            : Option.none<Reply>();
        }),
      ),
    reply: (prompt: Domain.PermissionPrompt, reply: Reply) =>
      replyToOpenCode(client, {
        ...reply,
        session: prompt.session,
        id: prompt.id,
      }),
    withdraw: (asked: Asked, prompt: Domain.PermissionPrompt) =>
      asked.key === ""
        ? Effect.void
        : send({
            project_path: asked.project,
            reply_to: asked.message,
            body: `Answered elsewhere: ${prompt.title ?? prompt.session} no longer waits on ${Domain.promptWants(prompt)}. Nothing to do.`,
            idempotency_key: `upkeep-permission-gone-${prompt.id}`,
            supersedes: [`${asked.message}/${asked.key}`],
          }).pipe(Effect.asVoid),
  };

  return ports;
};

/**
 * Reply to a pending request through OpenCode: allow it once or always, or
 * deny it with a note the agent sees. One that's already answered, such as in
 * the OpenCode app, counts as answered.
 */
export const replyToOpenCode = (
  client: HttpClient.HttpClient,
  input: {
    readonly session: string;
    readonly id: string;
    readonly decision: Domain.PromptDecision;
    readonly message?: string | undefined;
  },
) =>
  HttpClientRequest.post(
    `/api/session/${encodeURIComponent(input.session)}/permission/${encodeURIComponent(input.id)}/reply`,
  ).pipe(
    HttpClientRequest.bodyJsonUnsafe({
      decision: input.decision,
      ...(input.message !== undefined &&
        input.message !== "" && { message: input.message }),
    }),
    client.execute,
    Effect.asVoid,
    Effect.catchIf(
      (error) => error.response?.status === 404,
      () => Effect.void,
    ),
  );

/**
 * Carry out an answer from the dashboard or a phone on this machine's
 * OpenCode, as the server asks it down the machine's channel.
 */
export const answerHere = Effect.fnUntraced(function* (input: {
  readonly session: string;
  readonly id: string;
  readonly decision: Domain.PromptDecision;
  readonly message?: string | undefined;
}) {
  const service = yield* Watch.openCodeService.pipe(
    Effect.mapError((error) => new WorkerFailed({ message: String(error) })),
  );

  if (Option.isNone(service))
    return yield* new WorkerFailed({ message: "OpenCode isn't running here" });

  yield* replyToOpenCode(service.value.client, input).pipe(
    Effect.mapError((error) => new WorkerFailed({ message: String(error) })),
  );
});

/** What GitHub says about a repository. */
const RepoInfo = Schema.Struct({
  private: Schema.Boolean,
  size: Schema.Finite,
});

/** Whether a repository is public and how big, or none when GitHub can't say in time. */
const repoFacts = (repo: string) =>
  Api.json({ endpoint: `repos/${repo}`, method: "GET" }, RepoInfo).pipe(
    Effect.timeoutOption(lookupLimit),
    Effect.orElseSucceed(() => Option.none<Detail.RepoFacts>()),
  );

/** The GitHub repository a checkout's remote points at, or none. */
const remoteRepo = (cwd: string, remote: string) =>
  run("git", ["-C", cwd, "remote", "get-url", remote], {
    cwd,
    trusted: "",
  }).pipe(
    Effect.map((url) => Option.fromNullishOr(Detail.repoIn(url.trim()))),
    Effect.timeoutOption(lookupLimit),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

/** Everything a prompt says about its call besides the request itself. */
type Said = Pick<
  Domain.PermissionPrompt,
  "reason" | "command" | "where" | "exposure" | "reach" | "savesAlways"
>;

/**
 * What a request says about its call: why, from its message and the turn
 * before it, and what it runs, where and how far it reaches, asking GitHub
 * about the repositories it reaches.
 */
const describe = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  request: Watch.PermissionRequest & { readonly directory: string },
) {
  const { source } = request;

  const parts =
    source === undefined
      ? []
      : yield* client
          .get(`/api/session/${request.sessionID}/message/${source.messageID}`)
          .pipe(
            Effect.flatMap(
              HttpClientResponse.schemaBodyJson(Detail.AskingMessage),
            ),
            Effect.map(({ data }) => data.content ?? []),
            Effect.orElseSucceed(() => []),
          );

  const earlier =
    source === undefined
      ? []
      : yield* client
          .get(`/api/session/${request.sessionID}/message`, {
            urlParams: { limit: "8" },
          })
          .pipe(
            Effect.flatMap(
              HttpClientResponse.schemaBodyJson(Detail.RecentMessages),
            ),
            Effect.map(({ data }) => Detail.turnBefore(data, source.messageID)),
            Effect.orElseSucceed(() => []),
          );

  const target = Detail.targetOf(request, parts);

  const remotes = new Map(
    yield* Effect.forEach(Detail.pushesOf(target), ({ cwd, remote }) =>
      remoteRepo(cwd, remote).pipe(
        Effect.map((repo) =>
          Option.match(repo, {
            onNone: () => [],
            onSome: (found) => [[`${cwd}\n${remote}`, found] as const],
          }),
        ),
      ),
    ).pipe(Effect.map((found) => found.flat())),
  );

  const facts = new Map(
    yield* Effect.forEach(
      Detail.reposOfTarget(target, remotes),
      (repo) =>
        repoFacts(repo).pipe(
          Effect.map((known) =>
            Option.match(known, {
              onNone: () => [],
              onSome: (found) => [[repo, found] as const],
            }),
          ),
        ),
      { concurrency: 2 },
    ).pipe(Effect.map((found) => found.flat())),
  );

  return {
    reason: Detail.reasonOf(request, parts, earlier),
    ...Detail.detailOf(request, target, facts, remotes),
  } satisfies Said;
});

/**
 * The prompts that have waited past `patience`, with what each says about
 * its call, read when each was first seen and kept to the ones still
 * waiting, so GitHub is asked about each once. Also every pending id. None
 * when OpenCode isn't running here.
 */
const waiting = Effect.fnUntraced(function* (
  seen: Ref.Ref<ReadonlyMap<string, number>>,
  said: Ref.Ref<ReadonlyMap<string, Said>>,
) {
  const service = yield* Watch.openCodeService;

  if (Option.isNone(service)) {
    yield* Ref.set(seen, new Map());
    yield* Ref.set(said, new Map());

    return { prompts: [], live: new Set<string>() };
  }

  const { client } = service.value;
  const requests = yield* Watch.permissionRequests(client);
  const now = yield* Clock.currentTimeMillis;

  const firstSeen = yield* Ref.updateAndGet(
    seen,
    (before) =>
      new Map(
        requests.map((request) => [request.id, before.get(request.id) ?? now]),
      ),
  );

  const known = yield* Ref.updateAndGet(
    said,
    (before) =>
      new Map([...before].filter(([id]) => requests.some((r) => r.id === id))),
  );

  const prompts = yield* Effect.forEach(
    requests.filter(
      (request) => now - (firstSeen.get(request.id) ?? now) >= patience,
    ),
    (request) =>
      Effect.gen(function* () {
        const title = yield* client
          .get(`/api/session/${request.sessionID}`)
          .pipe(
            Effect.flatMap(
              HttpClientResponse.schemaBodyJson(
                Schema.Struct({
                  data: Schema.Struct({
                    title: Schema.optionalKey(Schema.String),
                  }),
                }),
              ),
            ),
            Effect.map(({ data }) => data.title ?? null),
            Effect.orElseSucceed(() => null),
          );

        const detail =
          known.get(request.id) ?? (yield* describe(client, request));

        yield* Ref.update(said, (before) =>
          new Map(before).set(request.id, detail),
        );

        return {
          id: request.id,
          session: request.sessionID,
          title,
          directory: request.directory,
          action: request.action,
          resources: request.resources,
          ...detail,
        } satisfies Domain.PermissionPrompt;
      }),
    { concurrency: 4 },
  );

  return { prompts, live: new Set(requests.map((request) => request.id)) };
});

/** Tell the server about the prompts left waiting, following them until the worker stops. */
export const follow = Effect.gen(function* () {
  const client = yield* Client;
  const seen = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const said = yield* Ref.make<ReadonlyMap<string, Said>>(new Map());

  // The prompts the server last took, so an unchanged set isn't sent again
  const sent = yield* Ref.make(Option.none<string>());

  const inbox = yield* lifecycle({
    // The ports read the service each pass, as it may start or restart
    ask: (prompt: Domain.PermissionPrompt) =>
      withService((service) => realPorts(service).ask(prompt)),
    answer: (asked: Asked) =>
      withService((service) => realPorts(service).answer(asked)),
    reply: (prompt: Domain.PermissionPrompt, reply: Reply) =>
      withService((service) => realPorts(service).reply(prompt, reply)),
    withdraw: (asked: Asked, prompt: Domain.PermissionPrompt) =>
      withService((service) => realPorts(service).withdraw(asked, prompt)),
    archive: (asked: Asked) =>
      InboxTell.archive(asked.message, asked.project, asked.followUp),
  });

  const check = Effect.gen(function* () {
    const { prompts, live } = yield* waiting(seen, said);

    yield* inbox(prompts, live);

    const ids = prompts
      .map((prompt) => `${prompt.id}:${prompt.reason ?? ""}`)
      .toSorted()
      .join(",");

    if (Option.contains(yield* Ref.get(sent), ids)) return;

    yield* client.work.putPrompts({ payload: { prompts } });
    yield* Ref.set(sent, Option.some(ids));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logDebug("Couldn't check OpenCode's permission prompts", cause),
    ),
  );

  yield* check.pipe(Effect.repeat(Schedule.spaced("15 seconds")));
});

/** Run something against this machine's OpenCode service, failing when it isn't running. */
const withService = <A, E, R>(
  use: (service: Service) => Effect.Effect<A, E, R>,
) =>
  Watch.openCodeService.pipe(
    Effect.flatMap((service): Effect.Effect<A, E | string, R> =>
      Option.isNone(service)
        ? Effect.fail("OpenCode isn't running here")
        : use(service.value),
    ),
  );
