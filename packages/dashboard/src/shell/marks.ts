/**
 * Each repository's and coordinator's mark, read once for the whole page from
 * `marksPath` and shared as `marksContext`. Read again when the settings that
 * make the marks change, when a coordinator's name, state or remit does, and
 * now and then for a logo added to a checkout. What was last read is kept in
 * the browser, so the next visit draws its marks at once.
 */
import { createContext } from "@lit/context";
import type { MarkData } from "@timmo001/groundwork-ui/mark.ts";
import {
  type Coordinator,
  CoordinatorChange,
} from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Infra from "@upkeep/api/infra/Service";
import { Mark, marksPath } from "@upkeep/api/marks";
import { bearer } from "@upkeep/api/protocol";
import { unauthorized } from "@upkeep/api/remote";
import { Effect, Fiber, Option, Schedule, Schema, Stream } from "effect";
import type { Server } from "./plain-http.ts";
import type { Remote } from "./remote.ts";

/** A mark as kept here: a coordinator's has its name, for its letters. */
const Named = Schema.Struct({
  ...Mark.fields,
  name: Schema.optionalKey(Schema.String),
});

/** By a repository's `owner/name` or a coordinator's id, in lower case. */
export type Marks = ReadonlyMap<string, typeof Named.Type>;

export const marksContext = createContext<Marks>(Symbol("upkeep.marks"));

export const noMarks: Marks = new Map();

export const marksStorageKey = "upkeep.marks";

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Named)),
);

const byKey = (list: ReadonlyArray<typeof Named.Type>): Marks =>
  new Map(list.map((each) => [each.key.toLowerCase(), each]));

const marksIn = (text: string | null) =>
  Option.map(decode(text), byKey).pipe(Option.getOrElse(() => noMarks));

export const lastMarks = (): Marks =>
  marksIn(localStorage.getItem(marksStorageKey));

/**
 * What a list item or `gw-mark` draws for a repository or coordinator: its
 * logo, else its icon, else two letters of `name`, all but a logo in its
 * colour. One with no mark yet is its letters.
 */
export const markFor = (
  marks: Marks | undefined,
  key: string,
  name: string,
): MarkData => {
  const mark = marks?.get(key.toLowerCase());

  if (mark === undefined) return { name };

  return {
    name: mark.name ?? name,
    color: mark.colour.light,
    colorDark: mark.colour.dark,
    ...(mark.logo !== undefined && {
      logo: mark.logo.light,
      logoDark: mark.logo.dark,
    }),
    ...(mark.icon !== undefined && { icon: mark.icon.path }),
  };
};

/** How often the marks are read again, for a logo or repository that's new. */
const refreshEvery = "15 minutes";

const fetchMarks = (server: Server) =>
  Effect.tryPromise(async (signal) => {
    // The browser keeps the answer and asks with its `ETag`
    const reply = await fetch(new URL(marksPath, server.base), {
      headers: { authorization: bearer(server.token) },
      cache: "no-cache",
      signal,
    });

    if (!reply.ok) throw new Error(`The server answered ${reply.status}`);

    return reply.text();
  });

/** Reads the marks now and after each change that moves one, keeping each answer and handing it to `emit`. */
export const followMarks = (server: Server, emit: (marks: Marks) => void) => {
  let last = localStorage.getItem(marksStorageKey);
  // What was last seen of what makes the marks. Kept out here, so a change
  // made while the connection was down still shows as one once it's back
  let settings: string | undefined;
  let remits: Map<string, string> | undefined;
  // A read that got no answer, for the next event or reconnection to make
  let owed = false;

  const remitOf = ({ name, state, remit }: Coordinator) =>
    JSON.stringify([name, state, remit]);

  /** Keeps a coordinator as seen, and whether that differs from before. */
  const see = (seen: Map<string, string>, coordinator: Coordinator) => {
    const now = remitOf(coordinator);
    const moved = seen.get(coordinator.id) !== now;

    seen.set(coordinator.id, now);

    return moved;
  };

  const named = Effect.gen(function* () {
    const coordinators = yield* Coordinators.Service;

    const names = new Map<string, string>(
      (yield* coordinators.list()).map(({ id, name }) => [id, name]),
    );

    const text = yield* fetchMarks(server);

    return Option.match(decode(text), {
      onNone: () => text,
      onSome: (list) =>
        JSON.stringify(
          list.map((mark) => {
            const name = names.get(mark.key);

            return name === undefined ? mark : { ...mark, name };
          }),
        ),
    });
  });

  const read = named.pipe(
    Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: 5 }),
    Effect.tap((text) =>
      Effect.sync(() => {
        if (text === last || Option.isNone(decode(text))) return;

        last = text;

        try {
          localStorage.setItem(marksStorageKey, text);
        } catch {
          // Full storage only costs the next visit its first draw
        }

        emit(marksIn(text));
      }),
    ),
    Effect.match({
      onSuccess: () => {
        owed = false;
      },
      onFailure: () => {
        owed = true;
      },
    }),
  );

  const changes = Effect.gen(function* () {
    const infra = yield* Infra.Service;
    const coordinators = yield* Coordinators.Service;

    // Each says whether what it brought differs from what was last seen. The
    // settings send what they have as soon as they're subscribed to
    const saved = infra.changes().pipe(
      Stream.map(({ marks, repos }) => {
        const now = JSON.stringify([marks, repos]);
        const moved = settings !== undefined && settings !== now;

        settings = now;

        return moved;
      }),
    );

    const events = coordinators.changes().pipe(
      Stream.filter(CoordinatorChange.guards.Coordinator),
      // Before the first list, that list is what will say
      Stream.map(
        ({ coordinator }) => remits !== undefined && see(remits, coordinator),
      ),
    );

    // The coordinators send only changes, so they're listed on each
    // subscription to find what changed without one
    const listed = Stream.fromEffect(
      coordinators.list().pipe(
        Effect.map((all) => {
          if (remits === undefined) {
            remits = new Map(all.map((each) => [each.id, remitOf(each)]));

            return false;
          }

          const seen = remits;

          return all.map((each) => see(seen, each)).includes(true);
        }),
      ),
    );

    yield* Stream.merge(events, Stream.merge(listed, saved)).pipe(
      Stream.filter((moved) => moved || owed),
      Stream.debounce("250 millis"),
      Stream.runForEach(() => read),
    );
  }).pipe(
    Effect.sandbox,
    // A refused token stays refused until the page pairs again
    Effect.retry({
      schedule: Schedule.spaced("5 seconds"),
      while: (cause) => Option.isNone(unauthorized(cause)),
    }),
    Effect.repeat(Schedule.spaced("1 second")),
    Effect.ignore,
  );

  return Effect.all(
    [changes, Effect.repeat(read, Schedule.spaced(refreshEvery))],
    { concurrency: "unbounded", discard: true },
  );
};

/** Runs `followMarks` on `remote`. */
export class MarksFeed {
  private watching: Fiber.Fiber<void> | undefined;

  constructor(private readonly emit: (marks: Marks) => void) {}

  stop() {
    if (this.watching !== undefined)
      void Effect.runFork(Fiber.interrupt(this.watching));

    this.watching = undefined;
  }

  start(remote: Remote | undefined, server: Server | undefined) {
    this.stop();

    if (remote === undefined || server === undefined) return;

    this.watching = remote.runFork(followMarks(server, this.emit));
  }
}
