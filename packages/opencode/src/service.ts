/**
 * Whether this process is the machine's own OpenCode: the background service,
 * which writes its pid to `opencode/service.json` before it serves anything.
 * Any other server (`serve --port`, `--standalone`, a test's) isn't the one
 * the worker watches, so its sessions aren't Upkeep's to link.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the plugin imports nothing from Upkeep, so it reads the registration with plain Bun */
import { Option, Schema } from "effect";
import { join } from "node:path";

const decodeRegistration = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ pid: Schema.Number, id: Schema.optional(Schema.Unknown) }),
  ),
);

/** `service.json` under `XDG_STATE_HOME` or `~/.local/state` when it has this pid; undefined when it can't be read or names another. */
export const ownRegistration = async (
  env: Readonly<Record<string, string | undefined>> = process.env,
  pid = process.pid,
) => {
  const state =
    env.XDG_STATE_HOME !== undefined && env.XDG_STATE_HOME !== ""
      ? env.XDG_STATE_HOME
      : env.HOME === undefined || env.HOME === ""
        ? undefined
        : join(env.HOME, ".local", "state");

  if (state === undefined) return undefined;

  try {
    const found = decodeRegistration(
      await Bun.file(join(state, "opencode", "service.json")).text(),
    );

    return Option.isSome(found) && found.value.pid === pid
      ? found.value
      : undefined;
  } catch {
    return undefined;
  }
};

/** True when `service.json` names this pid. */
export const isOwnService = async (
  env: Readonly<Record<string, string | undefined>> = process.env,
  pid = process.pid,
) => (await ownRegistration(env, pid)) !== undefined;
