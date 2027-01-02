/**
 * Each repository's and coordinator's mark, read once for the whole page from
 * `marksPath` and shared as `marksContext`. Read again when the settings that
 * make the marks change, when a coordinator does, and now and then for a logo
 * added to a checkout. What was last read is kept in the browser, so the next
 * visit draws its marks at once.
 */
import { createContext } from "@lit/context";
import type { MarkData } from "@timmo001/groundwork-ui/mark.ts";
import { CoordinatorChange } from "@upkeep/api/coordinators/Schema";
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
    Effect.ignore,
  );

  const changes = Effect.gen(function* () {
    const infra = yield* Infra.Service;
    const coordinators = yield* Coordinators.Service;

    const settings = infra.changes().pipe(
      Stream.map(({ marks, repos }) => JSON.stringify([marks, repos])),
      Stream.changes,
    );

    const remits = coordinators.changes().pipe(
      Stream.filter(CoordinatorChange.guards.Coordinator),
      Stream.map(({ coordinator }) =>
        JSON.stringify([
          coordinator.id,
          coordinator.name,
          coordinator.state,
          coordinator.remit,
        ]),
      ),
    );

    yield* Stream.merge(settings, remits).pipe(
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
