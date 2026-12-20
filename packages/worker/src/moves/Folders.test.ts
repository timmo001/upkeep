/**
 * Folders over real `git` in a temporary directory, with a bare origin on
 * `file://` and a clone of it whose remote is told to be on GitHub: a pack of
 * a checkout with an unpushed commit, a change to a tracked file and an
 * untracked one lands in a fresh worktree at the same commit with the same
 * changes, on the same branch when it's free and detached when it isn't; a
 * landing that runs twice finds its worktree again; one that can't finish
 * leaves no worktree; and a plain folder is found again where it sits.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures need synchronous real git and files, outside the code under test */
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { CheckoutPack, MoveId } from "@upkeep/api/moves/Schema";
import { Effect, Layer, Predicate, Schema } from "effect";
import {
  layer as checkoutsLayer,
  removeRoot,
  seedOrigin,
  sh,
  tempRoot,
} from "../checkouts/testing.ts";
import { make } from "./Folders.ts";

const move = Schema.decodeUnknownSync(MoveId);

let root = "";

setDefaultTimeout(30_000);

beforeEach(() => {
  root = tempRoot();
});

afterEach(() => removeRoot(root));

const config = () => ({
  mirrors: `${root}/mirrors`,
  worktrees: `${root}/worktrees`,
  remote: `file://${root}/origins/{repo}.git`,
  author: { name: "Upkeep", email: "upkeep@example.test" },
});

const program = <A, E>(
  body: (
    folders: Effect.Success<ReturnType<typeof make>>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(make(config()), body)).pipe(
      Effect.provide(Layer.mergeAll(checkoutsLayer(root), BunServices.layer)),
    ),
  );

/** A checkout of acme/site with one unpushed commit, a tracked file changed and an untracked one. */
const source = () => {
  seedOrigin(root, "acme/site");

  const clone = `${root}/src`;

  sh(root, ["clone", "--quiet", `${root}/origins/acme/site.git`, clone]);
  mkdirSync(`${clone}/sub`);
  writeFileSync(`${clone}/sub/inner.txt`, "inner\n");
  sh(clone, ["add", "-A"]);
  sh(clone, ["commit", "--quiet", "-m", "Ahead"]);
  writeFileSync(`${clone}/README.md`, "# changed\n");
  writeFileSync(`${clone}/new.txt`, "new\n");
  writeFileSync(`${clone}/blob.bin`, Buffer.from([0, 1, 2, 255, 254, 0]));
  sh(clone, [
    "remote",
    "set-url",
    "origin",
    "https://github.com/acme/site.git",
  ]);

  return clone;
};

test("a checkout lands at the same commit on the same branch with its commit and its changes", async () => {
  const clone = source();

  const result = await program((folders) =>
    Effect.gen(function* () {
      const pack = yield* folders.pack(`${clone}/sub`);
      const landed = yield* folders.land(move("mv_one"), pack);

      return { pack, landed };
    }),
  );

  const { pack, landed } = result;

  expect(pack._tag).toBe("Git");

  if (!Predicate.isTagged(pack, "Git")) return;

  expect(pack.repo).toBe("acme/site");
  expect(pack.subdirectory).toBe("sub");
  expect(pack.branch).toBe("main");
  expect(pack.commits).toBe(1);
  expect(pack.files).toBe(3);
  expect(landed.branch).toBe("main");
  expect(landed.note).toBeNull();
  expect(landed.directory.endsWith("/sub")).toBe(true);

  const worktree = landed.directory.slice(0, -"/sub".length);

  expect(sh(worktree, ["rev-parse", "HEAD"])).toBe(pack.head);
  expect(readFileSync(`${worktree}/README.md`, "utf8")).toBe("# changed\n");
  expect(readFileSync(`${worktree}/new.txt`, "utf8")).toBe("new\n");
  expect(readFileSync(`${worktree}/sub/inner.txt`, "utf8")).toBe("inner\n");
  expect([...readFileSync(`${worktree}/blob.bin`)]).toEqual([
    0, 1, 2, 255, 254, 0,
  ]);
  expect(sh(worktree, ["status", "--porcelain"])).toBe(
    sh(clone, ["status", "--porcelain"]),
  );
  expect(worktree.includes("/moved-")).toBe(true);
  // The old checkout is left exactly as it was
  expect(sh(clone, ["rev-parse", "HEAD"])).toBe(pack.head);
  expect(readFileSync(`${clone}/README.md`, "utf8")).toBe("# changed\n");
});

test("a landing that runs twice finds its worktree again, and another move gets a detached one", async () => {
  const clone = source();

  const result = await program((folders) =>
    Effect.gen(function* () {
      const pack = yield* folders.pack(clone);
      const first = yield* folders.land(move("mv_one"), pack);
      const again = yield* folders.land(move("mv_one"), pack);
      const other = yield* folders.land(move("mv_two"), pack);

      return { first, again, other };
    }),
  );

  expect(result.again.directory).toBe(result.first.directory);
  expect(result.again.branch).toBe("main");
  expect(result.other.directory).not.toBe(result.first.directory);
  expect(result.other.branch).toBeNull();
  expect(result.other.note).toContain("checked out in another worktree");
  expect(readFileSync(`${result.other.directory}/new.txt`, "utf8")).toBe(
    "new\n",
  );
});

test("a landing that can't finish leaves no worktree behind", async () => {
  const clone = source();

  const outcome = await program((folders) =>
    Effect.gen(function* () {
      const pack = yield* folders.pack(clone);

      if (!Predicate.isTagged(pack, "Git")) return "plain";

      const broken = yield* folders
        .land(move("mv_one"), { ...pack, patch: "aGVsbG8=" })
        .pipe(Effect.flip);

      return broken.message;
    }),
  );

  expect(outcome).toContain("Couldn't land");
  expect(
    sh(`${root}/mirrors/acme/site.git`, ["worktree", "list"]).split("\n"),
  ).toHaveLength(1);
});

test("a folder that isn't a GitHub checkout carries nothing and is found again where it sits, else the home folder", async () => {
  mkdirSync(`${root}/plain`);

  const result = await program((folders) =>
    Effect.gen(function* () {
      const here = yield* folders.pack(`${root}/plain`);
      const gone = yield* folders.pack(`${root}/missing`);
      const landedHere = yield* folders.land(move("mv_one"), here);
      const landedGone = yield* folders.land(move("mv_one"), gone);

      return { here, gone, landedHere, landedGone };
    }),
  );

  expect(result.here).toEqual(
    CheckoutPack.cases.Plain.make({ directory: `${root}/plain` }),
  );
  expect(result.gone._tag).toBe("Plain");
  expect(result.landedHere.directory).toBe(`${root}/plain`);
  expect(result.landedGone.directory).not.toBe(`${root}/missing`);
  expect(result.landedGone.note).toContain("isn't here");
});
