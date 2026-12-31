/**
 * Where the CLI finds its server and token: the environment wins outright
 * when it gives both (no file read, no HOME needed; the plugin's token counts
 * as the token when `UPKEEP_TOKEN` isn't set), an empty
 * `XDG_CONFIG_HOME` counts as unset, and the pairing file is mode 0600 even
 * when an older file was there with a looser one.
 */
import { BunServices } from "@effect/platform-bun";
import { MachineId } from "@upkeep/api/ids";
import { expect, test } from "bun:test";
import {
  ConfigProvider,
  Effect,
  Exit,
  FileSystem,
  Option,
  Redacted,
} from "effect";
import { clientPath, load, loadFile, saveFile } from "./connection.ts";

const withEnv = <A, E, R>(
  env: Record<string, string>,
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    Effect.provide(BunServices.layer),
  );

test("the environment's server and token are used with no HOME and no file", async () => {
  const connection = await Effect.runPromise(
    withEnv(
      { UPKEEP_SERVER: "https://upkeep.example", UPKEEP_TOKEN: "upk_env" },
      load,
    ),
  );

  expect(connection.server).toBe("https://upkeep.example");
  expect(Redacted.value(connection.token)).toBe("upk_env");
});

test("UPKEEP_PLUGIN_TOKEN is the token when UPKEEP_TOKEN isn't set, and loses to it", async () => {
  const server = "https://upkeep.example";

  const alone = await Effect.runPromise(
    withEnv(
      {
        UPKEEP_SERVER: server,
        UPKEEP_TOKEN: "",
        UPKEEP_PLUGIN_TOKEN: "upk_plugin",
      },
      load,
    ),
  );

  const both = await Effect.runPromise(
    withEnv(
      {
        UPKEEP_SERVER: server,
        UPKEEP_TOKEN: "upk_env",
        UPKEEP_PLUGIN_TOKEN: "upk_plugin",
      },
      load,
    ),
  );

  expect(Redacted.value(alone.token)).toBe("upk_plugin");
  expect(Redacted.value(both.token)).toBe("upk_env");
});

test("a call says it's from one of the plugin's tools only when the plugin set it so, not for having its token", async () => {
  const loaded = (env: Record<string, string>) =>
    Effect.runPromise(
      withEnv(
        {
          UPKEEP_SERVER: "https://upkeep.example",
          UPKEEP_PLUGIN_TOKEN: "upk_plugin",
          ...env,
        },
        load,
      ),
    ).then((connection) => connection.tool);

  expect(await loaded({})).toBeUndefined();
  expect(await loaded({ UPKEEP_TOOL_CALL: "" })).toBeUndefined();
  expect(await loaded({ UPKEEP_TOOL_CALL: "1" })).toBe(true);
});

test("an empty server or token in the environment counts as unset", async () => {
  const exit = await Effect.runPromise(
    withEnv(
      {
        UPKEEP_SERVER: "",
        UPKEEP_TOKEN: "",
        XDG_CONFIG_HOME: "/tmp/upkeep-no-such-config",
      },
      load,
    ).pipe(Effect.exit),
  );

  expect(Exit.isFailure(exit)).toBe(true);
});

test("an empty XDG_CONFIG_HOME falls back to HOME's .config", async () => {
  const where = await Effect.runPromise(
    withEnv({ XDG_CONFIG_HOME: "", HOME: "/home/someone" }, clientPath),
  );

  expect(where).toBe("/home/someone/.config/upkeep/client.json");
});

test("a set XDG_CONFIG_HOME is used without reading HOME", async () => {
  const where = await Effect.runPromise(
    withEnv({ XDG_CONFIG_HOME: "/etc/xdg" }, clientPath),
  );

  expect(where).toBe("/etc/xdg/upkeep/client.json");
});

test("saving over an older, looser file leaves it mode 0600", async () => {
  const mode = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        const folder = yield* fs.makeTempDirectoryScoped({
          prefix: "upkeep-connection-",
        });

        yield* fs.makeDirectory(`${folder}/upkeep`, { recursive: true });
        yield* fs.writeFileString(`${folder}/upkeep/client.json`, "{}");
        yield* fs.chmod(`${folder}/upkeep/client.json`, 0o644);

        const saved = yield* saveFile({
          server: "https://upkeep.example",
          token: Redacted.make("upk_saved"),
          scope: "cli",
        }).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { XDG_CONFIG_HOME: folder } }),
            ),
          ),
        );

        return (yield* fs.stat(saved)).mode & 0o777;
      }).pipe(Effect.provide(BunServices.layer)),
    ),
  );

  expect(mode).toBe(0o600);
});

test("saveFile and load round-trip the real token secret and machine", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        const folder = yield* fs.makeTempDirectoryScoped({
          prefix: "upkeep-connection-rt-",
        });

        const env = ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { XDG_CONFIG_HOME: folder } }),
        );

        yield* saveFile({
          server: "https://upkeep.example",
          token: Redacted.make("upk_real_secret_value"),
          scope: "worker",
          machine: MachineId.make("workstation"),
        }).pipe(Effect.provide(env));

        const loaded = yield* load.pipe(Effect.provide(env));
        const file = yield* loadFile.pipe(Effect.provide(env));

        return {
          server: loaded.server,
          token: Redacted.value(loaded.token),
          scope: Option.getOrUndefined(file)?.scope,
          machine: Option.getOrUndefined(file)?.machine,
        };
      }).pipe(Effect.provide(BunServices.layer)),
    ),
  );

  expect(result).toEqual({
    server: "https://upkeep.example",
    token: "upk_real_secret_value",
    scope: "worker",
    machine: MachineId.make("workstation"),
  });
});
