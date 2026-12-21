/**
 * What a step remembers between runs: a thin client over Automations' step
 * state, which lives on the server so a cursor follows its automation to
 * whichever machine runs it next. Every key is kept under
 * `cursor/<step id>/`, so two steps, or two automations, never share one. A
 * value that no longer decodes counts as absent and is logged once, so a
 * schema that moved on rebuilds its cursor instead of failing every run.
 */
import { Service as Automations } from "@upkeep/api/automations/Service";
import { Json } from "@upkeep/api/ids";
import { Context, DateTime, Effect, Layer, Option, Ref, Schema } from "effect";
import { RunLog } from "./RunLog.ts";
import { CurrentRun } from "./Steps.ts";

export interface Entry<A> {
  /** The key as the step wrote it, without the step's prefix. */
  readonly key: string;
  readonly value: A;
  /** When the server last wrote it, on the server's clock like a run's `queuedAt`. */
  readonly updatedAt: DateTime.Utc;
}

export class StepState extends Context.Service<
  StepState,
  {
    readonly get: <S extends Schema.Constraint>(
      key: string,
      schema: S,
    ) => Effect.Effect<
      Option.Option<S["Type"]>,
      never,
      CurrentRun | S["DecodingServices"]
    >;
    /** One key with when the server wrote it, for a step that compares it with a time the server stamped. */
    readonly find: <S extends Schema.Constraint>(
      key: string,
      schema: S,
    ) => Effect.Effect<
      Option.Option<Entry<S["Type"]>>,
      never,
      CurrentRun | S["DecodingServices"]
    >;
    readonly set: <S extends Schema.Constraint>(
      key: string,
      schema: S,
      value: S["Type"],
    ) => Effect.Effect<void, never, CurrentRun | S["EncodingServices"]>;
    readonly remove: (key: string) => Effect.Effect<void, never, CurrentRun>;
    /** Every entry whose key starts with `prefix`, which stay absent when they no longer decode. */
    readonly list: <S extends Schema.Constraint>(
      prefix: string,
      schema: S,
    ) => Effect.Effect<
      ReadonlyArray<Entry<S["Type"]>>,
      never,
      CurrentRun | S["DecodingServices"]
    >;
  }
>()("@upkeep/worker/runtime/StepState/StepState") {}

const scope = (step: string) => `cursor/${step}/`;

export const layer = Layer.effect(
  StepState,
  Effect.gen(function* () {
    const automations = yield* Automations;
    const log = yield* RunLog;
    const warned = yield* Ref.make<ReadonlySet<string>>(new Set());

    const decode = Effect.fnUntraced(function* <S extends Schema.Constraint>(
      key: string,
      schema: S,
      raw: Json,
    ) {
      const decoded = yield* Schema.decodeUnknownEffect(schema)(raw).pipe(
        Effect.option,
      );

      if (Option.isNone(decoded)) {
        const first = yield* Ref.modify(warned, (seen) =>
          seen.has(key)
            ? ([false, seen] as const)
            : ([true, new Set(seen).add(key)] as const),
        );

        if (first) yield* log.warn(`Ignoring ${key}: it no longer decodes`);
      }

      return decoded;
    });

    const find = Effect.fnUntraced(function* <S extends Schema.Constraint>(
      key: string,
      schema: S,
    ) {
      const current = yield* CurrentRun;
      const full = scope(current.step) + key;

      const found = yield* automations
        .state({ automation: current.automation, key: full })
        .pipe(Effect.option);

      if (Option.isNone(found)) return Option.none<Entry<S["Type"]>>();

      const value = yield* decode(full, schema, found.value.value);

      return Option.map(value, (decoded): Entry<S["Type"]> => ({
        key,
        value: decoded,
        updatedAt: found.value.updatedAt,
      }));
    });

    const get = Effect.fnUntraced(function* <S extends Schema.Constraint>(
      key: string,
      schema: S,
    ) {
      return Option.map(yield* find(key, schema), (entry) => entry.value);
    });

    const set = Effect.fnUntraced(function* <S extends Schema.Constraint>(
      key: string,
      schema: S,
      value: S["Type"],
    ) {
      const current = yield* CurrentRun;

      const encoded = yield* Schema.encodeUnknownEffect(schema)(value).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Json)),
        Effect.orDie,
      );

      yield* automations
        .setState({
          automation: current.automation,
          key: scope(current.step) + key,
          value: encoded,
        })
        .pipe(Effect.orDie);
    });

    const remove = Effect.fnUntraced(function* (key: string) {
      const current = yield* CurrentRun;

      yield* automations.clearState({
        automation: current.automation,
        key: scope(current.step) + key,
      });
    });

    const list = Effect.fnUntraced(function* <S extends Schema.Constraint>(
      prefix: string,
      schema: S,
    ) {
      const current = yield* CurrentRun;
      const base = scope(current.step);

      const states = yield* automations.states({
        automation: current.automation,
        prefix: base + prefix,
      });

      const entries: Array<Entry<S["Type"]>> = [];

      for (const state of states) {
        const value = yield* decode(state.key, schema, state.value);

        if (Option.isSome(value))
          entries.push({
            key: state.key.slice(base.length),
            value: value.value,
            updatedAt: state.updatedAt,
          });
      }

      return entries;
    });

    return StepState.of({ get, find, set, remove, list });
  }),
);
