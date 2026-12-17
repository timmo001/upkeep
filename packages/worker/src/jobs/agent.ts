/**
 * Running an OpenCode agent headless: check the model and variant are there,
 * create a session with them, and read what the agent said last. Heal's fixes
 * and held skill changes start their agents the same way.
 */
import { Api } from "@timmo001/effect-gh";
import { Effect, Option, Schedule, Schema } from "effect";
import * as JobSessions from "../JobSessions";
import { pushed } from "../Reporter";
import type * as Settings from "../settings";
import { run } from "./bump";
import { CommitFiles, routine } from "./watch";

export class AgentFailed extends Schema.TaggedError<AgentFailed>()(
  "AgentFailed",
  { message: Schema.String },
) {}

type Options = { readonly cwd: string; readonly trusted: string };

const Session = Schema.Struct({
  data: Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^ses[\w-]+$/)),
    location: Schema.Struct({ directory: Schema.String }),
    model: Schema.optionalKey(
      Schema.Struct({
        id: Schema.String,
        providerID: Schema.String,
        variant: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
});

const Catalogue = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      providerID: Schema.String,
      variants: Schema.Array(Schema.Struct({ id: Schema.String })),
    }),
  ),
});

/** An agent's model and variant, without what it's for. */
export type Model = Pick<Settings.Agent, "model" | "variant">;

/**
 * Wait for `models` to list `model`. OpenCode's service lists models from
 * what it has loaded so far, so while it restarts or reloads its providers a
 * model can be missing for a moment: a listing without it is tried again,
 * six more times 10 seconds apart, while a listing that fails isn't.
 */
export const modelListed = <E, R>(
  models: Effect.Effect<string, E, R>,
  model: string,
) =>
  models.pipe(
    Effect.flatMap((output) =>
      output.split("\n").some((line) => line.trim() === model)
        ? Effect.void
        : Effect.fail(
            new AgentFailed({
              message: `OpenCode has no model ${model}`,
            }),
          ),
    ),
    Effect.retry({
      schedule: Schedule.spaced("10 seconds"),
      times: 6,
      while: (error) =>
        error instanceof AgentFailed &&
        error.message.startsWith("OpenCode has no model"),
    }),
  );

/** Check the model and variant are available here, as dot's Herdr launcher does. */
const resolveModel = Effect.fnUntraced(function* (
  opencode: string,
  agent: Model,
  options: Options,
) {
  yield* modelListed(run(opencode, ["models"], options), agent.model);

  const slash = agent.model.indexOf("/");
  const providerID = agent.model.slice(0, slash);
  const id = agent.model.slice(slash + 1);

  if (agent.variant !== undefined) {
    const catalogue = yield* run(
      opencode,
      [
        "api",
        "get",
        `/api/model?location%5Bdirectory%5D=${encodeURIComponent(options.cwd)}`,
      ],
      options,
    ).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(Catalogue)),
      ),
    );

    const model = catalogue.data.find(
      (entry) => entry.id === id && entry.providerID === providerID,
    );

    if (!model?.variants.some((entry) => entry.id === agent.variant))
      return yield* new AgentFailed({
        message: `${agent.model} has no variant ${agent.variant}`,
      });
  }

  return { id, providerID, variant: agent.variant };
});

/** A model and variant as messages name them: `provider/model#variant`. */
export const modelName = (model: Model) =>
  model.variant === undefined ? model.model : `${model.model}#${model.variant}`;

/**
 * The model and variant a session runs on, as OpenCode has it now, such as
 * a copy of a session someone else started; none when it can't be read.
 */
export const sessionModel = (
  opencode: string,
  session: string,
  options: Options,
) =>
  run(opencode, ["api", "get", `/api/session/${session}`], options).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Session))),
    Effect.map(({ data }) =>
      data.model === undefined
        ? null
        : modelName({
            model: `${data.model.providerID}/${data.model.id}`,
            ...(data.model.variant !== undefined && {
              variant: data.model.variant,
            }),
          }),
    ),
    Effect.orElseSucceed(() => null),
  );

/**
 * What an agent writing in the Plannotator Inbox is told, so each message
 * says which model wrote it.
 */
const signInbox = (model: string) =>
  `End every message you send in the Plannotator Inbox with this line, as it is: _Agent: \`${model}\`_`;

/**
 * A prompt with the line that has the agent end its Inbox messages with the
 * model and variant its session runs on, read from OpenCode, so a resumed or
 * copied session names the model it really has.
 */
export const signed = Effect.fnUntraced(function* (
  opencode: string,
  session: string,
  prompt: string,
  options: Options,
) {
  const model = yield* sessionModel(opencode, session, options);

  return model === null ? prompt : `${prompt}\n\n${signInbox(model)}`;
});

/**
 * Create the session with its model set, and check OpenCode kept both. With
 * no model it gets OpenCode's default. `extra` gives it a title, and metadata
 * OpenCode keeps for whoever reads it back; without any, it's marked as the
 * run's, so it's archived once the run is resolved.
 */
