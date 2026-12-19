/**
 * Starts the trial's seven coordinator sessions, each titled
 * `Trial: <name>` so they're never mistaken for the live ones, on the trial's
 * own machine, and each told to answer only in the one "Upkeep trial" Inbox
 * thread this makes once. It's idempotent: a coordinator that already has a
 * trial session that isn't ended gets none, and the thread is found by its
 * subject before one is made.
 *
 *   UPKEEP_TRIAL_CONFIG=<file> bun scripts/trial/coordinators.ts
 */
import { call, field, loadConfig, type TrialConfig } from "./kit.ts";

/** The seven, by id and name, as `spec/coordinators.md` gives them. */
export const coordinators = [
  ["general", "General"],
  ["upkeep", "Upkeep"],
  ["home-assistant", "Home Assistant"],
  ["groundwork", "Groundwork"],
  ["kestrel", "Kestrel"],
  ["machines", "Machines"],
  ["system-bridge", "System Bridge"],
] as const;

export const subject = "Upkeep trial";

export const titleOf = (name: string) => `Trial: ${name}`;

const array = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

/** The "Upkeep trial" thread, made when it isn't there. */
const threadOf = async (config: TrialConfig) => {
  const found = array(await call(config, "inbox", "threads", {})).find(
    (thread) => field(thread, "subject") === subject,
  );

  const existing = field(found, "id");

  if (typeof existing === "string") return existing;

  const sent = field(
    await call(config, "inbox", "send", {
      subject,
      body: "The trial's coordinators answer here, and only here. Nothing in this thread is live.",
    }),
    "thread",
  );

  if (typeof sent !== "string")
    throw new Error("The Inbox didn't name the new thread");

  return sent;
};

/** Starts what isn't running; returns the titles it started. */
export const startCoordinators = async (config: TrialConfig) => {
  const thread = await threadOf(config);

  const running = new Set(
    array(
      await call(config, "sessions", "list", {
        states: ["starting", "running", "waiting", "idle", "compacting"],
      }),
    ).map((session) => field(session, "title")),
  );

  const started: Array<string> = [];

  for (const [id, name] of coordinators) {
    const title = titleOf(name);

    if (running.has(title)) continue;

    const session = await call(config, "sessions", "start", {
      title,
      role: "coordinator",
      coordinator: id,
      machine: config.machine,
      why: `The trial's ${name} coordinator`,
      prompt: `You are the trial ${name} coordinator. Read your brief, then work as the coordinator prompt says. Answer only in the Inbox thread "${subject}" (${thread}); everything here is a trial, and every output is held.`,
    });

    const sessionId = field(session, "id");

    if (typeof sessionId !== "string")
      throw new Error(`Starting ${title} didn't return a session`);

    await call(config, "coordinators", "attachSession", {
      coordinator: id,
      session: sessionId,
    });

    started.push(title);
  }

  return started;
};

if (import.meta.main) {
  const started = await startCoordinators(loadConfig(process.env));

  console.log(
    started.length === 0
      ? "All seven trial coordinators are already running."
      : `Started ${started.join(", ")}.`,
  );
}
