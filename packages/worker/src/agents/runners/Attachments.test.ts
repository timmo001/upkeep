/**
 * A file's way from an upload to a session's disk: kept by the real server,
 * fetched over HTTP with a worker token, and written under an id of its own,
 * whatever its name asks for.
 */
import { expect, test } from "bun:test";
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { MachineId } from "@upkeep/api/ids";
import { RequestFile, requestFilesPath } from "@upkeep/api/files";
import { Service as Infra } from "@upkeep/api/infra/Service";
import * as GitHubConfig from "@upkeep/server/github/config";
import { DashboardFiles } from "@upkeep/server/host/DashboardFiles";
import * as Host from "@upkeep/server/host/Host";
import * as Services from "@upkeep/server/host/services";
import * as Config from "@upkeep/server/store/Config";
import * as Store from "@upkeep/server/store/Store";
import * as Secrets from "@upkeep/server/tokens/Secrets";
import { ConfigProvider, Effect, FileSystem, Layer, Schema } from "effect";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpServer,
} from "effect/http";
import * as Attachments from "./Attachments.ts";

const decodeFile = Schema.decodeUnknownEffect(RequestFile);

/** The host as the binary serves it, over a store in `stateDir`. */
const server = (stateDir: string) =>
  Host.layer.pipe(
    Layer.provide(DashboardFiles.fromBundle({})),
    Layer.provideMerge(Services.layer),
    Layer.provide(GitHubConfig.layerTest()),
    Layer.provide(Secrets.layerRandom),
    Layer.provideMerge(Store.layer),
    Layer.provideMerge(Config.layerTest({ stateDir })),
    Layer.provideMerge(BunHttpServer.layerTest),
  );

test("an uploaded file reaches a worker's disk under its id, listed by path, even with a hostile name", async () => {
  const seen = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* fs.makeTempDirectoryScoped();

        return yield* Effect.gen(function* () {
          const infra = yield* Infra;
          const base = yield* HttpServer.addressFormattedWith(Effect.succeed);

          const worker = yield* infra.issueToken({
            name: "worker",
            scope: "worker",
            machine: MachineId.make("box"),
          });

          const dashboard = yield* infra.issueToken({
            name: "page",
            scope: "dashboard",
          });

          const upload = Effect.gen(function* () {
            const http = yield* HttpClient.HttpClient;

            const response = yield* http.execute(
              HttpClientRequest.post(
                new URL(`${requestFilesPath}?name=shot.gif`, base).toString(),
              ).pipe(
                HttpClientRequest.bearerToken(dashboard.secret),
                HttpClientRequest.setBody(
                  HttpBody.uint8Array(
                    new TextEncoder().encode("GIF89a"),
                    "image/gif",
                  ),
                ),
              ),
            );

            return yield* decodeFile(yield* response.json);
          }).pipe(Effect.provide(FetchHttpClient.layer));

          const file = yield* upload;

          // As if the server had let the name through
          const hostile = { ...file, name: "../../../../.ssh/authorized.env" };

          const prompt = yield* Effect.gen(function* () {
            const attachments = yield* Attachments.Attachments;

            return yield* attachments.prompt("Look", [hostile]);
          }).pipe(
            Effect.provide(
              Attachments.layer({
                server: base,
                token: worker.secret,
              }).pipe(
                Layer.provide(FetchHttpClient.layer),
                Layer.provide(
                  ConfigProvider.layer(
                    // An empty XDG_CACHE_HOME falls back to HOME's
                    ConfigProvider.fromUnknown({
                      HOME: folder,
                      XDG_CACHE_HOME: "",
                    }),
                  ),
                ),
              ),
            ),
          );

          const path = `${folder}/.cache/upkeep/attachments/${file.id}/${file.id}.gif`;

          return {
            prompt,
            path,
            onDisk: yield* fs.readFileString(path),
            written: yield* fs.readDirectory(`${folder}/.cache`, {
              recursive: true,
            }),
            id: file.id,
            split: Attachments.splitFiles(prompt.text),
          };
        }).pipe(Effect.provide(server(folder)));
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );

  const { id } = seen;

  expect(seen.onDisk).toBe("GIF89a");
  expect(seen.written.toSorted()).toEqual([
    "upkeep",
    "upkeep/attachments",
    `upkeep/attachments/${id}`,
    `upkeep/attachments/${id}/${id}.gif`,
  ]);
  expect(seen.prompt.files).toEqual([
    { uri: `file://${seen.path}`, name: "../../../../.ssh/authorized.env" },
  ]);
  expect(seen.prompt.text).toContain(`(image/gif, 6 B): ${seen.path}`);
  expect(seen.split).toEqual({
    text: "Look",
    files: [
      {
        type: "file",
        id,
        name: "../../../../.ssh/authorized.env",
        mime: "image/gif",
        size: "6 B",
      },
    ],
  });
});
