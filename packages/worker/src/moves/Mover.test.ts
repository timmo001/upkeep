/**
 * The mover over two machines' OpenCode, each an in-memory fake, and real git
 * with a bare origin on `file://`. A session with a subagent and a worker,
 * mid-turn in a checkout with an unpushed commit, a change and an untracked
 * file, is packed on one machine (its turn stopped, the folders read) and
 * landed on the other: parents imported before their subagents, each into a
 * fresh worktree with its changes, the Herdr marking made a plain one, and a
 * handoff for the sessions at the top, the one asked for resuming by itself.
 * A second landing makes nothing again, and one that can't finish leaves
 * neither a session nor a worktree.
 */
/* oxlint-disable timmo-effect/prefer-platform-services, anti-slop/no-unknown-returns -- the fixtures need synchronous real files and git, outside the code under test */
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { BunServices } from "@effect/platform-bun";
import { MachineId, SessionId } from "@upkeep/api/ids";
import { MoveId, type Pack } from "@upkeep/api/moves/Schema";
import {
  FakeOpenCode,
  layerClient,
  layerConfig,
  register,
} from "@upkeep/opencode-client/testing";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { TestClock } from "effect/testing";
import { layer as checkoutsLayer } from "../checkouts/Checkouts.ts";
import { layerAmbient } from "../checkouts/GitAuth.ts";
import { removeRoot, seedOrigin, sh, start } from "../checkouts/testing.ts";
import { layerOf } from "../runtime/Config.ts";
import { Identity } from "../runtime/Hello.ts";
import { SessionMover } from "../runtime/Ports.ts";
import { layer as moverLayer } from "./Mover.ts";

const move = Schema.decodeUnknownSync(MoveId);
const session = Schema.decodeUnknownSync(SessionId);
const machine = Schema.decodeUnknownSync(MachineId);

setDefaultTimeout(30_000);

let root = "";
let alpha = new FakeOpenCode("a");
let beta = new FakeOpenCode("b");

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/upkeep-moves-`);
  alpha = new FakeOpenCode("a");
  beta = new FakeOpenCode("b");
});

afterEach(() => removeRoot(root));

/** One machine's mover over its own OpenCode, mirrors and worktrees. */
const on = (name: string, fake: FakeOpenCode) => {
  const home = `${root}/${name}`;

  mkdirSync(home, { recursive: true });
  register(home);

  const checkouts = {
    mirrors: `${home}/mirrors`,
    worktrees: `${home}/worktrees`,
    remote: `file://${root}/origins/{repo}.git`,
    author: { name: "Upkeep", email: "upkeep@example.test" },
  };

  const base = Layer.mergeAll(
    layerClient(fake),
    Layer.succeed(
      Identity,
      Identity.of({ machine: machine(name), version: "0" }),
    ),
    layerOf({ settings: { checkouts } }),
    checkoutsLayer(checkouts).pipe(Layer.provide(layerAmbient)),
  ).pipe(
    Layer.provideMerge(BunServices.layer),
    Layer.provideMerge(layerConfig(home)),
    Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
    Layer.provideMerge(TestClock.layer()),
  );

  return ManagedRuntime.make(moverLayer.pipe(Layer.provideMerge(base)));
};

const mover = (name: string, fake: FakeOpenCode) => {
  const runtime = on(name, fake);

  return {
    pack: (input: Parameters<(typeof SessionMover)["Service"]["pack"]>[0]) =>
      runtime.runPromise(Effect.flatMap(SessionMover, (it) => it.pack(input))),
    packFails: (
      input: Parameters<(typeof SessionMover)["Service"]["pack"]>[0],
    ) =>
      runtime.runPromise(
        Effect.flatMap(SessionMover, (it) => it.pack(input)).pipe(Effect.flip),
      ),
    unpack: (
      input: Parameters<(typeof SessionMover)["Service"]["unpack"]>[0],
    ) =>
      runtime.runPromise(
        Effect.flatMap(SessionMover, (it) => it.unpack(input)),
      ),
    unpackFails: (
      input: Parameters<(typeof SessionMover)["Service"]["unpack"]>[0],
    ) =>
      runtime.runPromise(
        Effect.flatMap(SessionMover, (it) => it.unpack(input)).pipe(
          Effect.flip,
        ),
      ),
  };
};

/** A checkout of acme/site with an unpushed commit, a changed file and an untracked one. */
const checkout = () => {
  seedOrigin(root, "acme/site");

  const clone = `${root}/a/src`;

  sh(root, ["clone", "--quiet", `${root}/origins/acme/site.git`, clone]);
  writeFileSync(`${clone}/ahead.txt`, "ahead\n");
  sh(clone, ["add", "-A"]);
  sh(clone, ["commit", "--quiet", "-m", "Ahead"]);
  writeFileSync(`${clone}/README.md`, "# changed\n");
  writeFileSync(`${clone}/new.txt`, "new\n");
  sh(clone, [
    "remote",
    "set-url",
    "origin",
    "https://github.com/acme/site.git",
  ]);

  return clone;
};

/** The session at the top, one subagent under it and a worker in a folder of its own. */
const seed = (clone: string) => {
  const plain = `${root}/a/plain`;

  mkdirSync(plain, { recursive: true });

  const top = alpha.seed({
    title: "Builder",
    directory: clone,
    metadata: { upkeep: { key: "k1", role: "builder", runner: "herdr" } },
  });

  const child = alpha.seed({
    title: "Subagent",
    directory: clone,
    metadata: {},
    parentID: top.id,
  });

  const worker = alpha.seed({
    title: "Worker",
    directory: plain,
    metadata: { upkeep: { key: "k2", role: "builder", runner: "headless" } },
  });

  alpha.write(top.id, "user", "build it");
  alpha.write(top.id, "assistant", "on it");
  alpha.write(child.id, "assistant", "looked");
  top.busy = true;

  return { top, child, worker };
};

