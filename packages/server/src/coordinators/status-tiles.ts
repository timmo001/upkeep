/**
 * The standard status rows Upkeep fills in for every coordinator, running or
 * not, as pure functions of what the server knows: its session, the model it
 * is on or would start on, the version of what it looks after, what CI last
 * did on the default branch of its main repository, and what's running. A row
 * with nothing to say is left out. They are made afresh on every read, so they
 * are never stale.
 */
import { ageOf } from "@upkeep/api/coordinators/brief";
import type { Tile } from "@upkeep/api/coordinators/Schema";
import type { Event } from "@upkeep/api/github/Schema";
import type { Machine } from "@upkeep/api/machines/Schema";
import { reasonText } from "@upkeep/api/sessions/moved";
import type { Profile, Session } from "@upkeep/api/sessions/Schema";
import { revisionOf, sameBuild } from "@upkeep/api/swap";
import { DateTime } from "effect";
import { modelOf, unknownProfile } from "../sessions/failover.ts";

/** How long a server row lasts, in seconds: it is made again on every read. */
const serverTtl = 300;

const row = (
  now: DateTime.Utc,
  label: string,
  value: string,
  state: Tile["state"],
): Tile => ({ label, value, state, ttl: serverTtl, setAt: now, by: "server" });

const counted = (count: number, one: string) =>
  `${count} ${count === 1 ? one : `${one}s`}`;

export type SessionFacts = Pick<
  Session,
  | "state"
  | "startedAt"
  | "endedAt"
  | "stateSince"
  | "contextPct"
  | "profile"
  | "models"
  | "position"
  | "moved"
>;

const sessionStates = {
  starting: "ok",
  running: "ok",
  compacting: "ok",
  waiting: "warn",
  idle: "off",
} as const;

/** As the left column counts it: nothing under 45 seconds, then at least a minute. */
const lasted = (at: DateTime.Utc, now: DateTime.Utc) => {
  const millis = DateTime.toEpochMillis(now) - DateTime.toEpochMillis(at);

  if (millis < 45_000) return undefined;

  return millis < 60_000 ? "1m" : ageOf(at, now);
};

/** What the coordinator's session is doing and for how long; `undefined` when it has never had one. */
export const sessionRow = (
  session: SessionFacts | undefined,
  now: DateTime.Utc,
): Tile => {
  if (session === undefined || session.state === "ended") {
    const since = session?.endedAt ?? session?.stateSince;
    const age = since === undefined ? undefined : lasted(since, now);

    return row(
      now,
      "Session",
      age === undefined ? "not running" : `not running for ${age}`,
      "off",
    );
  }

  const age = lasted(session.stateSince ?? session.startedAt, now);

  const context =
    session.contextPct === undefined
      ? ""
      : `, ${session.contextPct}% of context`;

  return row(
    now,
    "Session",
    `${age === undefined ? session.state : `${session.state} for ${age}`}${context}`,
    sessionStates[session.state],
  );
};

/** A profile without its provider: the model, then its variant. */
const shortModel = (profile: Profile) => {
  const [model = "", variant] = profile.split("#");
  const id = model.slice(model.indexOf("/") + 1);

  return variant === undefined ? id : `${id} ${variant}`;
};

/**
 * The model of a live session, else the one the coordinator's list would
 * start on now, saying when it is below the top of its list.
 */
export const modelRow = ({
  session,
  models,
  cooled,
  now,
}: {
  readonly session: SessionFacts | undefined;
  /** The list a new session of the coordinator starts from. */
  readonly models: ReadonlyArray<Profile>;
  /** The models a limit holds off now, as `<provider>/<id>`. */
  readonly cooled: ReadonlySet<string>;
  readonly now: DateTime.Utc;
}): Tile | undefined => {
  const down = (profile: Profile, why: string | undefined) =>
    row(
      now,
      "Model",
      `${shortModel(profile)}, down its list${why === undefined ? "" : ` (${why})`}`,
      "warn",
    );

  if (session !== undefined && session.state !== "ended") {
    // A session linked from outside, before its model has been seen
    if (session.profile === unknownProfile)
      return row(now, "Model", "unknown", "off");

    if ((session.position ?? 0) === 0)
      return row(now, "Model", shortModel(session.profile), "ok");

    const [first] = session.models ?? [];

    return down(
      session.profile,
      session.moved?.to === session.profile
        ? reasonText[session.moved.reason]
        : first !== undefined && cooled.has(modelOf(first))
          ? reasonText.limit
          : undefined,
    );
  }

  const [first] = models;

  if (first === undefined) return undefined;

  const next = models.find((profile) => !cooled.has(modelOf(profile)));

  if (next === undefined)
    return row(now, "Model", "every model at its limit", "warn");

  return next === first
    ? row(now, "Model", shortModel(next), "off")
    : down(next, reasonText.limit);
};

export interface BuildFacts {
  /** The version the server runs. */
  readonly server: string;
  readonly machines: ReadonlyArray<
    Pick<Machine, "id" | "name" | "version" | "connected" | "restart">
  >;
  readonly now: DateTime.Utc;
}

