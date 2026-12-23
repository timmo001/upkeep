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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { BunServices } from "@effect/platform-bun";
import { MachineId, SessionId } from "@upkeep/api/ids";
import { MoveId, Pack } from "@upkeep/api/moves/Schema";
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
import * as Transfer from "./Transfer.ts";

const move = Schema.decodeUnknownSync(MoveId);
const session = Schema.decodeUnknownSync(SessionId);
const machine = Schema.decodeUnknownSync(MachineId);

setDefaultTimeout(30_000);

let root = "";
let alpha = new FakeOpenCode("a");
let beta = new FakeOpenCode("b");

/** The server's keeping of each move's pack, as the JSON a worker uploads. */
let kept = new Map<string, string>();

beforeEach(() => {
  kept = new Map();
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

  return ManagedRuntime.make(
    moverLayer.pipe(
      Layer.provide(Transfer.layerMemory(kept)),
      Layer.provideMerge(base),
    ),
  );
};

const mover = (name: string, fake: FakeOpenCode) => {
  const runtime = on(name, fake);

  return {
    check: (input: Parameters<(typeof SessionMover)["Service"]["check"]>[0]) =>
      runtime.runPromise(Effect.flatMap(SessionMover, (it) => it.check(input))),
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

/** The pack the old machine uploaded, as the server holds it. */
const uploaded = (): Pack =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Pack))(kept.get("mv_one"));

const landed = (
  packed: { readonly sessions: ReadonlyArray<{ readonly id: SessionId }> },
  from = "alpha",
) => ({
  move: move("mv_one"),
  session: packed.sessions[0]?.id ?? session("none"),
  from: machine(from),
});

test("a session with its subagent and worker packs with its turn stopped and each folder read", async () => {
  const clone = checkout();
  const { top, child, worker } = seed(clone);

  const result = await mover("alpha", alpha).pack(request(top.id, [worker.id]));

  const packed = uploaded();

  expect(result.sessions.map((each) => String(each.id))).toEqual([
    top.id,
    child.id,
    worker.id,
  ]);
  expect(result.leftBehind).toEqual([]);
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

test("a pack that doesn't hold the session being moved is refused before anything lands", async () => {
  const clone = checkout();
  const { top, worker } = seed(clone);

  await mover("alpha", alpha).pack(request(top.id, [worker.id]));

  const packed = uploaded();

  const refused = await mover("beta", beta).unpackFails({
    ...landed(packed),
    session: session("ses_another"),
  });

  expect(refused.message).toContain("doesn't hold ses_another");
  expect(beta.sessions.size).toBe(0);
  expect(existsSync(`${root}/beta/worktrees`)).toBe(false);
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

test("a landing that died between the import and the handoff sends the handoff, once", async () => {
  const clone = checkout();
  const { top, worker } = seed(clone);
  const packed = await mover("alpha", alpha).pack(request(top.id, [worker.id]));
  const target = mover("beta", beta);

  await target.unpack(landed(packed));

  // The copies are there and stamped, but the handoffs never arrived
  for (const copy of beta.sessions.values())
    copy.messages = copy.messages.filter(
      (message) => !message.text?.includes("Upkeep move"),
    );

  beta.handoffs.length = 0;

  await target.unpack(landed(packed));
  await target.unpack(landed(packed));

  expect(beta.handoffs.map((each) => each.session)).toEqual([
    top.id,
    worker.id,
  ]);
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

test("untracked secrets stay on the old machine and are named; tracked ones and examples travel", async () => {
  const clone = checkout();
  const { top, worker } = seed(clone);

  mkdirSync(`${clone}/certs`);
  writeFileSync(`${clone}/.env`, "TOKEN=hunter2\n");
  writeFileSync(`${clone}/.env.local`, "TOKEN=hunter3\n");
  writeFileSync(`${clone}/.env.example`, "TOKEN=\n");
  writeFileSync(`${clone}/certs/id_ed25519`, "PRIVATE-KEY-BYTES\n");
  writeFileSync(`${clone}/tracked.pem`, "TRACKED-PEM\n");
  sh(clone, ["add", "-f", "tracked.pem"]);
  sh(clone, ["commit", "--quiet", "-m", "A tracked one"]);

  const result = await mover("alpha", alpha).pack(request(top.id, [worker.id]));

  expect(result.leftBehind).toEqual([".env", ".env.local", "certs/id_ed25519"]);
  expect(kept.get("mv_one")).not.toContain("hunter");

  const folder = uploaded().folders[0];

  const patch =
    folder?._tag === "Git"
      ? Buffer.from(folder.patch, "base64").toString()
      : "";

  expect(patch).toContain(".env.example");
  expect(patch).not.toContain("hunter");
  expect(patch).not.toContain("PRIVATE-KEY-BYTES");

  const landing = await mover("beta", beta).unpack(landed(result));
  const worktree = landing.sessions[0]?.directory ?? "";

  expect(readFileSync(`${worktree}/tracked.pem`, "utf8")).toBe("TRACKED-PEM\n");
  expect(readFileSync(`${worktree}/.env.example`, "utf8")).toBe("TOKEN=\n");
  expect(() => readFileSync(`${worktree}/.env`)).toThrow();
});

test("a subagent can't move on its own, and nothing is stopped for asking", async () => {
  const clone = checkout();
  const { top, child } = seed(clone);

  const checked = await mover("alpha", alpha).check({
    session: session(child.id),
    members: [],
  });

  expect(checked.refusal).toBe(
    "A subagent can't move on its own: send its parent",
  );

  const failure = await mover("alpha", alpha).packFails(request(child.id, []));

  expect(failure.message).toContain("A subagent can't move on its own");
  expect(alpha.trail.some((entry) => entry.startsWith("interrupt"))).toBe(
    false,
  );
  expect(top.busy).toBe(true);
  expect(kept.size).toBe(0);
});

test("more changes than a move carries are refused before the turn is stopped", async () => {
  const clone = checkout();
  const { top, worker } = seed(clone);

  writeFileSync(`${clone}/big.bin`, Buffer.alloc(65 * 1024 * 1024));

  const checked = await mover("alpha", alpha).check(
    request(top.id, [worker.id]),
  );

  expect(checked.refusal).toContain("MiB of changes");
  expect(checked.refusal).toContain("more than the 64 MiB a move takes");

  const failure = await mover("alpha", alpha).packFails(
    request(top.id, [worker.id]),
  );

  expect(failure.message).toContain("more than the 64 MiB a move takes");
  expect(alpha.trail.some((entry) => entry.startsWith("interrupt"))).toBe(
    false,
  );
  expect(top.busy).toBe(true);
  expect(kept.size).toBe(0);
});

test("a checkout whose submodule has changes of its own is refused by name, a clean one moves", async () => {
  const clone = checkout();
  const { top, worker } = seed(clone);
  const source = `${root}/sub-src`;

  mkdirSync(source);
  sh(source, ["init", "--quiet"]);
  writeFileSync(`${source}/a.txt`, "a\n");
  sh(source, ["add", "-A"]);
  sh(source, ["commit", "--quiet", "-m", "Init"]);
  sh(clone, [
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    "--quiet",
    source,
    "libs/sub",
  ]);
  sh(clone, ["commit", "--quiet", "-m", "Add the submodule"]);

  const target = mover("alpha", alpha);

  expect((await target.check(request(top.id, [worker.id]))).refusal).toBeNull();

  writeFileSync(`${clone}/libs/sub/a.txt`, "changed\n");

  const dirty = await target.check(request(top.id, [worker.id]));

  expect(dirty.refusal).toBe(
    "libs/sub has changes a move can't carry: commit and push them first",
  );

  sh(`${clone}/libs/sub`, ["checkout", "--quiet", "--", "a.txt"]);
  writeFileSync(`${clone}/libs/sub/b.txt`, "b\n");
  sh(`${clone}/libs/sub`, ["add", "-A"]);
  sh(`${clone}/libs/sub`, ["commit", "--quiet", "-m", "Local"]);

  const ahead = await target.check(request(top.id, [worker.id]));

  expect(ahead.refusal).toContain("libs/sub has changes a move can't carry");
  expect(top.busy).toBe(true);
});
