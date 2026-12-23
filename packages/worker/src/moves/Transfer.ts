/**
 * How a move's pack gets between a worker and the server: too big for a
 * message on the channel, it travels as one file over HTTP
 * (`movePackPath`). The old machine uploads it when it has packed, and the
 * new machine downloads it when it lands. The server keeps it, in a file of
 * its own, until the move is over. A working session's copy goes up the same
 * way (`sessionSnapshotPath`).
 */
import {
  MoveStepFailed,
  Pack,
  SnapshotSkipped,
} from "@upkeep/api/moves/Schema";
import {
  authHeader,
  bearer,
  movePackPath,
  sessionSnapshotPath,
  snapshotLeftHeader,
} from "@upkeep/api/protocol";
import { Context, Effect, Layer, Predicate, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

const packJson = Schema.fromJsonString(Pack);

const encodePack = Schema.encodeEffect(packJson);
const decodePack = Schema.decodeUnknownEffect(packJson);

const encodeCopy = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Union([SnapshotSkipped, Pack])),
);

// Well inside what a server or a proxy takes in one header
const mostLeftHeader = 4096;

/** The secrets a pack left, as `snapshotLeftHeader` says them; the pack itself lists every one. */
const leftHeader = (pack: Pack): string => {
  const left = pack.folders.flatMap((folder) =>
    Predicate.isTagged(folder, "Git") ? folder.left : [],
  );

  const header = (names: ReadonlyArray<string>) =>
    encodeURIComponent(
      JSON.stringify(
        names.length === left.length
          ? names
          : [...names, `and ${left.length - names.length} more`],
      ),
    );

  let count = left.length;

  while (count > 0 && header(left.slice(0, count)).length > mostLeftHeader)
    count = Math.floor(count / 2);

  return header(left.slice(0, count));
};

export class Transfer extends Context.Service<
  Transfer,
  {
    readonly upload: (
      move: string,
      pack: Pack,
    ) => Effect.Effect<void, MoveStepFailed>;
    readonly download: (move: string) => Effect.Effect<Pack, MoveStepFailed>;
    /** Sends a session's copy, or why there's none, gzipped. */
    readonly snapshot: (
      session: string,
      copy: Pack | SnapshotSkipped,
    ) => Effect.Effect<Sent, MoveStepFailed>;
  }
>()("@upkeep/worker/moves/Transfer") {}

/** Whether the server kept a copy, wouldn't for that session, or is from before it kept any. */
export type Sent = "kept" | "refused" | "unsupported";

// A schema's complaint quotes what it was given, so it isn't passed on
const unwritable = () =>
  new MoveStepFailed({ message: "Couldn't write the copy" });

/** What the server's answer to a copy means; only its own refusals name an `error`. */
const sentOf = (status: number, body: string): Sent | undefined => {
  if (status >= 200 && status < 300) return "kept";

  if (status !== 404 && status !== 405) return undefined;

  return body.includes('"error"') ? "refused" : "unsupported";
};

const failed = (what: string) => (error: { readonly message: string }) =>
  new MoveStepFailed({ message: `${what}: ${error.message}` });

export interface Options {
  /** The server's base URL, such as `https://upkeep.example`. */
  readonly server: string;
  /** The worker token this machine was paired with. */
  readonly token: Redacted.Redacted;
}

/** Over the server's HTTP route, with the worker's own token. */
export const layer = (options: Options) =>
  Layer.effect(
    Transfer,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;

      const headers = { [authHeader]: bearer(Redacted.value(options.token)) };

      const urlOf = (move: string) =>
        new URL(movePackPath(move), options.server).toString();

      const upload = Effect.fnUntraced(function* (move: string, pack: Pack) {
        const body = yield* encodePack(pack).pipe(
          Effect.mapError(failed("Couldn't write the pack")),
        );

        const response = yield* http
          .execute(
            HttpClientRequest.put(urlOf(move)).pipe(
              HttpClientRequest.setHeaders(headers),
              HttpClientRequest.bodyText(body, "application/json"),
            ),
          )
          .pipe(Effect.mapError(failed("Couldn't upload the pack")));

        if (response.status < 200 || response.status >= 300)
          return yield* new MoveStepFailed({
            message: `The server refused the pack (${response.status})`,
          });
      });

      const download = Effect.fnUntraced(function* (move: string) {
        const response = yield* http
          .execute(
            HttpClientRequest.get(urlOf(move)).pipe(
              HttpClientRequest.setHeaders(headers),
            ),
          )
          .pipe(Effect.mapError(failed("Couldn't download the pack")));

        if (response.status < 200 || response.status >= 300)
          return yield* new MoveStepFailed({
            message: `The server has no pack to give (${response.status})`,
          });

        const text = yield* response.text.pipe(
          Effect.mapError(failed("Couldn't download the pack")),
        );

        return yield* decodePack(text).pipe(
          Effect.mapError(failed("The pack isn't one")),
        );
      });

      const snapshot = Effect.fnUntraced(function* (
        session: string,
        copy: Pack | SnapshotSkipped,
      ) {
        const body = yield* encodeCopy(copy).pipe(Effect.mapError(unwritable));

        const response = yield* http
          .execute(
            HttpClientRequest.put(
              new URL(sessionSnapshotPath(session), options.server).toString(),
            ).pipe(
              HttpClientRequest.setHeaders({
                ...headers,
                "content-encoding": "gzip",
                ...(!Predicate.hasProperty(copy, "skipped") && {
                  [snapshotLeftHeader]: leftHeader(copy),
                }),
              }),
              HttpClientRequest.bodyUint8Array(
                Bun.gzipSync(body),
                "application/json",
              ),
            ),
          )
          .pipe(Effect.mapError(failed("Couldn't upload the copy")));

        const sent = sentOf(
          response.status,
          yield* response.text.pipe(Effect.orElseSucceed(() => "")),
        );

        if (sent === undefined)
          return yield* new MoveStepFailed({
            message: `The server refused the copy (${response.status})`,
          });

        return sent;
      });

      return Transfer.of({ upload, download, snapshot });
    }),
  );

/** In a map shared by the machines of a test, the pack as the server would hold it: its JSON. */
export const layerMemory = (kept: Map<string, string>) =>
  Layer.succeed(
    Transfer,
    Transfer.of({
      upload: (move, pack) =>
        encodePack(pack).pipe(
          Effect.mapError(failed("Couldn't write the pack")),
          Effect.map((text) => {
            kept.set(move, text);
          }),
        ),
      download: (move) => {
        const text = kept.get(move);

        return text === undefined
          ? Effect.fail(
              new MoveStepFailed({ message: "The server has no pack to give" }),
            )
          : decodePack(text).pipe(
              Effect.mapError(failed("The pack isn't one")),
            );
      },
      snapshot: (session, copy) =>
        encodeCopy(copy).pipe(
          Effect.mapError(unwritable),
          Effect.map((text): Sent => {
            kept.set(session, text);

            return "kept";
          }),
        ),
    }),
  );

/** No server to send packs to, as under a test that doesn't move sessions. */
export const layerNone = Layer.sync(Transfer, () => {
  const none = Effect.fail(
    new MoveStepFailed({
      message: "This worker has no server to move through",
    }),
  );

  return Transfer.of({
    upload: () => none,
    download: () => none,
    snapshot: () => none,
  });
});