export const createSession = Effect.fnUntraced(function* (
  opencode: string,
  agent: Model | null,
  options: Options,
  extra: {
    readonly title?: string;
    readonly metadata?: Readonly<
      Record<string, Readonly<Record<string, string | number | boolean>>>
    >;
  } = {},
) {
  const model =
    agent === null ? null : yield* resolveModel(opencode, agent, options);

  const session = yield* run(
    opencode,
    [
      "api",
      "post",
      "/api/session",
      "--data",
      JSON.stringify({
        location: { directory: options.cwd },
        ...(model !== null && { model }),
        ...extra,
        metadata: extra.metadata ?? (yield* JobSessions.metadata),
      }),
    ],
    options,
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Session))),
  );

  if (session.data.location.directory !== options.cwd)
    return yield* new AgentFailed({
      message: "OpenCode created the session in another directory",
    });

  if (
    model !== null &&
    (session.data.model?.id !== model.id ||
      session.data.model.providerID !== model.providerID ||
      session.data.model.variant !== model.variant)
  )
    return yield* new AgentFailed({
      message: "OpenCode didn't select the model and variant asked for",
    });

  return session.data.id;
});

const Comparison = Schema.Struct({
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.String,
      commit: Schema.Struct({ message: Schema.String }),
    }),
  ),
});

/**
 * Record each commit pushed between two tips as the run's changes, each with
 * whether it only moved versions, lockfiles or pins, so the inbox can fold
 * a fix that did no more away. One that can't be read counts as more.
 */
export const recordCommits = Effect.fnUntraced(function* (
  repo: string,
  before: string,
  after: string,
) {
  const { commits } = yield* Api.json(
    { endpoint: `repos/${repo}/compare/${before}...${after}`, method: "GET" },
    Comparison,
  ).pipe(Effect.orElseSucceed(() => ({ commits: [] })));

  for (const { sha, commit } of commits) {
    const moved = yield* Api.json(
      { endpoint: `repos/${repo}/commits/${sha}`, method: "GET" },
      CommitFiles,
    ).pipe(
      Effect.map(({ files }) => routine(files)),
      Effect.orElseSucceed(() => false),
    );

    yield* pushed(repo, sha, commit.message.split("\n")[0] ?? "", moved);
  }
});

const Messages = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      time: Schema.Struct({ created: Schema.Finite }),
      content: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            type: Schema.String,
            text: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
    }),
  ),
});

/**
 * What the agent said last, which its prompt asks to be its summary, cut to
 * `limit` characters. A caller that reads lines from its end, as Shepherd
 * does, passes null to keep it whole.
 */
export const lastWords = Effect.fnUntraced(function* (
  opencode: string,
  session: string,
  options: Options,
  limit: number | null = 4000,
) {
  const { data } = yield* run(
    opencode,
    ["api", "get", `/api/session/${session}/message`],
    options,
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Messages))),
  );

  const texts = data
    .filter((message) => message.type === "assistant")
    .toSorted((a, b) => b.time.created - a.time.created)
    .map((message) =>
      (message.content ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("")
        .trim(),
    );

  const text = texts.find((said) => said !== "");

  if (text === undefined) return null;

  return limit === null ? text : text.slice(0, limit);
});

/** What an agent's session shows on one look while its run goes. */
export type SessionLook = "working" | "waiting" | "idle";

/** The line a heal or change agent ends on, saying how it went. */
export const outcomeLine =
  /Outcome:\s*(fixed|done|nothing to fix|nothing to do|needs you)\s*$/i;

/**
 * Whether an agent's run is over by its session, newest look last: idle on
 * the last two looks, having been seen working before or having said its
 * outcome line. Its `opencode run` can outlive the turn, such as when an
 * OpenCode reload cuts it off from the service, so the run doesn't wait on
 * that alone. One waiting on a prompt or still working isn't over.
 */
export const settled = (
  looks: ReadonlyArray<SessionLook>,
  saidOutcome: boolean,
) =>
  looks.length >= 2 &&
  looks.at(-1) === "idle" &&
  looks.at(-2) === "idle" &&
  (saidOutcome || looks.includes("working"));

/** How often a running agent's session is looked at. */
export const lookEvery = "30 seconds";

const ActiveSessions = Schema.Struct({
  data: Schema.Record(Schema.String, Schema.Unknown),
});

const Pending = Schema.Struct({ data: Schema.Array(Schema.Unknown) });

/** One look at a session: working, waiting on a prompt or question, or idle. */
const look = Effect.fnUntraced(function* (
  opencode: string,
  session: string,
  options: Options,
) {
  const get = (path: string) => run(opencode, ["api", "get", path], options);

  const { data: active } = yield* get("/api/session/active").pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.fromJsonString(ActiveSessions)),
    ),
  );

  if (session in active) return "working" as const;

  const pending = (path: string) =>
    get(path).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(Pending)),
      ),
      Effect.map(({ data }) => data.length),
      Effect.orElseSucceed(() => 0),
    );

  const waiting =
    (yield* pending(`/api/session/${session}/permission`)) +
    (yield* pending(`/api/session/${session}/form`));

  return waiting > 0 ? ("waiting" as const) : ("idle" as const);
});

/**
 * Succeed once the agent's session has `settled`, looking every `lookEvery`.
 * A look that fails, such as while OpenCode reloads, counts as nothing seen.
 */
export const untilSettled = Effect.fnUntraced(function* (
  opencode: string,
  session: string,
  options: Options,
) {
  const looks: Array<SessionLook> = [];

  for (;;) {
    yield* Effect.sleep(lookEvery);

    const seen = yield* look(opencode, session, options).pipe(Effect.option);

    if (Option.isNone(seen)) continue;

    looks.push(seen.value);

    const said =
      seen.value === "idle"
        ? yield* lastWords(opencode, session, options).pipe(
            Effect.map((text) => outcomeLine.test(text ?? "")),
            Effect.orElseSucceed(() => false),
          )
        : false;

    if (settled(looks, said)) return;
  }
});
