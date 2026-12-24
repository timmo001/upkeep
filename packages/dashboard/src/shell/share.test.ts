import { expect, test } from "bun:test";
import type { SharedFile } from "@timmo001/groundwork-mobile/bridge";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import { maxAttachmentBytes, maxAttachmentsBytes } from "@upkeep/api/files";
import { CoordinatorId } from "@upkeep/api/ids";
import {
  offerShare,
  readSharedFiles,
  shareCoordinators,
  takePendingShares,
} from "./share.ts";

const coordinator = (
  id: string,
  name: string,
  state: Coordinator["state"] = "active",
): Coordinator => ({
  id: CoordinatorId.make(id),
  name,
  description: "",
  remit: {
    repos: [],
    ownerGlobs: [],
    paths: [],
    machines: [],
    topics: [],
  },
  state,
});

test("a share offered twice before anything takes it is delivered once", () => {
  const share = { url: "https://example.test/a" };
  const taken: Array<unknown> = [];

  // The shell's share arrives from `connectMobile` and again as `gw-share`
  offerShare(share);
  offerShare(share);

  const stop = takePendingShares((each) => taken.push(each));

  offerShare({ url: "https://example.test/b" });
  stop();
  offerShare({ url: "https://example.test/c" });

  expect(taken).toEqual([share, { url: "https://example.test/b" }]);

  // Held for the next page that takes them
  takePendingShares((each) => taken.push(each))();

  expect(taken.at(-1)).toEqual({ url: "https://example.test/c" });
});

/** A share's files served as the app serves them, counting what's asked for. */
const serving = (handle: (path: string) => Response) => {
  const asked: Array<string> = [];

  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url);

      asked.push(pathname);

      return handle(pathname);
    },
  });

  const file = (id: string, size?: number): SharedFile => ({
    id,
    name: `${id}.txt`,
    type: "text/plain",
    url: new URL(id, server.url).href,
    ...(size !== undefined && { size }),
  });

  return { asked, file, server };
};

test("a file too large isn't fetched, one that's gone doesn't stop the rest, and all are released", async () => {
  const { asked, file, server } = serving((path) =>
    path === "/gone"
      ? new Response("Gone", { status: 410 })
      : new Response("hello"),
  );

  const released: Array<string> = [];

  const read = await readSharedFiles(
    [file("large", maxAttachmentBytes + 1), file("gone", 5), file("kept", 5)],
    [],
    (files) => released.push(...files.map((each) => each.id)),
  );

  await server.stop(true);

  expect(asked).toEqual(["/gone", "/kept"]);
  expect(read.files.map((each) => each.name)).toEqual(["kept.txt"]);
  expect(read.problems).toEqual([
    "large.txt is over 100 MiB, so it wasn't attached",
    "Couldn't read gone.txt. The file is no longer available",
  ]);
  expect(released).toEqual(["large", "gone", "kept"]);
});

test("a file of unknown size stops at the limit", async () => {
  const { file, server } = serving(
    () =>
      new Response(
        new ReadableStream({
          pull: async (controller) => {
            controller.enqueue(new Uint8Array(1024));
            await Bun.sleep(1);
          },
        }),
      ),
  );

  // Never ends by itself, and only a little room is left in the box
  const read = await readSharedFiles(
    [file("endless")],
    [{ bytes: maxAttachmentsBytes - 4096 }],
    () => {},
  );

  await server.stop(true);

  expect(read.files).toEqual([]);
  expect(read.problems).toEqual([
    "endless.txt would take the attachments over 250 MiB together, so it wasn't attached",
  ]);
});

test("a share goes to an active coordinator, General listed first", () => {
  expect(
    shareCoordinators(
      [
        coordinator("upkeep", "Upkeep"),
        coordinator("old", "Alpha", "retired"),
        coordinator("general", "General"),
        coordinator("kestrel", "Kestrel"),
      ],
      null,
    ).map((each) => each.id),
  ).toEqual(
    ["general", "kestrel", "upkeep"].map((id) => CoordinatorId.make(id)),
  );
});
