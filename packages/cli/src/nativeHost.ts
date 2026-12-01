/**
 * `upkeep native-host`: the Upkeep Chromium extension's native messaging
 * host. Chromium starts it for each message, through the `native-host`
 * wrapper the package installs, and it answers one request on stdin in
 * Chromium's framing, a 4-byte little-endian length and then JSON: `status`
 * checks the server can be reached, and `assist` queues an assist as
 * `upkeep assist` does, with the CLI's own server and admin token. So the
 * browser never holds a token. Stdout carries only the reply.
 */
import { Client, Domain } from "@upkeep/api";
import {
  Cause,
  Config,
  Effect,
  FileSystem,
  Path,
  References,
  Schema,
} from "effect";
import { adminClient } from "./clients";

/** The native messaging host's name, which `upkeep extension setup` registers. */
export const hostName = "dev.timmo.upkeep";

/** The extension's ID, fixed by the `key` in `packages/extension/manifest.json`. */
export const extensionId = "panifmeflfjkiojolidbjeajnkahfiin";

/** Where the package installs the wrapper Chromium runs, as it can't pass arguments. */
export const wrapperPath = "/usr/lib/upkeep/native-host";

const Request = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("status") }),
    Schema.Struct({
      type: Schema.Literal("assist"),
      url: Schema.String,
      ask: Schema.String,
      evidence: Schema.optionalKey(Schema.Array(Domain.AssistEvidence)),
      hold: Schema.optionalKey(Schema.Boolean),
      agent: Schema.optionalKey(Schema.String),
    }),
  ]),
);

type Reply =
  | {
      readonly ok: true;
      readonly run?: { id: string; state: string; href: string };
    }
  | { readonly ok: false; readonly error: string };

/** The first whole message in what's been read, or none while it's short. */
export const unframe = (bytes: Buffer) => {
  if (bytes.length < 4) return undefined;

  const length = bytes.readUInt32LE(0);

  return bytes.length < 4 + length
    ? undefined
    : bytes.subarray(4, 4 + length).toString("utf8");
};

/** A reply in Chromium's framing. */
export const frame = (reply: Reply) => {
  const body = Buffer.from(JSON.stringify(reply), "utf8");
  const length = Buffer.alloc(4);

  length.writeUInt32LE(body.length, 0);

  return Buffer.concat([length, body]);
};

const readMessage = Effect.tryPromise({
  try: async () => {
    let read = Buffer.alloc(0);

    for await (const chunk of Bun.stdin.stream()) {
      read = Buffer.concat([read, chunk]);

      const message = unframe(read);

      if (message !== undefined) return message;
    }

    throw new Error("The extension sent no whole message");
  },
  catch: (cause) =>
    cause instanceof Error ? cause : new Error("Couldn't read the message"),
});

const answer = Effect.gen(function* () {
  const request = yield* readMessage.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Request)),
  );

  const server = yield* Config.String("UPKEEP_SERVER").pipe(
    Effect.mapError(
      (error) =>
        new Error(
          "Set UPKEEP_SERVER and UPKEEP_ADMIN_TOKEN in ~/.config/upkeep/admin.env",
          { cause: error },
        ),
    ),
  );

  return yield* Effect.gen(function* () {
    const client = yield* Client;

    if (request.type === "status") {
      yield* client.status.get();

      return { ok: true } satisfies Reply;
    }

    const url = Domain.assistUrlOf(request.url);

    if (!Schema.is(Domain.AssistUrl)(url))
      return { ok: false, error: "That isn't an issue or pull request" };

    const evidence = request.evidence ?? [];

    const mismatch = Domain.evidenceMismatch(url, evidence);

    if (mismatch !== undefined)
      return { ok: false, error: mismatch } satisfies Reply;

    const run = yield* client.attention.command({
      payload: {
        kind: "assist",
        url,
        ask: request.ask.trim() || Domain.evidenceAsk(evidence),
        ...(evidence.length > 0 && { evidence }),
        ...(request.hold === true && { hold: true }),
        ...(request.agent?.trim() && { agent: request.agent.trim() }),
      },
    });

    return {
      ok: true,
      run: {
        id: run.id,
        state: run.state,
        href: `${server.replace(/\/+$/, "")}/runs/${encodeURIComponent(run.id)}`,
      },
    } satisfies Reply;
  }).pipe(Effect.provide(adminClient(server)));
});

/** Where the package installs the extension, to load unpacked. */
export const extensionPath = "/usr/share/upkeep/chromium-extension";

/** Chromium-family browsers' default user data folders, under the config folder. */
const browserFolders = [
  "chromium",
  "google-chrome",
  "google-chrome-beta",
  "BraveSoftware/Brave-Browser",
  "vivaldi",
];

/** The native messaging host manifest Chromium reads from a user data folder. */
export const hostManifest = () =>
  `${JSON.stringify(
    {
      name: hostName,
      description: "Queue Upkeep assist runs from the Upkeep extension",
      path: wrapperPath,
      type: "stdio",
      allowed_origins: [`chrome-extension://${extensionId}/`],
    },
    null,
    2,
  )}\n`;

/**
 * Write the host manifest into each browser user data folder in `folders`,
 * or those of the usual browsers that exist when none are given, and return
 * where each went.
 */
export const setupExtension = Effect.fn("setupExtension")(function* (
  folders: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME");

  const config = yield* Config.String("XDG_CONFIG_HOME").pipe(
    Config.withDefault(path.join(home, ".config")),
  );

  const expand = (folder: string) =>
    folder.startsWith("~/") ? path.join(home, folder.slice(2)) : folder;

  const candidates =
    folders.length > 0
      ? folders.map(expand)
      : browserFolders.map((folder) => path.join(config, folder));

  const found = yield* Effect.filter(candidates, (folder) => fs.exists(folder));

  for (const folder of found) {
    yield* fs.makeDirectory(path.join(folder, "NativeMessagingHosts"), {
      recursive: true,
    });
    yield* fs.writeFileString(
      path.join(folder, "NativeMessagingHosts", `${hostName}.json`),
      hostManifest(),
    );
  }

  // Only the folders you named are worth saying aren't there
  return {
    written: found,
    missing:
      folders.length > 0
        ? candidates.filter((folder) => !found.includes(folder))
        : [],
  };
});

/** Answer one request from the extension, replying with what went wrong rather than failing. */
export const nativeHost = answer.pipe(
  Effect.catchCause((cause) => {
    const error = Cause.squash(cause);

    return Effect.succeed({
      ok: false,
      error:
        error instanceof Error ? error.message : "Upkeep couldn't answer it",
    } satisfies Reply);
  }),
  Effect.flatMap((reply: Reply) =>
    Effect.sync(() => process.stdout.write(frame(reply))),
  ),
  // Stdout is the reply's alone
  Effect.provideService(References.LogToStderr, true),
  Effect.withSpan("nativeHost"),
);
