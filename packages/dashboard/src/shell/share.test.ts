import { expect, test } from "bun:test";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import { CoordinatorId } from "@upkeep/api/ids";
import { offerShare, shareCoordinators, takePendingShares } from "./share.ts";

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
