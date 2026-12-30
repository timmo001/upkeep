/**
 * The Inbox tags' handlers on the server's one RPC group. Reading doors and
 * threads is for every scope; sending, withdrawing and setting the primary door
 * are for the dashboard, CLI, plugin and workers; marking replies handled at
 * the switch is for the CLI and workers; and a reply comes in only from the
 * worker whose door it was read on.
 */
import { Service } from "@upkeep/api/inbox/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer } from "effect";
import { requireMachine, requireScope } from "../tokens/scope.ts";

const doors = ServerRpcs.toLayerHandler(
  "inbox.doors",
  Effect.gen(function* () {
    const inbox = yield* Service;

    return () => inbox.doors();
  }),
);

const setPrimary = ServerRpcs.toLayerHandler(
  "inbox.setPrimary",
  Effect.gen(function* () {
    const inbox = yield* Service;

    return (input) =>
      requireScope("dashboard", "cli", "plugin", "worker").pipe(
        Effect.andThen(inbox.setPrimary(input)),
      );
  }),
);

const send = ServerRpcs.toLayerHandler(
  "inbox.send",
  Effect.gen(function* () {
    const inbox = yield* Service;

    return (input) =>
      requireScope("dashboard", "cli", "plugin", "worker").pipe(
        Effect.andThen(inbox.send(input)),
      );
  }),
);

const sendHeld = ServerRpcs.toLayerHandler(
  "inbox.sendHeld",
  Effect.gen(function* () {
    const inbox = yield* Service;

    return (input) =>
      requireScope("dashboard", "cli", "plugin", "worker").pipe(
        Effect.andThen(inbox.sendHeld(input)),
      );
  }),
);

const withdraw = ServerRpcs.toLayerHandler(
  "inbox.withdraw",
  Effect.gen(function* () {
    const inbox = yield* Service;

    return (input) =>
      requireScope("dashboard", "cli", "plugin", "worker").pipe(
        Effect.andThen(inbox.withdraw(input)),
      );
  }),
);

const ingest = ServerRpcs.toLayerHandler(
  "inbox.ingest",
  Effect.gen(function* () {
    const inbox = yield* Service;

    return (input) =>
      requireMachine(input.door).pipe(Effect.andThen(inbox.ingest(input)));
  }),
);

const markHandled = ServerRpcs.toLayerHandler(
  "inbox.markHandled",
  Effect.gen(function* () {
    const inbox = yield* Service;

    return (input) =>
      requireScope("cli", "worker").pipe(
        Effect.andThen(inbox.markHandled(input)),
      );
  }),
);

const threads = ServerRpcs.toLayerHandler(
  "inbox.threads",
  Effect.gen(function* () {
    const inbox = yield* Service;

    // A worker may say only where its own machine's Inbox answers
    return (input) =>
      (input.answeredAt === undefined
        ? Effect.void
        : requireMachine(input.answeredAt.door)
      ).pipe(Effect.andThen(inbox.threads(input)));
  }),
);

const report = ServerRpcs.toLayerHandler(
  "inbox.report",
  Effect.gen(function* () {
    const inbox = yield* Service;

    return (input) =>
      requireMachine(input.door).pipe(Effect.andThen(inbox.report(input)));
  }),
);

// It has the user's thread titles
const waiting = ServerRpcs.toLayerHandler(
  "inbox.waiting",
  Effect.gen(function* () {
    const inbox = yield* Service;

    return () =>
      requireScope("dashboard", "cli", "plugin").pipe(
        Effect.andThen(inbox.waiting()),
      );
  }),
);

export const layer = Layer.mergeAll(
  doors,
  setPrimary,
  send,
  sendHeld,
  withdraw,
  ingest,
  markHandled,
  threads,
  report,
  waiting,
);