const machineRow = (
  facts: BuildFacts,
  machine: BuildFacts["machines"][number],
) => {
  const label = machine.name ?? machine.id;
  const revision = revisionOf(machine.version);

  if (!machine.connected)
    return row(facts.now, label, `${revision}, offline`, "off");

  if (machine.restart !== undefined)
    return row(
      facts.now,
      label,
      machine.restart.installed === undefined
        ? `${revision}, restart pending`
        : `${revision}, restart pending onto ${revisionOf(machine.restart.installed)}`,
      "warn",
    );

  return sameBuild(machine.version, facts.server)
    ? row(facts.now, label, revision, "ok")
    : row(facts.now, label, `${revision}, not the server's build`, "warn");
};

/** Upkeep's version: the build the server runs, then each machine's. */
export const buildRows = (facts: BuildFacts): ReadonlyArray<Tile> => [
  row(facts.now, "Server build", revisionOf(facts.server), "ok"),
  ...facts.machines.map((machine) => machineRow(facts, machine)),
];

export interface Installation {
  readonly version: string;
  /** The latest release, when the installed thing knows it itself. */
  readonly latest?: string;
  /** Whether it says it's behind, when it knows that itself. */
  readonly behind?: boolean;
}

/** A version's leading numbers, without a `v`, a package release or a commit count. */
const numbersOf = (version: string) =>
  (/^v?(\d+(?:\.\d+)*)/.exec(version)?.[1] ?? "").split(".").map(Number);

const olderThan = (version: string, latest: string) => {
  const mine = numbersOf(version);
  const theirs = numbersOf(latest);
  const at = theirs.findIndex((part, index) => part !== (mine[index] ?? 0));

  return at !== -1 && (mine[at] ?? 0) < (theirs[at] ?? 0);
};

/** A version as it's shown: a package's release and commit hash dropped. */
const shown = (version: string) =>
  version
    .replace(/^v/, "")
    .replace(/-\d+$/, "")
    .replace(/\.g[0-9a-f]+$/, "");

/**
 * The installed version against the latest release, or the release alone for
 * something with no single install (`installs` false).
 */
export const versionRow = ({
  installs,
  installed,
  latest: released,
  now,
}: {
  readonly installs: boolean;
  readonly installed: Installation | undefined;
  readonly latest: string | undefined;
  readonly now: DateTime.Utc;
}): Tile | undefined => {
  const newest = installed?.latest ?? released;
  const latest = newest === undefined ? undefined : shown(newest);

  if (installed === undefined)
    return latest === undefined
      ? undefined
      : row(
          now,
          "Version",
          installs
            ? `${latest} released, installed unknown`
            : `${latest} released`,
          "off",
        );

  const version = shown(installed.version);

  if (latest === undefined)
    return row(now, "Version", `${version}, latest unknown`, "off");

  return (installed.behind ?? olderThan(version, latest))
    ? row(now, "Version", `${version}, ${latest} is out`, "warn")
    : row(now, "Version", `${version}, up to date`, "ok");
};

/**
 * Dependabot's own jobs, such as `npm in /docs for vite - Update #123` and
 * `Graph Update: go_modules in /. #123`. Each has a name of its own, so a
 * failed one is never followed by a pass.
 */
const dependabotUpdate = / - Update #\d+$|^Graph Update: .+ #\d+$/;

/** What CI last did on the default branch, workflow by workflow, as one row; none when no run has been seen. */
export const ciRow = (
  events: ReadonlyArray<
    Pick<
      Event,
      "event" | "action" | "defaultBranch" | "workflow" | "conclusion"
    >
  >,
  now: DateTime.Utc,
): Tile | undefined => {
  const latest = new Map<string, (typeof events)[number]>();

  for (const event of events)
    if (
      event.event === "workflow_run" &&
      event.defaultBranch === true &&
      event.workflow !== undefined &&
      !dependabotUpdate.test(event.workflow) &&
      !latest.has(event.workflow)
    )
      latest.set(event.workflow, event);

  const runs = [...latest.values()];

  if (runs.length === 0) return undefined;

  const failing = runs.filter(
    (run) =>
      run.action === "completed" &&
      ["failure", "timed_out", "startup_failure", "cancelled"].includes(
        run.conclusion ?? "",
      ),
  );

  if (failing.length > 0)
    return row(
      now,
      "CI on main",
      `failing: ${failing.map((run) => run.workflow).join(", ")}`,
      "warn",
    );

  return runs.some((run) => run.action !== "completed")
    ? row(now, "CI on main", "running", "warn")
    : row(now, "CI on main", "passing", "ok");
};

/**
 * What's running for the coordinator: its workers at work and its automation
 * runs, then whatever it marked as running itself. Idle workers are counted
 * apart.
 */
export const runningRow = ({
  workers,
  runs,
  marked,
  now,
}: {
  readonly workers: ReadonlyArray<Pick<Session, "state">>;
  readonly runs: number;
  readonly marked: ReadonlyArray<Tile>;
  readonly now: DateTime.Utc;
}): Tile => {
  const idle = workers.filter((worker) => worker.state === "idle").length;
  const working = workers.length - idle;

  const active = [
    ...(working === 0 ? [] : [counted(working, "worker")]),
    ...(runs === 0 ? [] : [counted(runs, "run")]),
    ...marked.map((item) => `${item.label}: ${item.value}`),
  ];

  const value = [
    ...(active.length === 0 ? ["nothing"] : active),
    ...(idle === 0 ? [] : [counted(idle, "idle worker")]),
  ].join(", ");

  return row(
    now,
    "Running",
    value,
    marked.some((item) => item.state === "warn")
      ? "warn"
      : active.length === 0
        ? "off"
        : "ok",
  );
};
