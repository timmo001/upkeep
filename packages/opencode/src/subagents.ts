/**
 * Which model a new subagent starts on. An agent named for one of Upkeep's
 * roles takes the first model of that role's list this machine has, set on
 * the `subagent` call before it runs, so OpenCode creates the child on it.
 * Every other call, and every failure or slow answer, leaves the call as it
 * was: the subagent starts on its agent file's model, and always starts.
 */
import { Duration, Effect, Option, Predicate, Schema } from "effect";
import { roles } from "./link";
import type { Call } from "./sessions";

/** How long Upkeep has to answer before the subagent starts without it. */
const wait = Duration.seconds(3);

const Input = Schema.Struct({
  agent: Schema.String,
  model: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
});

const decodeInput = Schema.decodeUnknownOption(Input);

const decodeProfiles = Schema.decodeUnknownEffect(Schema.Array(Schema.String));

/** A chat model this machine can run, as OpenCode lists it. */
export interface Available {
  readonly providerID: string;
  readonly id: string;
  readonly variants: ReadonlyArray<{ readonly id: string }>;
}

/** The first of `profiles` that OpenCode would accept for a subagent: it refuses the whole call for a model or variant it doesn't have. */
export const firstAvailable = (
  profiles: ReadonlyArray<string>,
  available: ReadonlyArray<Available>,
) =>
  profiles.find((profile) => {
    const [name, variant] = profile.split("#");

    return available.some(
      (model) =>
        `${model.providerID}/${model.id}` === name &&
        (variant === undefined ||
          model.variants.some((each) => each.id === variant)),
    );
  });

/** The subagent calls that named a model, each until the child it makes is linked. */
export const namedCalls = () => {
  let kept: ReadonlyArray<{
    readonly parent: string;
    readonly agent: string;
    readonly model: string;
  }> = [];

  return {
    add: (parent: string, agent: string, model: string) => {
      // A call that's refused makes no child, so old ones are let go
      kept = [...kept.slice(-50), { parent, agent, model }];
    },
    /** Whether this child came from one of them. */
    take: (created: {
      readonly parentID?: string | undefined;
      readonly agent?: string | undefined;
      readonly model?: ModelRef | undefined;
    }) => {
      const { parentID, agent, model } = created;

      if (model === undefined) return false;

      const at = kept.findIndex((each) => {
        const [name, variant] = each.model.split("#");

        return (
          each.parent === parentID &&
          each.agent === agent &&
          name === `${model.providerID}/${model.id}` &&
          (variant === undefined || variant === model.variant)
        );
      });

      if (at === -1) return false;

      kept = kept.filter((_, index) => index !== at);

      return true;
    },
  };
};

interface ModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string | undefined;
}

/** The `tool.execute.before` hook: `call` asks Upkeep, `available` OpenCode. */
export const make = <E>(
  call: Call,
  available: Effect.Effect<ReadonlyArray<Available>, E>,
  named = namedCalls(),
) =>
  Effect.fnUntraced(
    function* (event: {
      readonly tool: string;
      readonly sessionID: string;
      input: unknown;
    }) {
      if (event.tool !== "subagent") return;

      const input = Option.getOrUndefined(decodeInput(event.input));

      // A follow-up keeps its child's model, and a model named in the call wins
      if (input === undefined || input.sessionID) return;

      const role = roles.find(
        (each) => each === input.agent && each !== "coordinator",
      );

      if (role === undefined) return;

      if (input.model) {
        named.add(event.sessionID, role, input.model);

        return;
      }

      const profiles = yield* call("sessions", "subagentModels", {
        parent: event.sessionID,
        role,
      }).pipe(Effect.flatMap(decodeProfiles));

      const model = firstAvailable(profiles, yield* available);

      // A new object: the call the transcript shows keeps what the agent sent
      if (model !== undefined && Predicate.isObject(event.input))
        event.input = { ...event.input, model };
    },
    Effect.timeout(wait),
    Effect.catchCause((cause) =>
      Effect.logWarning(
        "upkeep: the subagent starts on its agent's model",
        cause,
      ),
    ),
  );
