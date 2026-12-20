/**
 * `upkeep moves`: sessions moving between machines, which `dot session send`,
 * `queue` and `cancel` call. `start <session> --to <machine>` answers with the
 * move at once, or with `--wait` prints each step as it happens until the
 * move lands or waits for its machine; `list` prints the moves going on and
 * the machines a session can move to; `cancel <id>` drops a move that's still
 * waiting. Each takes `--json` and prints the move (or, for `list`, the moves
 * and the targets) as the contract encodes it. A refusal or a failure is the
 * command's failure, with its reason as the message, so the runtime logs it
 * as one line and exits non-zero. This is the service's one command group:
 * the generated one for `moves` isn't made beside it.
 */
/* oxlint-disable anti-slop/no-unknown-parameters -- a failure from a call is generic until the operation's schema decodes it */
import { Move, Moves, moveEnded } from "@upkeep/api/moves/Schema";
import { Clock, Console, Effect, Layer, Predicate, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { type Api, layer as apiLayer } from "./client.ts";
import { load } from "./connection.ts";
import { run } from "./ops/run.ts";
import { find } from "./ops/table.ts";

/** The service this command group stands for. */
export const movesService = "moves";

/** How often `--wait` reads the move again. */
const waitEvery = "500 millis";

export class MovesFailed extends Schema.TaggedError<MovesFailed>()(
  "MovesFailed",
  { message: Schema.String },
) {}

/** The server this machine is paired with, as the calls' client. */
const api = Layer.unwrap(Effect.map(load, apiLayer));

const decodeMove = Schema.decodeUnknownEffect(Move);

const decodeMoves = Schema.decodeUnknownEffect(Moves);

/** The reason in a failure from a call, the operation's own inside the `OpFailed` that carries it. */
const reasonOf = (failure: unknown): string => {
  if (!Predicate.isObject(failure)) return String(failure);

  if (Predicate.hasProperty(failure, "failure"))
    return reasonOf(failure.failure);

  if (Predicate.hasProperty(failure, "message") && failure.message !== "")
    return String(failure.message);

  return Predicate.hasProperty(failure, "_tag")
    ? String(failure._tag)
    : "The call failed";
};

const failed = (error: unknown) =>
  new MovesFailed({ message: reasonOf(error) });

/** One call, its answer in the contract's JSON form. */
const call = (tag: string, input: unknown) => {
  const op = find(tag);

  return op === undefined
    ? Effect.fail(new MovesFailed({ message: `The server has no ${tag}` }))
    : run(op, input).pipe(Effect.mapError(failed));
};

const callMove = (tag: string, input: unknown) =>
  call(tag, input).pipe(
    Effect.flatMap((json) =>
      decodeMove(json).pipe(
        Effect.mapError(failed),
        Effect.map((move) => ({ json, move })),
      ),
    ),
  );

const listMoves = call("moves.list", null).pipe(
  Effect.flatMap((json) =>
    decodeMoves(json).pipe(
      Effect.mapError(failed),
      Effect.map((moves) => ({ json, moves })),
    ),
  ),
);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print the result as JSON"),
  Flag.withDefault(false),
);

/** Moves stop changing once they land or wait for a machine, unless one fails. */
const settled = (state: Move["state"]) =>
  moveEnded(state) || state === "waiting" || state === "landed";

/** Prints each new message of the move until it settles; a failed or cancelled move fails with its reason. */
const watch = (first: Move) => {
  const next = (last: string | null): Effect.Effect<void, MovesFailed, Api> =>
    Effect.sleep(waitEvery).pipe(
      Effect.andThen(listMoves),
      Effect.flatMap(({ moves }) => {
        const found = moves.moves.find((each) => each.id === first.id);

        if (found === undefined)
          return Effect.fail(
            new MovesFailed({ message: `${first.id} isn't in the list` }),
          );

        const line =
          found.message !== null && found.message !== last
            ? Console.log(found.message)
            : Effect.void;

        if (found.state === "failed" || found.state === "cancelled")
          return line.pipe(
            Effect.andThen(
              Effect.fail(
                new MovesFailed({
                  message: found.message ?? `The move ${found.state}`,
                }),
              ),
            ),
          );

        return line.pipe(
          Effect.andThen(
            settled(found.state) ? Effect.void : next(found.message),
          ),
        );
      }),
    );

  return Console.log(first.message ?? `Moving to ${first.to}`).pipe(
    Effect.andThen(settled(first.state) ? Effect.void : next(first.message)),
  );
};

const startCommand = Command.make(
  "start",
  {
    session: Argument.String("session").pipe(
      Argument.withDescription("The OpenCode session to move"),
    ),
    to: Flag.String("to").pipe(
      Flag.withDescription("The machine to move it to"),
    ),
    wait: Flag.Boolean("wait").pipe(
      Flag.withDescription(
        "Print each step until it lands or waits for the machine",
      ),
      Flag.withDefault(false),
    ),
    json: jsonFlag,
  },
  (options) =>
    Effect.gen(function* () {
      const { json, move } = yield* callMove("moves.start", {
        session: options.session,
        to: options.to,
      });

      if (options.wait) return yield* watch(move);

      yield* Console.log(
        options.json
          ? JSON.stringify(json)
          : `${move.message ?? `Moving to ${move.to}`}: ${move.title} (${move.id}), from ${move.from}`,
      );
    }).pipe(Effect.provide(api)),
).pipe(
  Command.withDescription(
    "Move a session and everything under it to another machine; it lands by itself, and waits on the server while that machine is off",
  ),
);

const listCommand = Command.make("list", { json: jsonFlag }, (options) =>
  Effect.gen(function* () {
    const { json, moves } = yield* listMoves;

    if (options.json) return yield* Console.log(JSON.stringify(json));

    const now = yield* Clock.currentTimeMillis;

    if (moves.moves.length === 0) yield* Console.log("No moves going on");

    for (const move of moves.moves)
      yield* Console.log(
        [
          move.title,
          `  ${move.id}`,
          `  ${move.from} to ${move.to}: ${move.state}, ${Math.max(0, Math.round((now - move.updatedAt) / 1000))}s ago`,
          ...(move.message === null ? [] : [`  ${move.message}`]),
        ].join("\n"),
      );

    yield* Console.log(`Machines it can move to: ${moves.targets.join(", ")}`);
  }).pipe(Effect.provide(api)),
).pipe(
  Command.withDescription(
    "The moves going on, and the machines a session can move to",
  ),
);

const cancelCommand = Command.make(
  "cancel",
  {
    move: Argument.String("move").pipe(
      Argument.withDescription("The move to cancel, from `upkeep moves list`"),
    ),
    json: jsonFlag,
  },
  (options) =>
    Effect.gen(function* () {
      const { json, move } = yield* callMove("moves.cancel", {
        move: options.move,
      });

      yield* Console.log(
        options.json
          ? JSON.stringify(json)
          : `${move.title}: ${move.message ?? "Cancelled"}`,
      );
    }).pipe(Effect.provide(api)),
).pipe(
  Command.withDescription(
    "Cancel a move that's waiting for its machine, leaving the session where it is",
  ),
);

export const movesCommand = Command.make(movesService).pipe(
  Command.withDescription("Move sessions to other machines"),
  Command.withSubcommands([startCommand, listCommand, cancelCommand]),
);
