/**
 * `GET /api/marks` over real files in made-up checkouts: a logo that leaves
 * its checkout, is too big or is no image is never served, a request needs a
 * token, and the list's own `ETag` answers 304.
 */
import { expect, test } from "bun:test";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import * as Infra from "@upkeep/api/infra/Service";
import { MarkList, marksPath } from "@upkeep/api/marks";
import { bearer } from "@upkeep/api/protocol";
import {
  Effect,
  FileSystem,
  Layer,
  Redacted,
  Ref,
  Schema,
  Struct,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import * as CoordinatorHooks from "../coordinators/Hooks.ts";
import * as Coordinators from "../coordinators/Sql.ts";
import * as Held from "../held/Sql.ts";
import * as Repositories from "../repositories/Repositories.ts";
import { type Output, stub } from "../repositories/testing.ts";
import { defaultSettings } from "../settings/Settings.ts";
import { layerFile } from "../settings/testing.ts";
import * as Work from "../work/Sql.ts";
import { routes } from "./Http.ts";
import { mostBytes } from "./logos.ts";
import * as Marks from "./Marks.ts";

const svg = '<?xml version="1.0"?>\n<!-- one --><!-- two --><svg/>';
const png = [137, 80, 78, 71, 13, 10, 26, 10];

/** Each checkout's name, and the image its setting names. */
const set = {
  fine: "art/mark.svg",
  above: "../outside.svg",
  linked: "art/linked.svg",
  big: "art/big.png",
  text: "art/text.png",
  script: "art/script.js",
};

const checkouts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();

  const names = [...Object.keys(set), "found"];

  for (const name of names)
    yield* fs.makeDirectory(`${root}/${name}/art`, { recursive: true });

  yield* fs.makeDirectory(`${root}/found/docs/public`, { recursive: true });
  yield* fs.writeFileString(`${root}/found/docs/public/logo-light.svg`, svg);
  yield* fs.writeFileString(
    `${root}/found/docs/public/logo-dark.svg`,
    "<svg></svg>",
  );
  yield* fs.writeFileString(`${root}/outside.svg`, svg);
  yield* fs.writeFileString(`${root}/fine/art/mark.svg`, svg);
  yield* fs.symlink(`${root}/outside.svg`, `${root}/linked/art/linked.svg`);
  yield* fs.writeFileString(`${root}/script/art/script.js`, svg);
  yield* fs.writeFileString(`${root}/text/art/text.png`, "not a picture");

  const big = new Uint8Array(mostBytes + 1);

  big.set(png);
  yield* fs.writeFile(`${root}/big/art/big.png`, big);

  return {
    root,
    listed: names.map((name) => ({
      name,
      path: `${root}/${name}`,
      github: `acme/${name}`,
    })),
  };
});

const marks = Schema.decodeUnknownSync(MarkList);

test("only a sound image inside its checkout is served, to a token, once per change", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const output = yield* Ref.make<Output>({ stdout: "[]", code: 0 });
      const asked = yield* Ref.make(0);
      const { root, listed } = yield* checkouts;

      yield* Ref.set(output, { stdout: JSON.stringify(listed), code: 0 });

      const services = Marks.layer.pipe(
        Layer.provideMerge(
          Repositories.layer.pipe(Layer.provide(stub(output, asked))),
        ),
        Layer.provideMerge(Coordinators.layerSql),
        Layer.provideMerge(CoordinatorHooks.layer),
        Layer.provideMerge(Held.layerSql),
        Layer.provideMerge(Work.layerSql),
        Layer.provideMerge(layerFile),
        Layer.provideMerge(BunPath.layer),
      );

      const memoMap = yield* Layer.makeMemoMap;

      const context = yield* Layer.buildWithMemoMap(
        services,
        memoMap,
        yield* Effect.scope,
      );

      const app = HttpRouter.toWebHandler(
        routes.pipe(
          Layer.provide(HttpServer.layerServices),
          Layer.provideMerge(services),
        ),
        { memoMap, disableLogger: true },
      );

      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));

      yield* Effect.gen(function* () {
        const infra = yield* Infra.Service;

        yield* infra.setSettings(
          Struct.assign(defaultSettings, {
            marks: Object.fromEntries(
              Object.entries(set).map(([name, logo]) => [
                `acme/${name}`,
                { logo },
              ]),
            ),
          }),
        );

        const { secret } = yield* infra.issueToken({
          name: "dash",
          scope: "dashboard",
        });

        const get = (headers: Record<string, string>) =>
          Effect.promise(() =>
            app.handler(
              new Request(`http://upkeep${marksPath}`, { headers }),
              context,
            ),
          );

        const authorization = bearer(Redacted.value(secret));

        expect((yield* get({})).status).toBe(401);

        const first = yield* get({ authorization });
        const list = marks(yield* Effect.promise(() => first.json()));

        expect(
          list.flatMap((mark) => (mark.logo === undefined ? [] : [mark.key])),
        ).toEqual(["acme/fine", "acme/found"]);

        const found = list.find((mark) => mark.key === "acme/found")?.logo;

        expect(found?.light).toStartWith("data:image/svg+xml;base64,");
        expect(found?.dark).not.toBe(found?.light);

        const etag = first.headers.get("etag") ?? "";

        const again = yield* get({
          authorization,
          "if-none-match": etag,
        });

        expect(again.status).toBe(304);

        // A changed file is read again, and a gone one is no logo
        const fs = yield* FileSystem.FileSystem;

        yield* fs.writeFileString(`${root}/fine/art/mark.svg`, "<svg />");
        yield* fs.remove(`${root}/found/docs`, { recursive: true });

        const changed = yield* get({ authorization, "if-none-match": etag });
        const after = marks(yield* Effect.promise(() => changed.json()));

        expect(
          after.flatMap((mark) => (mark.logo === undefined ? [] : [mark.logo])),
        ).toEqual([
          {
            light: `data:image/svg+xml;base64,${btoa("<svg />")}`,
            dark: `data:image/svg+xml;base64,${btoa("<svg />")}`,
          },
        ]);
      }).pipe(Effect.provide(context));
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer)),
  );
});
