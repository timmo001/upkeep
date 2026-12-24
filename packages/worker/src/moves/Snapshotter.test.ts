/**
 * The copies over a fake OpenCode and real checkouts: a session in a scratch
 * folder is copied with the one checkout it wrote in, and one that hasn't
 * changed isn't sent again.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files and git, outside the code under test */
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { BunServices } from "@effect/platform-bun";
import { MachineId } from "@upkeep/api/ids";
import type { Pack, SnapshotSkipped } from "@upkeep/api/moves/Schema";
import { Session } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import {
  FakeOpenCode,
  layerClient,
  layerConfig,
  register,
} from "@upkeep/opencode-client/testing";
import { Effect, Layer, Predicate, Schema } from "effect";
import * as Guard from "../cutoff/Guard.ts";
import { TestClock } from "effect/testing";
import { layer as checkoutsLayer } from "../checkouts/Checkouts.ts";
import { layerAmbient } from "../checkouts/GitAuth.ts";
import { removeRoot, seedOrigin, sh, start } from "../checkouts/testing.ts";
import { layerOf } from "../runtime/Config.ts";
import { Identity } from "../runtime/Hello.ts";
import { make } from "./Snapshotter.ts";
import { Transfer } from "./Transfer.ts";

setDefaultTimeout(30_000);

const decodeSession = Schema.decodeUnknownSync(Session);

let root = "";
let fake = new FakeOpenCode("a");
let uploads: Array<Pack | SnapshotSkipped> = [];
let forgotten = false;

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/upkeep-copies-`);
  fake = new FakeOpenCode("a");
  uploads = [];
  forgotten = false;
});

afterEach(() => removeRoot(root));

/** A clone of a GitHub repository with an uncommitted change. */
const checkout = (name: string) => {
  seedOrigin(root, `acme/${name}`);

  const clone = `${root}/${name}`;

  sh(root, ["clone", "--quiet", `${root}/origins/acme/${name}.git`, clone]);
  sh(clone, [
    "remote",
    "set-url",
    "origin",
    `https://github.com/acme/${name}.git`,
  ]);
  writeFileSync(`${clone}/new.txt`, "new\n");

  return clone;
};

/** A session in a scratch folder whose transcript edited these files. */
const inScratch = (files: ReadonlyArray<string>) => {
  const directory = `${root}/.cache/upkeep/scratch/abc`;

  mkdirSync(directory, { recursive: true });

  const session = fake.seed({ title: "Builder", directory, metadata: {} });

  session.messages.push({
    id: "msg_edits",
    type: "assistant",
    created: 1,
    completed: 1,
    content: files.map((path) => ({
      type: "tool",
      name: "edit",
      state: { input: { path } },
    })),
  });

  return { session, directory };
};

const withCopies = <A, E>(
  id: string,
  body: (pass: Effect.Effect<unknown, unknown>) => Effect.Effect<A, E>,
) => {
  const home = `${root}/home`;

  mkdirSync(home, { recursive: true });
  register(home);

  const checkouts = {
    mirrors: `${home}/mirrors`,
    worktrees: `${home}/worktrees`,
    remote: `file://${root}/origins/{repo}.git`,
    author: { name: "Upkeep", email: "upkeep@example.test" },
  };

  const listed = Effect.sync(() => [
    decodeSession({
      id,
      title: "Builder",
      role: "builder",
      owner: { coordinator: "general" },
      why: "To be copied",
      profile: "p/m",
      machine: "alpha",
      runner: "headless",
      directory: home,
      state: "idle",
      startedAt: "2026-12-18T12:00:00.000Z",
      ...(uploads.length > 0 &&
        !forgotten && {
          snapshot: { at: "2026-12-18T12:00:00.000Z", bytes: 1 },
        }),
    }),
  ]);

  const services = Layer.mergeAll(
    layerClient(fake),
    Guard.layerNone,
    Layer.succeed(
      Identity,
      Identity.of({ machine: MachineId.make("alpha"), version: "0" }),
    ),
    layerOf({ settings: { checkouts } }),
    checkoutsLayer(checkouts).pipe(Layer.provide(layerAmbient)),
    Layer.mock(Sessions.Service, { list: () => listed }),
    Layer.succeed(
      Transfer,
      Transfer.of({
        upload: () => Effect.die("no move here"),
        download: () => Effect.die("no move here"),
        snapshot: (_session, copy) =>
          Effect.sync(() => {
            uploads.push(copy);

            return "kept" as const;
          }),
      }),
    ),
  ).pipe(
    Layer.provideMerge(BunServices.layer),
    Layer.provideMerge(layerConfig(home)),
    Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
    Layer.provideMerge(TestClock.layer()),
  );

  return Effect.runPromise(
    Effect.gen(function* () {
      const snapshotter = yield* make;

      return yield* body(snapshotter.pass);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );
};

const copied = () => {
  const [copy] = uploads;

  if (copy === undefined || !Predicate.hasProperty(copy, "sessions"))
    return undefined;

  return {
    directory: copy.sessions[0]?.directory,
    folders: copy.folders.map((folder) => [
      folder._tag,
      folder.directory,
      Predicate.isTagged(folder, "Git") ? folder.files : 0,
    ]),
  };
};

test("a scratch session is copied with the one GitHub checkout it wrote in, whatever it wrote elsewhere", async () => {
  const site = checkout("site");

  const { session, directory } = inScratch([
    `${site}/new.txt`,
    `${root}/loose/notes.md`,
    "report.md",
  ]);

  await withCopies(session.id, (pass) => pass);

  expect(directory).not.toBe(site);
  expect(copied()).toEqual({
    directory: site,
    folders: [["Git", site, 1]],
  });
});

test("a scratch session that wrote in no checkout, or in two, is copied where it is", async () => {
  const site = checkout("site");
  const other = checkout("other");

  for (const files of [
    [`${root}/loose/notes.md`],
    [`${site}/new.txt`, `${other}/new.txt`],
  ]) {
    uploads = [];

    const { session, directory } = inScratch(files);

    await withCopies(session.id, (pass) => pass);

    expect(copied()).toEqual({
      directory,
      folders: [["Plain", directory, 0]],
    });
  }
});

test("a session that hasn't changed isn't sent again, unless the server lost its copy", async () => {
  const site = checkout("site");

  const session = fake.seed({
    title: "Builder",
    directory: site,
    metadata: {},
  });

  fake.write(session.id, "user", "go");

  const sent = await withCopies(session.id, (pass) =>
    Effect.gen(function* () {
      const counts: Array<number> = [];

      const look = pass.pipe(
        Effect.andThen(Effect.sync(() => counts.push(uploads.length))),
      );

      /** A turn starting and ending, seen on both sides. */
      const turn = Effect.gen(function* () {
        session.busy = true;
        yield* pass;
        session.busy = false;
        yield* look;
      });

      yield* look;
      yield* look;
      yield* turn;

      writeFileSync(`${site}/new.txt`, "changed\n");
      yield* turn;

      // Still running, three minutes on, with nothing new and then something
      session.busy = true;
      yield* pass;
      yield* TestClock.adjust("3 minutes");
      yield* look;

      fake.write(session.id, "user", "more");
      session.busy = true;
      yield* TestClock.adjust("3 minutes");
      yield* look;

      session.busy = false;
      yield* look;

      forgotten = true;
      yield* look;

      return counts;
    }),
  );

  expect(sent).toEqual([1, 1, 1, 2, 2, 3, 3, 4]);
});