const request = (top: string, members: ReadonlyArray<string>) => ({
  move: move("mv_one"),
  session: session(top),
  members: members.map((id) => session(id)),
});

const landed = (packed: Pack, from = "alpha") => ({
  move: move("mv_one"),
  session: packed.sessions[0]?.id ?? session("none"),
  from: machine(from),
  pack: packed,
});

test("a session with its subagent and worker packs with its turn stopped and each folder read", async () => {
  const clone = checkout();
  const { top, child, worker } = seed(clone);

  const packed = await mover("alpha", alpha).pack(request(top.id, [worker.id]));

  expect(packed.sessions.map((each) => String(each.id))).toEqual([
    top.id,
    child.id,
    worker.id,
  ]);
  expect(packed.sessions.map((each) => each.running)).toEqual([
    true,
    false,
    false,
  ]);
  expect(
    packed.sessions.map((each) => each.parent?.toString() ?? null),
  ).toEqual([null, top.id, null]);
  expect(packed.folders.map((each) => each._tag)).toEqual(["Git", "Plain"]);
  expect(alpha.trail).toContain(`interrupt ${top.id}`);
  expect(top.busy).toBe(false);
  expect(alpha.sessions.get(top.id)?.archived).toBe(false);
});

test("a pack lands as plain sessions in a fresh worktree with its changes, and the top ones are handed off", async () => {
  const clone = checkout();
  const { top, child, worker } = seed(clone);
  const packed = await mover("alpha", alpha).pack(request(top.id, [worker.id]));

  const result = await mover("beta", beta).unpack(landed(packed));

  const worktree = result.sessions[0]?.directory ?? "";

  expect(result.sessions.map((each) => String(each.id))).toEqual([
    top.id,
    child.id,
    worker.id,
  ]);
  expect(worktree.startsWith(`${root}/beta/worktrees/`)).toBe(true);
  expect(sh(worktree, ["rev-parse", "HEAD"])).toBe(
    sh(clone, ["rev-parse", "HEAD"]),
  );
  expect(readFileSync(`${worktree}/README.md`, "utf8")).toBe("# changed\n");
  expect(readFileSync(`${worktree}/new.txt`, "utf8")).toBe("new\n");
  expect(readFileSync(`${worktree}/ahead.txt`, "utf8")).toBe("ahead\n");
  expect(result.sessions[1]?.directory).toBe(worktree);

  const imports = beta.trail.filter((entry) => entry.startsWith("import"));

  expect(imports).toEqual([
    `import ${top.id}`,
    `import ${child.id}`,
    `import ${worker.id}`,
  ]);

  const copy = beta.sessions.get(top.id);

  expect(copy?.directory).toBe(worktree);
  expect(JSON.stringify(copy?.metadata)).toContain('"runner":"headless"');
  expect(JSON.stringify(copy?.metadata)).toContain("mv_one");
  expect(copy?.messages.map((message) => message.text ?? "")).toContain(
    "build it",
  );

  expect(beta.handoffs.map((each) => [each.session, each.resume])).toEqual([
    [top.id, true],
    [worker.id, false],
  ]);
  expect(beta.handoffs[0]?.text).toContain("from Alpha to Beta");
  expect(beta.handoffs[0]?.text).toContain("stopping the turn it was in");
  expect(beta.handoffs[0]?.text).toContain("Worker");
  expect(beta.handoffs[0]?.text).toContain("1 unpushed commit");
  expect(alpha.sessions.get(top.id)?.archived).toBe(false);
});

test("landing a pack twice makes nothing again and gives the same folders", async () => {
  const clone = checkout();
  const { top, worker } = seed(clone);
  const packed = await mover("alpha", alpha).pack(request(top.id, [worker.id]));
  const target = mover("beta", beta);

  const first = await target.unpack(landed(packed));
  const imports = beta.count("POST api/experimental/:id/import");
  const again = await target.unpack(landed(packed));

  expect(again).toEqual(first);
  expect(beta.count("POST api/experimental/:id/import")).toBe(imports);
  expect(beta.handoffs).toHaveLength(2);
});

test("a landing that fails partway deletes what it imported and leaves no worktree", async () => {
  const clone = checkout();
  const { top, worker } = seed(clone);
  const packed = await mover("alpha", alpha).pack(request(top.id, [worker.id]));

  // The worker's id is already on the new machine, live and not from this move
  const there = alpha.sessions.get(worker.id);

  if (there !== undefined) beta.sessions.set(worker.id, { ...there });

  const failure = await mover("beta", beta).unpackFails(landed(packed));

  expect(failure.message).toContain("is already on beta and not archived");
  expect([...beta.sessions.keys()]).toEqual([worker.id]);
  expect(
    sh(`${root}/beta/mirrors/acme/site.git`, ["worktree", "list"]).split("\n"),
  ).toHaveLength(1);
});

test("an archived copy left on the new machine by an earlier move is replaced", async () => {
  const clone = checkout();
  const { top, worker } = seed(clone);
  const packed = await mover("alpha", alpha).pack(request(top.id, [worker.id]));

  const old = alpha.sessions.get(top.id);

  if (old !== undefined) beta.sessions.set(top.id, { ...old, archived: true });

  await mover("beta", beta).unpack(landed(packed));

  expect(beta.trail).toContain(`delete ${top.id}`);
  expect(beta.sessions.get(top.id)?.archived).toBe(false);
});

test("a session OpenCode doesn't have can't be packed", async () => {
  const failure = await mover("alpha", alpha).packFails(
    request("ses_missing", []),
  );

  expect(failure.message).toContain("isn't on this machine");
});
