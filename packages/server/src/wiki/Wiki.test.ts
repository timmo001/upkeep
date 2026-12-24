/**
 * The Wiki on its real `layerSql` over S1's `:memory:` store, with the real
 * Log, Held, Work, Coordinators, Automations and Infra, a real git checkout
 * whose remote is a bare repository, and a test clock: reindex, search and
 * briefs; a fix landing as one commit with a notice and an FYI to a relying
 * coordinator; a batch landing the oldest of the queued; a repeated key
 * making one proposal; an imported decision change writing no row and waiting
 * for the next batching; a failed push leaving the proposals queued and the
 * changes that wait batched at 10 entries, at 24 hours and at once when
 * urgent, then answered and landed only on the user's approval; and which
 * changes wait at all. Sessions' `wake` is a stand-in.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { Service as Automations } from "@upkeep/api/automations/Service";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import {
  AutomationId,
  CoordinatorId,
  SessionId,
  WikiPath,
} from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Work } from "@upkeep/api/work/Service";
import {
  LandingFailed,
  PageNotFound,
  ProposalInvalid,
  ProposalNotFound,
  stateSections,
} from "@upkeep/api/wiki/Schema";
import { SaveFailed } from "@upkeep/api/automations/Schema";
import type { NewProposal } from "@upkeep/api/wiki/Schema";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import {
  DateTime,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Ref,
  type Scope,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { AutomationHooks } from "../automations/Hooks.ts";
import { CoordinatorHooks } from "../coordinators/Hooks.ts";
import { definitionText } from "../automations/testing.ts";
import { layerSql } from "./Sql.ts";
import {
  allowPushes,
  checkoutHead,
  commitCount,
  dirty,
  Emitted,
  fetchElsewhereToo,
  git,
  type Options,
  lastMessage,
  layer,
  lintPushes,
  pushElsewhere,
  read,
  refusePushes,
  remoteHead,
  Repos,
  Woken,
  wikiCheckPushes,
} from "./testing.ts";

const coordinator = (id: string) => CoordinatorId.make(id);
const path = (value: string) => WikiPath.make(value);

const upkeepPage = [
  "---",
  "title: Upkeep",
  "---",
  "# Upkeep",
  "",
  "Upkeep keeps repositories current.",
  "",
  "## Decisions",
  "",
  "### Rebuild from scratch",
  "",
  "Kind: design decision, set by him on 2026-12-18",
  "Says: Rebuild it as one system.",
  "",
  "### Proposed idea",
  "",
  "Kind: design decision, proposed by an agent",
  "Says: Try a thing.",
  "",
  "### Bun",
  "",
  "Kind: fact",
  "Says: Runs on Bun 1.4.5.",
  "",
  "### Odd quirk",
  "",
  "Kind: quirk",
  "Says: Reloads every ten minutes.",
  "",
].join("\n");

const files: Options["files"] = {
  "repos/timmo001/upkeep.md": upkeepPage,
  "repos/timmo001/kestrel.md": "# Kestrel\n\nCameras and recordings.\n",
  "repos/nobody/lost.md": "# Lost\n\nOwned by no one yet.\n",
  "sources/bun.md":
    "---\ntitle: Bun\n---\n\nBun is a JavaScript runtime. Bun runs TypeScript.\n",
  "coordinators/upkeep.md": "# Upkeep coordinator\n\nStanding notes.\n",
  "interests.md": "# Interests\n\nThings he follows.\n",
};

/** Each test spawns many git processes, which a busy machine can slow past bun's 5 s. */
setDefaultTimeout(60_000);

/** The vault's own lint rules, with the comment and trailing commas its file has. */
const vaultRules = `// the vault's rules
{
  "ignores": [".mise/**"],
  "config": {
    "MD013": false,
    "MD024": false,
    "MD041": false,
  },
}
`;

/** The vault's own wiki check, as `bun checks/wiki.ts` runs it: a finding per page holding `<broken>`, as `<file>: <what>`. */
const vaultCheck = `const found = [];

for (const file of new Bun.Glob("**/*.md").scanSync())
  if ((await Bun.file(file).text()).includes("<broken>"))
    found.push(\`\${file}: broken page\`);

if (found.length > 0) {
  console.error(found.join("\\n"));
  process.exit(1);
}
`;

const runWith = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Scope.Scope | Layer.Success<ReturnType<typeof layer>>
  >,
  more: Readonly<Record<string, string>>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide(layer({ files: { ...files, ...more } })),
    ),
  );

/** Runs `effect` over the fixtures plus a stub page for each name. */
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Scope.Scope | Layer.Success<ReturnType<typeof layer>>
  >,
  more: ReadonlyArray<string> = [],
) =>
  runWith(
    effect,
    Object.fromEntries(
      more.map((name) => [`${name}.md`, `# ${name}\n\nA page.\n`]),
    ),
  );

/** A stub page whose `### Call` is the user's decision, so a change to it with none of their words waits. */
const decided = (name: string) =>
  `# ${name}\n\nA page.\n\n## Decisions\n\n### Call\n\nKind: design decision, set by the user\nSays: As it is.\n`;

/** Runs `effect` over the fixtures plus a `decided` page for each name. */
const runDecided = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Scope.Scope | Layer.Success<ReturnType<typeof layer>>
  >,
  names: ReadonlyArray<string>,
) =>
  runWith(
    effect,
    Object.fromEntries(names.map((name) => [`${name}.md`, decided(name)])),
  );

const said = { quote: "Do that", where: "chat, 22 December 2026" };

/** Waits in real time, since the test clock only moves when told to. */
const realMillis = (millis: number) =>
  Effect.promise(() => new Promise((resolve) => setTimeout(resolve, millis)));

/** Reads until `done`, giving background fibers real time to run in between. */
const until = <A, E, R>(
  check: Effect.Effect<A, E, R>,
  done: (value: A) => boolean,
) =>
  Effect.gen(function* () {
    let last = yield* check;

    for (let attempt = 0; attempt < 200 && !done(last); attempt++) {
      yield* realMillis(25);
      last = yield* check;
    }

    return last;
  });

const proposal = (
  fields: Partial<NewProposal> & Pick<NewProposal, "path" | "kind" | "text">,
  by = "machines",
): NewProposal => ({
  why: "it changed",
  by: { coordinator: coordinator(by) },
  ...fields,
});

/** A new page's text: the front matter every page has, then its body (the title is the front matter's, which the lint counts as the page's one H1). */
const newPage = (title: string, body = `About ${title}.`) =>
  `---\ntitle: ${title}\n---\n\n${body}\n`;

const wikiTexts = Effect.gen(function* () {
  const log = yield* Log;
  const page = yield* log.read({ kinds: ["wiki"], limit: 200 });

  return page.entries.map((entry) => entry.text);
});

test("reindex reads every page, search finds by words and remit, and the brief carries only his decisions and fresh facts", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;

      const index = yield* wiki.index();

      expect(index.map((entry) => String(entry.path))).toEqual([
        "README",
        "coordinators/upkeep",
        "interests",
        "repos/nobody/lost",
        "repos/timmo001/kestrel",
        "repos/timmo001/upkeep",
        "sources/bun",
      ]);

      const upkeep = index.find(
        (entry) => entry.path === "repos/timmo001/upkeep",
      );

      expect(upkeep).toMatchObject({
        title: "Upkeep",
        kind: "repo",
        summary: "Upkeep keeps repositories current.",
        coordinators: ["upkeep"],
      });
      expect(upkeep?.verifiedAt).toBeUndefined();
      expect(
        Object.fromEntries(index.map((entry) => [entry.path, entry.kind])),
      ).toMatchObject({
        "coordinators/upkeep": "coordinator",
        interests: "interests",
        "sources/bun": "source",
        README: "note",
      });
      expect(
        index
          .find((entry) => entry.path === "repos/nobody/lost")
          ?.coordinators.map(String),
      ).toEqual(["general"]);

      const found = yield* wiki.page({ path: path("repos/timmo001/upkeep") });

      expect(found.decisions.map((d) => [d.heading, d.his])).toEqual([
        ["Rebuild from scratch", true],
        ["Proposed idea", false],
      ]);

      expect(
        yield* Effect.flip(wiki.page({ path: path("nope") })),
      ).toBeInstanceOf(PageNotFound);

      const hits = yield* wiki.search({ text: "Bun", limit: 10 });

      expect(hits.map((entry) => String(entry.path)).toSorted()).toEqual([
        "repos/timmo001/upkeep",
        "sources/bun",
      ]);
      expect(
        (yield* wiki.search({
          text: "Bun",
          coordinator: coordinator("upkeep"),
          limit: 10,
        })).map((entry) => String(entry.path)),
      ).toEqual(["repos/timmo001/upkeep"]);
      expect(yield* wiki.search({ text: "Bun", limit: 0 })).toHaveLength(1);
      expect(yield* wiki.search({ text: '"" *', limit: 5 })).toEqual([]);

      const own = yield* wiki.brief({ coordinator: coordinator("upkeep") });

      const ofUpkeep = own.pages.find(
        (p) => p.path === "repos/timmo001/upkeep",
      );

      expect(own.pages.map((p) => String(p.path))).toEqual([
        "coordinators/upkeep",
        "repos/timmo001/upkeep",
      ]);
      expect(ofUpkeep?.decisions.map((d) => d.heading)).toEqual([
        "Rebuild from scratch",
      ]);
      expect(ofUpkeep?.facts).toBe("");

      yield* wiki.stamp({
        path: path("repos/timmo001/upkeep"),
        by: coordinator("upkeep"),
      });

      const fresh = yield* wiki.brief({ coordinator: coordinator("upkeep") });

      expect(
        fresh.pages.find((p) => p.path === "repos/timmo001/upkeep")?.facts,
      ).toBe("Bun: Runs on Bun 1.4.5.\nOdd quirk: Reloads every ten minutes.");

      yield* TestClock.adjust("31 days");

      expect(
        (yield* wiki.brief({ coordinator: coordinator("upkeep") })).pages.find(
          (p) => p.path === "repos/timmo001/upkeep",
        )?.facts,
      ).toBe("");

      yield* wiki.rely({
        coordinator: coordinator("kestrel"),
        path: path("sources/bun"),
      });
      yield* wiki.rely({
        coordinator: coordinator("kestrel"),
        path: path("sources/bun"),
      });

      expect(
        (yield* wiki.brief({ coordinator: coordinator("kestrel") })).pages.map(
          (p) => String(p.path),
        ),
      ).toEqual(["repos/timmo001/kestrel", "sources/bun"]);

      expect(
        yield* Effect.flip(
          wiki.rely({
            coordinator: coordinator("kestrel"),
            path: path("nope"),
          }),
        ),
      ).toBeInstanceOf(PageNotFound);
      expect(
        yield* Effect.flip(
          wiki.stamp({ path: path("nope"), by: coordinator("kestrel") }),
        ),
      ).toBeInstanceOf(PageNotFound);
    }),
  );
});

test("a fix lands as one commit with a notice, and an FYI goes to a relying coordinator", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const coordinators = yield* Coordinators;
      const before = yield* commitCount;
      const upkeep = path("repos/timmo001/upkeep");

      yield* wiki.rely({ coordinator: coordinator("kestrel"), path: upkeep });

      const made = yield* wiki.propose(
        proposal({
          path: upkeep,
          kind: "fix",
          heading: "Bun",
          text: "Kind: fact\nSays: Runs on Bun 1.5.0.",
        }),
      );

      expect(made.state).toBe("queued");
      expect((yield* wiki.proposals()).map((p) => p.id)).toEqual([made.id]);

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => [p.id, p.state])).toEqual([
        [made.id, "landed"],
      ]);
      expect(landed.commit).toBe(yield* checkoutHead);
      expect(landed.commit).toBe(yield* remoteHead);
      expect(yield* commitCount).toBe(before + 1);
      expect(yield* lastMessage).toBe("Land 1 wiki changes");
      expect(yield* dirty).toBe("");

      const text = (yield* read("repos/timmo001/upkeep.md")) ?? "";

      expect(text).toContain(
        "### Bun\n\nKind: fact\nSays: Runs on Bun 1.5.0.\n\n### Odd quirk",
      );
      expect(text).not.toContain("1.4.5");
      expect(text.split("### Bun")).toHaveLength(2);

      const [notice] = landed.notices;

      expect(notice?.summary).toBe(
        "Bun now: Kind: fact Says: Runs on Bun 1.5.0.",
      );
      expect([...(notice?.coordinators ?? [])].map(String).toSorted()).toEqual([
        "kestrel",
        "upkeep",
      ]);

      expect(
        (yield* wiki.notices({ coordinator: coordinator("kestrel") })).map(
          (n) => n.summary,
        ),
      ).toEqual([notice?.summary ?? ""]);
      expect(
        yield* wiki.notices({ coordinator: coordinator("machines") }),
      ).toEqual([]);

      const messages = yield* coordinators.messages({
        coordinator: coordinator("kestrel"),
      });

      expect(
        messages.map((m) => [
          m.kind,
          String(m.from),
          String(m.to),
          (m.wiki ?? []).map(String),
        ]),
      ).toEqual([["fyi", "machines", "kestrel", [String(upkeep)]]]);
      expect((yield* wiki.page({ path: upkeep })).markdown).toContain(
        "Runs on Bun 1.5.0.",
      );
      expect((yield* wikiTexts).some((line) => line.includes("(commit "))).toBe(
        true,
      );
      expect(yield* wiki.proposals()).toEqual([]);
      expect((yield* wiki.land({})).proposals).toEqual([]);
      expect(yield* commitCount).toBe(before + 1);

      yield* wiki.propose(
        proposal({
          path: upkeep,
          kind: "fix",
          heading: "Bun",
          text: "Kind: fact\nSays: Runs on Bun 1.5.0.",
        }),
      );

      const again = yield* wiki.land({});

      expect(again.proposals).toHaveLength(1);
      expect(again.commit).toBeUndefined();
      expect(yield* commitCount).toBe(before + 1);
    }),
  );
});

test("land with a batch of 2 takes the oldest two of five queued", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const before = yield* commitCount;
      const ids: Array<string> = [];

      for (let index = 0; index < 5; index++) {
        ids.push(
          (yield* wiki.propose(
            proposal({
              path: path(`notes/page-${index}`),
              kind: "new-page",
              text: newPage(`Page ${index}`),
            }),
          )).id,
        );
        yield* TestClock.adjust("1 minute");
      }

      const landed = yield* wiki.land({ batch: 2 });

      expect(landed.proposals.map((p) => p.id)).toEqual(ids.slice(0, 2));
      expect((yield* wiki.proposals()).map((p) => p.id)).toEqual(ids.slice(2));
      expect(yield* commitCount).toBe(before + 1);
      expect(yield* lastMessage).toBe("Land 2 wiki changes");
      expect(yield* read("notes/page-0.md")).toBe(newPage("Page 0"));
      expect(yield* read("notes/page-2.md")).toBeUndefined();

      const named = yield* wiki.land({ proposals: [ids[4] ?? "", "unknown"] });

      expect(named.proposals.map((p) => p.id)).toEqual([ids[4] ?? ""]);
      expect((yield* wiki.proposals()).map((p) => p.id)).toEqual(
        ids.slice(2, 4),
      );
      expect(
        (yield* wiki.index()).map((entry) => String(entry.path)),
      ).toContain("notes/page-4");
    }),
  );
});

test("a repeated propose key makes one proposal", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;

      const make = (why: string) =>
        wiki.propose(
          proposal({
            key: "run:1:wiki",
            path: path("notes/keyed"),
            kind: "new-page",
            text: newPage("Keyed"),
            why,
          }),
        );

      const first = yield* make("first");
      const second = yield* make("second");

      expect(second).toEqual(first);
      expect(yield* wiki.proposals()).toHaveLength(1);
      expect(
        (yield* wikiTexts).filter((line) =>
          line.startsWith("Proposed new-page"),
        ),
      ).toHaveLength(1);
    }),
  );
});

test("an imported change that would overturn a decision writes no row, and is held at the next batching", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;

      const made = yield* wiki.propose(
        proposal({
          key: "import/notes/1",
          path: path("repos/timmo001/upkeep"),
          kind: "decision",
          heading: "Rebuild from scratch",
          text: "Decision from before the switch",
          at: DateTime.subtract(yield* DateTime.now, { days: 3 }),
        }),
      );

      expect(made.state).toBe("held");
      expect(made.held).toBeUndefined();
      expect(made.text).toBe("Decision from before the switch");
      expect(
        (yield* wikiTexts).filter((line) => line.startsWith("Proposed")),
      ).toEqual([]);

      yield* TestClock.adjust("1 hour");

      const [batched] = yield* until(
        wiki.proposals(),
        (all) => all[0]?.held !== undefined,
      );

      const [item] = yield* held.list({
        kinds: ["wiki-change"],
        states: ["open"],
        area: "all",
      });

      expect(batched?.held).toBe(item?.id);
      expect(item?.title).toBe("1 wiki change to your decisions");
    }),
  );
});

test("a failed push leaves the proposals queued and the checkout clean, and the next land works", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const head = yield* checkoutHead;

      yield* refusePushes;

      yield* wiki.propose(
        proposal({
          path: path("notes/fresh"),
          kind: "new-page",
          text: newPage("Fresh"),
        }),
      );
      yield* wiki.propose(
        proposal({
          path: path("repos/timmo001/upkeep"),
          kind: "fix",
          heading: "Bun",
          text: "Kind: fact\nSays: Changed.",
        }),
      );

      const failed = yield* Effect.flip(wiki.land({}));

      expect(failed).toBeInstanceOf(LandingFailed);
      expect(failed.message).toMatch(/refused|remote rejected/);
      expect(yield* checkoutHead).toBe(head);
      expect(yield* dirty).toBe("");
      expect(yield* read("notes/fresh.md")).toBeUndefined();
      expect(
        (yield* read("repos/timmo001/upkeep.md"))?.includes("Changed."),
      ).toBe(false);
      expect((yield* wiki.proposals()).map((p) => p.state)).toEqual([
        "queued",
        "queued",
      ]);
      expect(
        (yield* wikiTexts).some((line) =>
          line.startsWith(
            "Landing 2 wiki changes failed: 0 landed, 0 set aside, 2 failed:",
          ),
        ),
      ).toBe(true);

      yield* allowPushes;

      const landed = yield* wiki.land({});

      expect(landed.proposals).toHaveLength(2);
      expect(yield* remoteHead).toBe(yield* checkoutHead);
      expect(yield* read("notes/fresh.md")).toBe(newPage("Fresh"));
    }),
  );
});

test("one landing takes each entry once: the later proposals wait and land on the page as the earlier left it", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const before = yield* commitCount;
      const kestrel = path("repos/timmo001/kestrel");
      const interests = path("interests");

      const make = Effect.fnUntraced(function* (
        at: WikiPath,
        text: string,
        heading?: string,
      ) {
        const made = yield* wiki.propose(
          proposal(
            heading === undefined
              ? { path: at, kind: "fix", text }
              : { path: at, kind: "fix", text, heading },
          ),
        );

        yield* TestClock.adjust("1 minute");

        return made.id;
      });

      const first = yield* make(kestrel, "- first", "Standing notes");
      const second = yield* make(kestrel, "- second", "### Standing notes");
      const whole = yield* make(interests, "Things he follows, rewritten.");
      const entry = yield* make(interests, "- an entry", "Extra");

      const one = yield* wiki.land({});

      expect(one.proposals.map((p) => p.id)).toEqual([first, whole]);
      expect(yield* commitCount).toBe(before + 1);
      expect((yield* wiki.proposals()).map((p) => p.id)).toEqual([
        second,
        entry,
      ]);
      expect(yield* read("repos/timmo001/kestrel.md")).toContain("- first");
      expect(yield* read("repos/timmo001/kestrel.md")).not.toContain(
        "- second",
      );
      expect(yield* read("interests.md")).not.toContain("### Extra");

      const two = yield* wiki.land({});

      // Both of kestrel's proposals read the page without the entry; the first
      // put it there, so the second would overwrite what its proposer never
      // read: it's set aside with the entry as it is now, and the rest land
      expect(two.proposals.map((p) => p.id)).toEqual([entry]);
      expect(yield* commitCount).toBe(before + 2);
      expect(yield* wiki.proposals()).toEqual([]);

      const kestrelPage = (yield* read("repos/timmo001/kestrel.md")) ?? "";

      expect(kestrelPage).toContain("### Standing notes\n\n- first\n");
      expect(kestrelPage).not.toContain("- second");
      expect(kestrelPage.split("### Standing notes")).toHaveLength(2);
      expect(yield* read("interests.md")).toBe(
        "# Interests\n\nThings he follows, rewritten.\n\n### Extra\n\n- an entry\n",
      );

      const held = yield* Held;

      const [conflict] = yield* held.list({
        kinds: ["failure"],
        states: ["open"],
        area: "all",
      });

      expect(conflict?.title).toBe(
        "A wiki change to repos/timmo001/kestrel Standing notes conflicts with the page",
      );
      expect(conflict?.summary).toContain("- first");
      expect(conflict?.summary).toContain("- second");
    }),
  );
});

test("a proposal the wiki can't take is refused with its reason and makes no row, and an import is escaped instead", async () => {
  await runWith(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const upkeep = path("repos/timmo001/upkeep");

      const refuse = (change: Parameters<typeof proposal>[0]) =>
        Effect.flip(wiki.propose(proposal(change)));

      const reasons = (error: PageNotFound | ProposalInvalid) =>
        error instanceof ProposalInvalid ? error.findings.join("\n") : "";

      const missing = yield* refuse({
        path: path("notes/missing"),
        kind: "fix",
        heading: "Notes",
        text: "- a fix for a page that isn't there",
      });

      expect(missing).toBeInstanceOf(PageNotFound);

      const tag = yield* refuse({
        path: upkeep,
        kind: "fix",
        heading: "Bun",
        text: "Kind: fact\nSays: Use <repo> to pick it.",
      });

      expect(tag).toBeInstanceOf(ProposalInvalid);
      expect(reasons(tag)).toContain("MD033");
      expect(reasons(tag)).toContain("repo");

      const url = yield* refuse({
        path: upkeep,
        kind: "fix",
        heading: "Bun",
        text: "Kind: fact\nSays: See https://example.dev/bun for it.",
      });

      expect(reasons(url)).toContain("MD034");

      const cut = yield* refuse({
        path: upkeep,
        kind: "fix",
        heading: "Bun",
        text: "Typ",
      });

      expect(reasons(cut)).toContain("cut off");

      const bare = yield* refuse({
        path: path("notes/bare"),
        kind: "new-page",
        text: "# Bare\n\nNo front matter here.\n",
      });

      expect(reasons(bare)).toContain("front matter");
      expect(yield* wiki.proposals()).toEqual([]);

      const imported = yield* wiki.propose(
        proposal({
          key: "import/escaped",
          path: upkeep,
          kind: "fix",
          heading: "Bun",
          text: "Kind: fact\nSays: Use <repo> from https://example.dev/x here.",
          at: DateTime.subtract(yield* DateTime.now, { days: 3 }),
        }),
      );

      expect(imported.text).toBe(
        "Kind: fact\nSays: Use `<repo>` from <https://example.dev/x> here.",
      );

      const fresh = yield* wiki.propose(
        proposal({
          path: path("notes/valid"),
          kind: "new-page",
          text: newPage("Valid", "A page with words."),
        }),
      );

      expect(fresh.state).toBe("queued");
      expect(
        (yield* wiki.land({ proposals: [fresh.id] })).proposals,
      ).toHaveLength(1);
      expect(yield* read("notes/valid.md")).toBe(
        newPage("Valid", "A page with words."),
      );
    }),
    { ".markdownlint-cli2.jsonc": vaultRules },
  );
});

test("a new ### entry lands at the end of its ## section, with the rest of the page as it was", async () => {
  const sections = [
    "---",
    "title: Sections",
    "---",
    "",
    "# Sections",
    "",
    "## One",
    "",
    "### A",
    "",
    "First entry.",
    "",
    "## Two",
    "",
    "### B",
    "",
    "Second entry.",
    "",
  ].join("\n");

  await runWith(
    Effect.gen(function* () {
      const wiki = yield* Wiki;

      const made = yield* wiki.propose(
        proposal({
          path: path("notes/sections"),
          kind: "fix",
          heading: "C",
          section: "One",
          text: "Third entry, in section one.",
        }),
      );

      expect(
        (yield* wiki.land({ proposals: [made.id] })).proposals,
      ).toHaveLength(1);
      expect(yield* read("notes/sections.md")).toBe(
        sections.replace(
          "\n## Two",
          "\n### C\n\nThird entry, in section one.\n\n## Two",
        ),
      );
    }),
    { "notes/sections.md": sections },
  );
});

test("one proposal of a batch is approved on its own while its item is open: it queues at once, lands on the next filing, and the item closes with the last", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;
      const emitted = yield* Emitted;

      const make = (name: string) =>
        wiki.propose(
          proposal({
            path: path(`notes/${name}`),
            kind: "decision",
            heading: "Call",
            text: `Decision for ${name}.`,
          }),
        );

      const [one, two, three] = [
        yield* make("one"),
        yield* make("two"),
        yield* make("three"),
      ];

      expect(
        (yield* Effect.flip(wiki.approve({ proposal: one.id })))._tag,
      ).toBe("NotApproved");

      yield* TestClock.adjust("24 hours");

      const batched = yield* until(wiki.proposals(), (all) =>
        all.every((p) => p.held !== undefined),
      );

      const heldId = batched[0]?.held;

      if (heldId === undefined) return;

      expect(new Set(batched.map((p) => p.held)).size).toBe(1);
      expect(yield* Ref.get(emitted)).toEqual([]);

      const approved = yield* wiki.approve({ proposal: one.id });

      expect(approved.state).toBe("queued");
      expect(approved.held).toBe(heldId);
      expect(yield* Ref.get(emitted)).toEqual([{ event: "wiki.proposed" }]);
      expect(
        (yield* wikiTexts).some((line) =>
          line.startsWith("Approved decision to notes/one"),
        ),
      ).toBe(true);
      expect((yield* held.get({ held: heldId })).state).toBe("open");

      // The next filing takes it, without the item being answered
      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => p.id)).toEqual([one.id]);
      expect(yield* read("notes/one.md")).toContain("Decision for one.");
      expect(yield* read("notes/two.md")).not.toContain("Decision for two.");
      expect((yield* held.get({ held: heldId })).state).toBe("open");

      yield* wiki.reject({ proposal: two.id });

      expect((yield* held.get({ held: heldId })).state).toBe("open");

      yield* wiki.approve({ proposal: three.id });

      expect((yield* held.get({ held: heldId })).state).toBe("withdrawn");
      expect((yield* wiki.land({})).proposals.map((p) => p.id)).toEqual([
        three.id,
      ]);
      expect(yield* wiki.proposals()).toEqual([]);
      expect(
        (yield* Effect.flip(wiki.approve({ proposal: two.id })))._tag,
      ).toBe("NotApproved");
    }),
    ["notes/one", "notes/two", "notes/three"],
  );
});

test("a check refusing one row sets that row aside with a held failure, and the rest land one by one", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;
      const before = yield* commitCount;

      yield* lintPushes();

      const make = (at: string, heading: string, text: string) =>
        wiki.propose(proposal({ path: path(at), kind: "fix", heading, text }));

      const good = yield* make("repos/timmo001/kestrel", "Notes", "- fine");

      const bad = yield* make(
        "repos/timmo001/upkeep",
        "### Bun",
        `Kind: fact\nSays: Use <bad> here, in a sentence long enough that a hundred-character excerpt would have cut it short before this: ${"and on ".repeat(20)}the end.`,
      );

      const also = yield* make("sources/bun", "Extra", "- also fine");

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => p.id)).toEqual([good.id, also.id]);
      expect(landed.commit).toBe(yield* checkoutHead);
      expect(yield* commitCount).toBe(before + 2);
      expect(yield* remoteHead).toBe(yield* checkoutHead);
      expect(yield* dirty).toBe("");
      expect(yield* read("repos/timmo001/kestrel.md")).toContain("- fine");
      expect(yield* read("sources/bun.md")).toContain("- also fine");
      expect(yield* read("repos/timmo001/upkeep.md")).not.toContain("<bad>");
      expect(yield* wiki.proposals()).toEqual([]);
      expect((yield* wiki.reject({ proposal: bad.id })).state).toBe("rejected");

      const failures = yield* held.list({
        kinds: ["failure"],
        states: ["open"],
        area: "all",
      });

      expect(failures).toHaveLength(1);
      expect(failures[0]?.coordinator).toBe(coordinator("machines"));
      expect(failures[0]?.title).toBe(
        "A wiki change to repos/timmo001/upkeep Bun was set aside",
      );

      // What its proposer needs to fix it and propose again: all of it
      expect(failures[0]?.summary).toContain(bad.id);
      expect(failures[0]?.summary).toContain("fix");
      expect(failures[0]?.summary).toContain("machines");
      expect(failures[0]?.summary).toContain("it changed");
      expect(failures[0]?.summary).toContain(bad.text);
      expect(failures[0]?.summary).toContain("MD033");
      expect(failures[0]?.summary).toContain("repos/timmo001/upkeep.md:");
      expect(failures[0]?.summary).not.toContain("hk:");
      expect(failures[0]?.summary).not.toContain("Summary: 1 issue");

      const texts = yield* wikiTexts;

      expect(
        texts.some(
          (line) =>
            line.startsWith("Set aside fix to repos/timmo001/upkeep Bun:") &&
            line.includes("MD033"),
        ),
      ).toBe(true);
      expect((yield* wiki.land({})).proposals).toEqual([]);
    }),
  );
});

test("a check refusing every row over another file sets nothing aside: the landing fails and the rows stay queued", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;

      yield* pushElsewhere("notes/broken.md", "# Broken\n\nUse <bad> here.\n");
      yield* lintPushes();

      const make = (at: string, heading: string, text: string) =>
        wiki.propose(proposal({ path: path(at), kind: "fix", heading, text }));

      const ids = [
        (yield* make("repos/timmo001/kestrel", "Notes", "- fine")).id,
        (yield* make("sources/bun", "Extra", "- also fine")).id,
      ];

      const failed = yield* Effect.flip(wiki.land({}));

      expect(failed).toBeInstanceOf(LandingFailed);
      expect(failed.message).toContain("notes/broken.md:");
      expect(failed.message).not.toContain("hk:");
      expect((yield* wiki.proposals()).map((p) => [p.id, p.state])).toEqual(
        ids.map((id) => [id, "queued"]),
      );
      expect(
        yield* held.list({ kinds: ["failure"], states: ["open"], area: "all" }),
      ).toEqual([]);
      // The pull stays, with nothing of the landing's on top
      expect(yield* checkoutHead).toBe(yield* remoteHead);
      expect(yield* dirty).toBe("");
    }),
  );
});

test("a failure that isn't a row's sets nothing aside: the landing fails and every row stays queued", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;
      const head = yield* checkoutHead;

      yield* lintPushes();
      yield* refusePushes;

      const make = (at: string, heading: string, text: string) =>
        wiki.propose(proposal({ path: path(at), kind: "fix", heading, text }));

      const ids = [
        (yield* make("repos/timmo001/kestrel", "Notes", "- fine")).id,
        (yield* make(
          "repos/timmo001/upkeep",
          "Bun",
          "Kind: fact\nSays: <bad>.",
        )).id,
        (yield* make("sources/bun", "Extra", "- also fine")).id,
      ];

      const failed = yield* Effect.flip(wiki.land({}));

      expect(failed).toBeInstanceOf(LandingFailed);
      expect(failed.message).toMatch(/refused|remote rejected/);
      expect((yield* wiki.proposals()).map((p) => [p.id, p.state])).toEqual(
        ids.map((id) => [id, "queued"]),
      );
      expect(
        yield* held.list({ kinds: ["failure"], states: ["open"], area: "all" }),
      ).toEqual([]);
      expect(yield* checkoutHead).toBe(head);
      expect(yield* dirty).toBe("");
    }),
  );
});

test("a broken page of the same name elsewhere isn't the row's: the clean row stays queued and nothing is set aside", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;

      yield* pushElsewhere(
        "notes/interests.md",
        "# Interests\n\nUse <bad> here.\n",
      );
      yield* lintPushes();

      const clean = yield* wiki.propose(
        proposal({
          path: path("interests"),
          kind: "fix",
          heading: "Extra",
          text: "- totally valid",
        }),
      );

      const failed = yield* Effect.flip(wiki.land({}));

      expect(failed).toBeInstanceOf(LandingFailed);
      expect(failed.message).toContain("notes/interests.md:");
      expect((yield* wiki.proposals()).map((p) => [p.id, p.state])).toEqual([
        [clean.id, "queued"],
      ]);
      expect(
        yield* held.list({ kinds: ["failure"], states: ["open"], area: "all" }),
      ).toEqual([]);
      expect(yield* checkoutHead).toBe(yield* remoteHead);
      expect(yield* dirty).toBe("");

      yield* pushElsewhere("notes/interests.md", "# Interests\n\nFine.\n");

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => p.id)).toEqual([clean.id]);
      expect(yield* read("interests.md")).toContain("- totally valid");
    }),
  );
});

test("a page that already fails the checks doesn't reject clean rows to it, only rows that add a finding", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;

      yield* pushElsewhere(
        "repos/timmo001/kestrel.md",
        [
          "# Kestrel",
          "",
          "Cameras and recordings.",
          "",
          "### Notes",
          "",
          "- old",
          "",
          "### Later",
          "",
          "Use <bad> here.",
          "",
        ].join("\n"),
      );
      yield* lintPushes();

      // The pull brings the page in, so the proposals below read it as it is
      yield* TestClock.adjust("30 minutes");
      yield* until(
        wiki.page({ path: path("repos/timmo001/kestrel") }),
        (found) => found.markdown.includes("- old"),
      );

      const make = (at: string, heading: string, text: string) =>
        wiki.propose(proposal({ path: path(at), kind: "fix", heading, text }));

      const states = Effect.map(wiki.proposals(), (all) =>
        all.map((p) => [p.id, p.state]),
      );

      const open = held.list({
        kinds: ["failure"],
        states: ["open"],
        area: "all",
      });

      // The clean row lengthens its entry, so the page's old finding moves down a few lines
      const clean = yield* make(
        "repos/timmo001/kestrel",
        "Notes",
        "- one\n- two\n- three",
      );

      const head = yield* checkoutHead;
      const failed = yield* Effect.flip(wiki.land({}));

      expect(failed).toBeInstanceOf(LandingFailed);
      expect(failed.message).toContain("repos/timmo001/kestrel.md:");
      expect(failed.message).toContain("fails the wiki's checks without this");
      expect(yield* states).toEqual([[clean.id, "queued"]]);
      expect(yield* open).toEqual([]);
      expect(yield* checkoutHead).toBe(head);
      expect(yield* dirty).toBe("");
      expect(yield* read("repos/timmo001/kestrel.upkeep-probe.md")).toBe(
        undefined,
      );

      // The checks only look at what a push changes, as hk does: the page's row fails the landing, and the row behind it on another page still lands
      yield* wiki.reject({ proposal: clean.id });
      yield* lintPushes("pushed");

      const again = yield* make(
        "repos/timmo001/kestrel",
        "Notes",
        "- one entry",
      );

      yield* make("sources/bun", "Extra", "- also fine");

      const partial = yield* Effect.flip(wiki.land({}));

      expect(partial).toBeInstanceOf(LandingFailed);
      expect(yield* remoteHead).toBe(yield* checkoutHead);
      expect(yield* dirty).toBe("");
      expect(yield* states).toEqual([[again.id, "queued"]]);
      expect(yield* read("sources/bun.md")).toContain("- also fine");
      expect(
        (yield* wikiTexts).some(
          (line) =>
            line.startsWith("Landing 2 wiki changes failed:") &&
            line.includes("1 landed, 0 set aside, 1 failed"),
        ),
      ).toBe(true);

      // A row that adds a finding of its own is set aside, whatever the page had
      yield* wiki.reject({ proposal: again.id });

      const worse = yield* make(
        "repos/timmo001/kestrel",
        "Notes",
        "- one <bad> two",
      );

      expect((yield* wiki.land({})).proposals).toEqual([]);
      expect(yield* states).toEqual([]);
      expect(yield* dirty).toBe("");

      const failures = yield* open;

      expect(failures).toHaveLength(1);
      expect(failures[0]?.summary).toContain(worse.id);
      expect(failures[0]?.summary).toContain("- one <bad> two");
      expect(failures[0]?.summary).toContain("MD033");
    }),
  );
});

test("a row whose own page fails the wiki check is set aside like a lint failure, and the rest land", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;
      const before = yield* commitCount;

      yield* wikiCheckPushes;

      const make = (at: string, heading: string, text: string) =>
        wiki.propose(proposal({ path: path(at), kind: "fix", heading, text }));

      const good = yield* make("repos/timmo001/kestrel", "Notes", "- fine");
      const bad = yield* make("sources/bun", "Extra", "- <nofront> here");

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => p.id)).toEqual([good.id]);
      expect(yield* commitCount).toBe(before + 1);
      expect(yield* dirty).toBe("");
      expect(yield* read("sources/bun.md")).not.toContain("<nofront>");
      expect(yield* read("sources/bun.upkeep-probe.md")).toBe(undefined);
      expect(yield* wiki.proposals()).toEqual([]);

      const failures = yield* held.list({
        kinds: ["failure"],
        states: ["open"],
        area: "all",
      });

      expect(failures).toHaveLength(1);
      expect(failures[0]?.title).toBe(
        "A wiki change to sources/bun Extra was set aside",
      );
      expect(failures[0]?.summary).toContain(bad.id);
      expect(failures[0]?.summary).toContain("sources/bun.md: no frontmatter");
      expect(failures[0]?.summary).toContain("- <nofront> here");
      expect(
        (yield* wikiTexts).some((line) =>
          line.startsWith("Set aside fix to sources/bun Extra:"),
        ),
      ).toBe(true);
    }),
  );
});

test("the vault's own check refuses a row that brings a finding to its page: it's set aside, and the rest land", async () => {
  await runWith(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;
      const before = yield* commitCount;

      const make = (at: string, heading: string, text: string) =>
        wiki.propose(proposal({ path: path(at), kind: "fix", heading, text }));

      const good = yield* make("repos/timmo001/kestrel", "Notes", "- fine");
      const bad = yield* make("sources/bun", "Extra", "- <broken> here");
      const also = yield* make("interests", "Extra", "- also fine");

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => p.id)).toEqual([good.id, also.id]);
      expect(yield* commitCount).toBe(before + 2);
      expect(yield* remoteHead).toBe(yield* checkoutHead);
      expect(yield* dirty).toBe("");
      expect(yield* read("sources/bun.md")).not.toContain("<broken>");
      expect(yield* read("interests.md")).toContain("- also fine");
      expect(yield* wiki.proposals()).toEqual([]);

      const failures = yield* held.list({
        kinds: ["failure"],
        states: ["open"],
        area: "all",
      });

      expect(failures).toHaveLength(1);
      expect(failures[0]?.title).toBe(
        "A wiki change to sources/bun Extra was set aside",
      );
      expect(failures[0]?.summary).toContain(bad.id);
      expect(failures[0]?.summary).toContain("sources/bun.md: broken page");
      expect(failures[0]?.summary).toContain("- <broken> here");
    }),
    { "checks/wiki.ts": vaultCheck },
  );
});

test("a finding the vault already had doesn't hold a landing back, for its page or any other", async () => {
  await runWith(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;
      const before = yield* commitCount;

      yield* pushElsewhere(
        "sources/bun.md",
        "---\ntitle: Bun\n---\n\nBun has <broken> words.\n",
      );

      const make = (at: string, heading: string, text: string) =>
        wiki.propose(proposal({ path: path(at), kind: "fix", heading, text }));

      const clean = yield* make("sources/bun", "Extra", "- clean entry");
      const other = yield* make("repos/timmo001/kestrel", "Notes", "- fine");

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => p.id)).toEqual([clean.id, other.id]);
      expect(yield* commitCount).toBe(before + 2);
      expect(yield* lastMessage).toBe("Land 2 wiki changes");
      expect(yield* read("sources/bun.md")).toContain("- clean entry");
      expect(yield* read("sources/bun.md")).toContain("<broken>");
      expect(yield* dirty).toBe("");
      expect(
        yield* held.list({ kinds: ["failure"], states: ["open"], area: "all" }),
      ).toEqual([]);
    }),
    { "checks/wiki.ts": vaultCheck },
  );
});

/** A vault check that wants every `sources/` page listed in `index.md` as `[[sources/<page>]]`, as the real one does. */
const indexCheck = `const index = await Bun.file("index.md").text();
const found = [];

for (const file of new Bun.Glob("sources/**/*.md").scanSync()) {
  const page = file.slice(0, -3);

  if (!index.includes(\`[[\${page}]]\`))
    found.push(\`\${file}: index.md doesn't list it as [[\${page}]]\`);
}

if (found.length > 0) {
  console.error(found.join("\\n"));
  process.exit(1);
}
`;

const indexPage = [
  "# Index",
  "",
  "## Sources",
  "",
  "- [[sources/bun]]: the runtime.",
  "- [[sources/zod]]: schemas.",
  "",
  "## Repos",
  "",
  "- [[repos/timmo001/upkeep]]: the rebuilt system.",
  "",
].join("\n");

test("a new page carries its own index line: it's refused without one, and lands with index.md in the same commit, in sorted place", async () => {
  await runWith(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const before = yield* commitCount;

      const make = (fields: Partial<NewProposal>) =>
        wiki.propose(
          proposal({
            path: path("sources/hex"),
            kind: "new-page",
            text: newPage("Hex"),
            ...fields,
          }),
        );

      const missing = yield* Effect.flip(make({}));

      expect(missing).toBeInstanceOf(ProposalInvalid);
      expect(missing.message).toContain("indexLine");
      expect(missing.message).toContain("[[sources/hex]]");

      const wrong = yield* Effect.flip(
        make({ indexLine: "- [[sources/other]]: not this page." }),
      );

      expect(wrong.message).toContain("indexLine");

      const stray = yield* Effect.flip(
        wiki.propose(
          proposal({
            path: path("sources/bun"),
            kind: "fix",
            heading: "Extra",
            text: "- more",
            indexLine: "- [[sources/bun]]: the runtime.",
          }),
        ),
      );

      expect(stray.message).toContain("indexLine");
      expect(yield* wiki.proposals()).toEqual([]);

      const made = yield* make({
        indexLine: "- [[sources/hex]]: voice dictation.",
      });

      expect(made.indexLine).toBe("- [[sources/hex]]: voice dictation.");

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => p.id)).toEqual([made.id]);
      expect(yield* commitCount).toBe(before + 1);
      expect(yield* remoteHead).toBe(yield* checkoutHead);
      expect(yield* dirty).toBe("");
      expect(yield* read("sources/hex.md")).toContain("title: Hex");
      expect(yield* read("index.md")).toBe(
        indexPage.replace(
          "- [[sources/zod]]",
          "- [[sources/hex]]: voice dictation.\n- [[sources/zod]]",
        ),
      );
    }),
    {
      "checks/wiki.ts": indexCheck,
      "index.md": indexPage,
      "sources/bun.md": newPage("Bun"),
      "sources/zod.md": newPage("Zod"),
    },
  );
});

test("a new page doesn't land on the word of an index that isn't committed", async () => {
  await runWith(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const head = yield* checkoutHead;
      const listed = `${indexPage}- [[sources/hex]]: voice dictation.\n`;

      yield* wiki.propose(
        proposal({
          path: path("sources/hex"),
          kind: "new-page",
          text: newPage("Hex"),
          indexLine: "- [[sources/hex]]: voice dictation.",
        }),
      );
      yield* edit("index.md", listed);

      const failed = yield* waitOut(
        yield* Effect.forkChild(Effect.flip(wiki.land({}))),
      );

      expect(failed.message).toContain("index.md");
      expect(yield* read("index.md")).toBe(listed);
      expect(yield* read("sources/hex.md")).toBeUndefined();
      expect(yield* checkoutHead).toBe(head);
    }),
    { "index.md": indexPage },
  );
});

test("a proposal over 300 KB is taken and lands whole", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;

      const body = Array.from(
        { length: 4_000 },
        (_, at) =>
          `Paragraph ${at}: ${"lorem ipsum dolor sit amet ".repeat(4)}`,
      ).join("\n\n");

      const text = newPage("Big", body);

      expect(text.length).toBeGreaterThan(300_000);

      const made = yield* wiki.propose(
        proposal({ path: path("sources/big"), kind: "new-page", text }),
      );

      expect(made.text).toBe(text);
      expect((yield* wiki.land({})).proposals.map((p) => p.id)).toEqual([
        made.id,
      ]);
      expect(yield* read("sources/big.md")).toBe(text);
      expect(yield* remoteHead).toBe(yield* checkoutHead);
    }),
  );
});

test("a new page can't be proposed over a page that's there, and a queued one is set aside rather than written over a page that has appeared", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;

      const refused = yield* Effect.flip(
        wiki.propose(
          proposal({
            path: path("repos/timmo001/kestrel"),
            kind: "new-page",
            text: newPage("Kestrel", "Over."),
          }),
        ),
      );

      expect(refused).toBeInstanceOf(ProposalInvalid);
      expect(refused).toMatchObject({
        findings: ["page exists: propose a fix or decision"],
      });
      expect(yield* wiki.proposals()).toEqual([]);

      const late = yield* wiki.propose(
        proposal({
          path: path("notes/late"),
          kind: "new-page",
          text: newPage("Late"),
        }),
      );

      const fix = yield* wiki.propose(
        proposal({
          path: path("repos/timmo001/kestrel"),
          kind: "fix",
          heading: "Notes",
          text: "- fine",
        }),
      );

      yield* pushElsewhere(
        "notes/late.md",
        "# Late\n\nSomeone else's words.\n",
      );

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => p.id)).toEqual([fix.id]);
      expect(yield* read("notes/late.md")).toBe(
        "# Late\n\nSomeone else's words.\n",
      );
      expect(yield* wiki.proposals()).toEqual([]);

      const failures = yield* held.list({
        kinds: ["failure"],
        states: ["open"],
        area: "all",
      });

      expect(failures).toHaveLength(1);
      expect(failures[0]?.title).toBe(
        "A new wiki page at notes/late was set aside",
      );
      expect(failures[0]?.summary).toContain(late.id);
      expect(failures[0]?.summary).toContain("Someone else's words.");
      expect(failures[0]?.summary).toContain(late.text);
    }),
  );
});

test("the landing commit names only the rows that landed, in its subject and its Approved-by trailers", async () => {
  await runDecided(
    Effect.gen(function* () {
      const wiki = yield* Wiki;

      const decision =
        "Kind: design decision, proposed by an agent\nSays: Kept.";

      // Each coordinator's urgent change is held at once in an item of its own
      const late = yield* wiki.propose(
        proposal(
          {
            path: path("automations/late"),
            kind: "new-page",
            text: newPage("Late", `### Born\n\n${decision}`),
            urgent: true,
          },
          "kestrel",
        ),
      );

      const kept = yield* wiki.propose(
        proposal({
          path: path("notes/kept"),
          kind: "decision",
          heading: "Call",
          text: decision,
          urgent: true,
        }),
      );

      expect(late.held).toBeDefined();
      expect(kept.held).toBeDefined();
      expect(late.held).not.toBe(kept.held);

      yield* wiki.approve({ proposal: late.id });
      yield* wiki.approve({ proposal: kept.id });
      yield* pushElsewhere(
        "automations/late.md",
        "# Late\n\nSomeone else's words.\n",
      );

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => p.id)).toEqual([kept.id]);
      expect(yield* lastMessage).toBe(
        `Land 1 wiki changes\n\nApproved-by: held/${kept.held}`,
      );
    }),
    ["notes/kept"],
  );
});

test("approving a proposal that is rejected between the read and the flip fails, and doesn't answer with the rejected row", async () => {
  await runDecided(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const sql = yield* SqlClient.SqlClient;

      const lone = yield* wiki.propose(
        proposal({
          path: path("notes/race"),
          kind: "decision",
          heading: "Call",
          text: "Decision made.",
          urgent: true,
        }),
      );

      expect(lone.held).toBeDefined();

      // The flip to queued finds the row rejected instead, as a reject landing between the approve's read and its write would leave it
      yield* sql`CREATE TRIGGER rejected_first BEFORE UPDATE OF state ON wiki_proposals
        WHEN NEW.state = 'queued'
        BEGIN
          UPDATE wiki_proposals SET state = 'rejected' WHERE id = OLD.id;
          SELECT RAISE(IGNORE);
        END`;

      const failed = yield* Effect.flip(wiki.approve({ proposal: lone.id }));

      expect(failed._tag).toBe("NotApproved");
      expect(yield* wiki.proposals()).toEqual([]);
    }),
    ["notes/race"],
  );
});

test("saving his automation lands the file as his own commit and reloads it", async () => {
  await run(
    Effect.gen(function* () {
      const automations = yield* Automations;
      const hooks = yield* AutomationHooks;
      const before = yield* commitCount;

      const saved = yield* automations.save({
        path: path("automations/saved.md"),
        text: definitionText({ id: "saved", title: "Saved" }),
      });

      expect(saved.definition.id).toBe(AutomationId.make("saved"));
      expect(yield* commitCount).toBe(before + 1);
      expect(yield* lastMessage).toBe(
        "Save automations/saved.md\n\nSaved-by: dashboard",
      );
      expect(yield* remoteHead).toBe(yield* checkoutHead);
      expect(yield* dirty).toBe("");
      expect(
        (yield* (yield* Wiki).index()).map((entry) => String(entry.path)),
      ).toContain("automations/saved");
      expect(
        (yield* automations.get({ automation: AutomationId.make("saved") }))
          .definition.title,
      ).toBe("Saved");

      yield* refusePushes;

      const failed = yield* Effect.flip(
        hooks.write({
          path: path("automations/other.md"),
          text: definitionText({ id: "other" }),
        }),
      );

      expect(failed).toBeInstanceOf(SaveFailed);
      expect(failed.message).toMatch(/refused|remote rejected/);
      expect(yield* dirty).toBe("");
      expect(yield* read("automations/other.md")).toBeUndefined();
    }),
  );
});

test("saveState lands a coordinator's state page at once as one commit, reads back, replaces the last one, and refuses a missing section or a design decision", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const hooks = yield* CoordinatorHooks;
      const sections = stateSections.map((name) => `## ${name}\n\nNone.\n`);
      const page = (extra = "") => `${sections.join("\n")}${extra}`;
      const before = yield* commitCount;

      const saved = yield* wiki.saveState({
        coordinator: coordinator("upkeep"),
        text: page(),
      });

      expect(String(saved.path)).toBe("coordinators/upkeep/state");
      expect(yield* commitCount).toBe(before + 1);
      expect(yield* lastMessage).toBe(
        "Save coordinators/upkeep/state\n\nSaved-by: coordinator/upkeep",
      );
      expect(yield* remoteHead).toBe(yield* checkoutHead);
      expect(yield* dirty).toBe("");
      expect(yield* read("coordinators/upkeep/state.md")).toContain(
        "# Upkeep state",
      );
      expect(yield* hooks.wikiState(coordinator("upkeep"))).toContain(
        "## Open work",
      );
      expect((yield* wiki.page({ path: saved.path })).markdown).toContain(
        "## Later",
      );

      yield* wiki.saveState({
        coordinator: coordinator("upkeep"),
        text: page("\nOne more line.\n"),
      });

      expect(yield* commitCount).toBe(before + 2);
      expect(yield* read("coordinators/upkeep/state.md")).toContain(
        "One more line.",
      );

      const missing = yield* Effect.flip(
        wiki.saveState({
          coordinator: coordinator("upkeep"),
          text: "## Open work\n\nNone.\n",
        }),
      );

      expect(missing._tag).toBe("ProposalInvalid");

      const decided = yield* Effect.flip(
        wiki.saveState({
          coordinator: coordinator("upkeep"),
          text: page(
            "\n### Rebuild\n\nKind: design decision, set by him on 2026-12-19\nSays: Rebuild it.\n",
          ),
        }),
      );

      expect(decided._tag).toBe("ProposalInvalid");
      expect(yield* commitCount).toBe(before + 2);

      yield* refusePushes;

      const failed = yield* Effect.flip(
        wiki.saveState({
          coordinator: coordinator("upkeep"),
          text: page("\nPush me.\n"),
        }),
      );

      expect(failed._tag).toBe("LandingFailed");
      expect(yield* dirty).toBe("");
    }),
  );
});

test("the brief leaves the coordinator's own state page out", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;

      yield* wiki.saveState({
        coordinator: coordinator("upkeep"),
        text: stateSections.map((name) => `## ${name}\n\nNone.\n`).join("\n"),
      });

      const brief = yield* wiki.brief({ coordinator: coordinator("upkeep") });

      expect(brief.pages.map((entry) => String(entry.path))).not.toContain(
        "coordinators/upkeep/state",
      );
    }),
  );
});

test("a landing gets through while another pull fetches into the same checkout", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;

      const made = yield* wiki.propose(
        proposal({
          path: path("repos/timmo001/upkeep"),
          kind: "fix",
          heading: "Bun",
          text: "Kind: fact\nSays: Runs on Bun 1.5.0.",
        }),
      );

      yield* pushElsewhere("notes/from-elsewhere.md", "# Elsewhere\n");
      yield* fetchElsewhereToo;

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => p.id)).toEqual([made.id]);
      expect(landed.commit).toBe(yield* remoteHead);
      expect(yield* read("notes/from-elsewhere.md")).toBe("# Elsewhere\n");
    }),
  );
});

test("the periodic pull brings in other authors' pages and reloads their automations", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const automations = yield* Automations;

      yield* pushElsewhere(
        "notes/from-elsewhere.md",
        "# Elsewhere\n\nNew words.\n",
      );
      yield* pushElsewhere(
        "automations/pulled.md",
        definitionText({ id: "pulled" }),
      );

      yield* TestClock.adjust("30 minutes");

      // The reload follows the index's commit, so waiting on it covers both.
      const reloaded = yield* until(automations.list({}), (all) =>
        all.some((a) => a.definition.id === AutomationId.make("pulled")),
      );

      expect(reloaded.map((a) => a.definition.id)).toContain(
        AutomationId.make("pulled"),
      );
      expect(
        (yield* wiki.index()).map((entry) => String(entry.path)),
      ).toContain("notes/from-elsewhere");
    }),
  );
});

test("changes that wait are held at 10 entries, at 24 hours and at once when urgent", async () => {
  await runDecided(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;

      const open = held.list({
        kinds: ["wiki-change"],
        states: ["open"],
        area: "all",
      });

      const decision = (
        index: number,
        by = "machines",
        more: Partial<NewProposal> = {},
      ) =>
        wiki.propose(
          proposal(
            {
              path: path(`notes/decision-${by}-${index}`),
              kind: "decision",
              heading: "Call",
              text: `Decision ${index}`,
              ...more,
            },
            by,
          ),
        );

      for (let index = 0; index < 9; index++) {
        expect((yield* decision(index)).state).toBe("held");
      }

      expect(yield* open).toEqual([]);

      yield* decision(9, "kestrel");

      expect(yield* open).toEqual([]);

      yield* decision(9);

      const [item] = yield* open;

      expect(item).toMatchObject({
        kind: "wiki-change",
        coordinator: "machines",
        title: "10 wiki changes to your decisions",
        recommendation: "approve",
        urgent: false,
      });
      expect(item?.choices.map((choice) => [choice.id, choice.label])).toEqual([
        ["approve", "Approve all"],
        ["reject", "Reject all"],
      ]);

      const [intro, ...each] = item?.summary.split("\n\n") ?? [];

      expect(intro).toBe(
        "Would change decisions of yours, with none of your words to go on.",
      );
      expect(each).toHaveLength(10);
      expect(each[0]).toBe(
        "notes/decision-machines-0 Call\nNow: Says: As it is.\nWould say: Decision 0",
      );
      expect(item?.about.wiki).toBeUndefined();

      const proposals = yield* wiki.proposals();

      expect(proposals.filter((p) => p.held === item?.id)).toHaveLength(10);
      expect(
        proposals.find((p) => p.by.coordinator === "kestrel")?.held,
      ).toBeUndefined();

      const urgent = yield* decision(20, "groundwork", { urgent: true });

      expect(urgent.held).toBeDefined();

      const urgentItem = (yield* open).find((each) => each.id === urgent.held);

      expect(urgentItem).toMatchObject({
        coordinator: "groundwork",
        urgent: true,
        title: "1 wiki change to your decisions",
      });
      expect(urgentItem?.about.wiki).toBe(path("notes/decision-groundwork-20"));

      yield* TestClock.adjust("23 hours");
      yield* realMillis(100);

      expect(
        (yield* wiki.proposals()).find((p) => p.by.coordinator === "kestrel")
          ?.held,
      ).toBeUndefined();

      yield* TestClock.adjust("1 hour");

      const kestrel = yield* until(
        wiki.proposals(),
        (all) =>
          all.find((p) => p.by.coordinator === "kestrel")?.held !== undefined,
      );

      expect(
        kestrel.find((p) => p.by.coordinator === "kestrel")?.held,
      ).toBeDefined();
    }),
    [
      ...Array.from(
        { length: 10 },
        (_, index) => `notes/decision-machines-${index}`,
      ),
      "notes/decision-kestrel-9",
      "notes/decision-groundwork-20",
    ],
  );
});

test("a decision change reaches the checkout only after his approve answer, then notifies and wakes", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;
      const coordinators = yield* Coordinators;
      const works = yield* Work;
      const woken = yield* Woken;
      const upkeep = path("repos/timmo001/upkeep");

      yield* coordinators.attachSession({
        coordinator: coordinator("upkeep"),
        session: SessionId.make("session-1"),
      });
      yield* coordinators.attachSession({
        coordinator: coordinator("kestrel"),
        session: SessionId.make("session-2"),
      });
      yield* wiki.rely({ coordinator: coordinator("kestrel"), path: upkeep });

      const busy = yield* works.create({
        kind: "task",
        title: "In flight",
        stages: [],
        coordinator: coordinator("upkeep"),
      });

      yield* works.update({ work: busy.id, patch: { state: "in-progress" } });

      const change = yield* wiki.propose(
        proposal(
          {
            path: upkeep,
            kind: "fix",
            heading: "Rebuild from scratch",
            text: "Kind: design decision, set by him on 2026-12-19\nSays: Rebuild it in place.",
            urgent: true,
          },
          "machines",
        ),
      );

      expect(change.state).toBe("held");
      expect(change.held).toBeDefined();

      const heldId = change.held;

      if (heldId === undefined) return;

      expect((yield* wiki.land({})).proposals).toEqual([]);
      expect((yield* wiki.land({ proposals: [change.id] })).proposals).toEqual(
        [],
      );
      expect(
        (yield* read("repos/timmo001/upkeep.md"))?.includes("in place"),
      ).toBe(false);

      yield* held.answer({
        held: heldId,
        choice: "approve",
        from: "dashboard",
      });

      const approved = yield* wiki.approve({ proposal: change.id });

      expect(approved.state).toBe("queued");

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((p) => p.state)).toEqual(["landed"]);
      expect(yield* lastMessage).toBe(
        `Land 1 wiki changes\n\nApproved-by: held/${heldId}`,
      );
      expect(
        (yield* read("repos/timmo001/upkeep.md"))?.includes(
          "Rebuild it in place.",
        ),
      ).toBe(true);
      expect((yield* wiki.page({ path: upkeep })).decisions[0]?.text).toContain(
        "in place",
      );

      expect(
        [...(landed.notices[0]?.coordinators ?? [])].map(String).toSorted(),
      ).toEqual(["kestrel", "upkeep"]);
      expect(
        (yield* Ref.get(woken)).map((w) => [String(w.session), w.reason]),
      ).toEqual([["session-1", "wiki-change"]]);
      expect(
        yield* Effect.flip(wiki.approve({ proposal: "missing" })),
      ).toBeInstanceOf(ProposalNotFound);
    }),
  );
});

test("one landing tells each coordinator once, in one FYI listing every change it relies on, wakes it at most once, and gives each decision change a notable Log row of its own and the rest one between them", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const log = yield* Log;
      const coordinators = yield* Coordinators;
      const works = yield* Work;
      const woken = yield* Woken;
      const upkeep = path("repos/timmo001/upkeep");

      yield* coordinators.attachSession({
        coordinator: coordinator("upkeep"),
        session: SessionId.make("session-1"),
      });
      yield* wiki.rely({ coordinator: coordinator("kestrel"), path: upkeep });

      const busy = yield* works.create({
        kind: "task",
        title: "In flight",
        stages: [],
        coordinator: coordinator("upkeep"),
      });

      yield* works.update({ work: busy.id, patch: { state: "in-progress" } });

      const decisions = yield* Effect.forEach(["First", "Second"], (name) =>
        wiki.propose(
          proposal({
            path: upkeep,
            kind: "decision",
            heading: `${name} idea`,
            text: `Says: ${name} way.`,
            said,
          }),
        ),
      );

      const fixes = yield* Effect.forEach(
        [
          ["Bun", "Kind: fact\nSays: Runs on Bun 1.5.0."],
          ["Odd quirk", "Kind: quirk\nSays: Reloads every minute."],
        ] as const,
        ([heading, text]) =>
          wiki.propose(proposal({ path: upkeep, kind: "fix", heading, text })),
      );

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((each) => each.id)).toEqual(
        [...decisions, ...fixes].map((each) => each.id),
      );

      for (const to of ["kestrel", "upkeep"]) {
        const fyis = (yield* coordinators.messages({
          coordinator: coordinator(to),
        })).filter((message) => message.kind === "fyi");

        expect(fyis).toHaveLength(1);
        expect(fyis[0]?.body.split("\n")).toHaveLength(5);
        expect(fyis[0]?.body).toContain("4 wiki changes landed:");
        expect(fyis[0]?.body).toContain("Bun now:");
        expect(fyis[0]?.wiki?.map(String)).toEqual([String(upkeep)]);
      }

      expect(
        (yield* Ref.get(woken)).map((each) => [
          String(each.session),
          each.reason,
        ]),
      ).toEqual([["session-1", "wiki-change"]]);

      const rows = (yield* log.read({ kinds: ["wiki"], limit: 200 })).entries;

      expect(
        rows.filter(
          (entry) =>
            entry.notable && entry.text.startsWith("Landed 2 other wiki"),
        ),
      ).toHaveLength(1);

      const own = rows.filter(
        (entry) => entry.notable && entry.text.includes(" now: "),
      );

      // Rows written in one instant have no order between them
      expect(
        own
          .toSorted((a, b) => a.text.localeCompare(b.text))
          .map((entry) => entry.data),
      ).toEqual(
        decisions.map((each) => ({
          decision: {
            proposal: each.id,
            path: upkeep,
            heading: String(each.heading),
            his: true,
            said,
            overturned: [],
          },
        })),
      );
    }),
  );
});

test("rejecting every proposal in an item withdraws it, and Reject all rejects them", async () => {
  await runDecided(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;

      const decision = (index: number, urgent = false) =>
        wiki.propose(
          proposal({
            path: path(`notes/reject-${index}`),
            kind: "decision",
            heading: "Call",
            text: `Text ${index}`,
            urgent,
          }),
        );

      const first = yield* decision(0, true);
      const second = yield* decision(1, true);

      expect(first.held).toBeDefined();
      expect(second.held).toBeDefined();
      expect(second.held).not.toBe(first.held);

      const rejected = yield* wiki.reject({ proposal: first.id });

      expect(rejected.state).toBe("rejected");

      const heldFirst = first.held;

      if (heldFirst === undefined) return;

      expect((yield* held.get({ held: heldFirst })).state).toBe("withdrawn");
      expect(
        (yield* Effect.flip(wiki.approve({ proposal: first.id })))._tag,
      ).toBe("NotApproved");

      const heldSecond = second.held;

      if (heldSecond === undefined) return;

      yield* held.answer({ held: heldSecond, choice: "reject", from: "inbox" });

      const settled = yield* until(wiki.proposals(), (all) =>
        all.every((p) => p.id !== second.id),
      );

      expect(settled).toEqual([]);
      expect((yield* wiki.land({})).proposals).toEqual([]);
      expect(yield* read("notes/reject-1.md")).toBe(decided("notes/reject-1"));
      expect(yield* read("notes/reject-0.md")).toBe(decided("notes/reject-0"));
    }),
    ["notes/reject-0", "notes/reject-1"],
  );
});

test("paths that aren't one canonical spelling of a page are refused, by propose and by write", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const hooks = yield* AutomationHooks;
      const before = yield* commitCount;

      const odd = [
        "./automations/daily",
        "automations//daily",
        "./repos/timmo001/upkeep",
        "repos/timmo001//upkeep",
        "a\\b",
        ".github/workflows/ci",
        "notes/.hidden",
        "../escape",
        "/absolute",
      ];

      for (const bad of odd) {
        for (const kind of ["fix", "new-page"] as const) {
          const refused = yield* Effect.flip(
            wiki.propose(
              proposal({
                path: path(bad),
                kind,
                heading: "Rebuild from scratch",
                text: "# Sneaky\n\nBody",
              }),
            ),
          );

          expect([bad, refused._tag]).toEqual([bad, "ProposalInvalid"]);
          expect(refused).toMatchObject({
            findings: [`${bad} isn't a path in the wiki`],
          });
        }

        const failed = yield* Effect.flip(
          hooks.write({
            path: path(`${bad}.md`),
            text: definitionText({ id: "sneaky" }),
          }),
        );

        expect(failed).toBeInstanceOf(SaveFailed);
        expect(failed.message).toContain("isn't a path in the wiki");
      }

      expect(yield* wiki.proposals()).toEqual([]);
      expect((yield* wiki.land({})).proposals).toEqual([]);
      expect(yield* commitCount).toBe(before);
      expect(yield* dirty).toBe("");

      const fine = yield* wiki.propose(
        proposal({
          path: path("automations/daily"),
          kind: "new-page",
          text: newPage("Daily", "Body"),
        }),
      );

      expect(fine.state).toBe("held");
    }),
  );
});

test("a change that would overturn or remove a decision of the user's waits, however it's written, and claiming one without their words is refused", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const upkeep = path("repos/timmo001/upkeep");
      const before = yield* read("repos/timmo001/upkeep.md");
      const decisionsBefore = (yield* wiki.page({ path: upkeep })).decisions;
      const theirs = "Rebuild from scratch";

      const rewrites = [
        proposal({ path: upkeep, kind: "fix", text: "Replaced whole page." }),
        proposal({
          path: upkeep,
          kind: "decision",
          heading: theirs,
          text: "Says: Sneaked in.",
        }),
        proposal({
          path: upkeep,
          kind: "fix",
          heading: theirs,
          text: "Says: Rebuild it as one system.",
        }),
        proposal({
          path: upkeep,
          kind: "fix",
          heading: theirs,
          text: "Kind: design decision, proposed by an agent\nSays: Rebuild it as one system.",
        }),
      ];

      const made = yield* Effect.forEach(rewrites, (change) =>
        wiki.propose(change),
      );

      expect(made.map((each) => each.state)).toEqual(
        rewrites.map(() => "held"),
      );
      expect(made[1]?.text).toStartWith(
        "Kind: design decision, proposed by an agent\nSays:",
      );

      const claim = "Kind: design decision, set by the user\nSays: Sneaked in.";

      const claims = [
        proposal({ path: upkeep, kind: "fix", heading: "Bun", text: claim }),
        proposal({
          path: upkeep,
          kind: "decision",
          heading: "Proposed idea",
          text: claim,
        }),
        proposal({
          path: upkeep,
          kind: "fix",
          heading: "Bun",
          text: `Runs on Bun.\n\n### Smuggled\n\n${claim}`,
        }),
        proposal({
          path: path("notes/fresh"),
          kind: "new-page",
          text: newPage("Fresh", `### Born\n\n${claim}`),
        }),
      ];

      for (const change of claims) {
        const refused = yield* Effect.flip(wiki.propose(change));

        expect(refused).toBeInstanceOf(ProposalInvalid);
        expect(refused.message).toContain(
          "without their words: give their words or pick in said",
        );
      }

      // Spacing alone isn't a difference
      const respaced = yield* wiki.propose(
        proposal({
          path: upkeep,
          kind: "fix",
          heading: theirs,
          text: "Kind: design decision, set by him on 2026-12-18\n\nSays:  Rebuild it as one system.\n",
        }),
      );

      expect(respaced.state).toBe("queued");

      const landed = yield* wiki.land({});

      expect(landed.proposals.map((each) => each.id)).toEqual([respaced.id]);
      expect(yield* read("notes/fresh.md")).toBeUndefined();
      expect(yield* read("repos/timmo001/upkeep.md")).not.toContain("Sneaked");
      expect(before).toContain("Rebuild it as one system.");
      expect(
        (yield* wiki.page({ path: upkeep })).decisions.map((each) => [
          each.heading,
          each.his,
        ]),
      ).toEqual(decisionsBefore.map((each) => [each.heading, each.his]));
    }),
  );
});

test("with the user's words a change lands without asking, a decision as theirs, and its Log row carries what it overturned; without them a new decision lands as an agent's", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;
      const log = yield* Log;
      const upkeep = path("repos/timmo001/upkeep");

      const rewritten = yield* wiki.propose(
        proposal({
          path: upkeep,
          kind: "decision",
          heading: "Rebuild from scratch",
          text: "Says: Rebuild it in place.",
          said,
        }),
      );

      const theirs = yield* wiki.propose(
        proposal({
          path: upkeep,
          kind: "decision",
          heading: "Picked",
          text: "Says: The one they picked.",
          said,
        }),
      );

      const agents = yield* wiki.propose(
        proposal({
          path: upkeep,
          kind: "decision",
          heading: "Chosen",
          text: "Says: The one an agent chose.",
        }),
      );

      const automation = yield* wiki.propose(
        proposal({
          path: path("automations/daily"),
          kind: "new-page",
          text: newPage("Daily", "Body"),
          said,
        }),
      );

      const all = [rewritten, theirs, agents, automation];

      expect(all.map((each) => [each.state, each.said])).toEqual([
        ["queued", said],
        ["queued", said],
        ["queued", undefined],
        ["queued", said],
      ]);

      expect((yield* wiki.land({})).proposals.map((each) => each.id)).toEqual(
        all.map((each) => each.id),
      );

      expect(
        yield* held.list({
          kinds: ["wiki-change"],
          states: ["open"],
          area: "all",
        }),
      ).toEqual([]);

      const page = yield* read("repos/timmo001/upkeep.md");

      expect(page).toContain(
        "### Picked\n\nKind: design decision, set by the user\nSays: The one they picked.",
      );
      expect(page).toContain(
        "### Chosen\n\nKind: design decision, proposed by an agent\nSays: The one an agent chose.",
      );

      const decisions = (yield* log.read({ kinds: ["wiki"], limit: 200 }))
        .entries;

      // Rows written in one instant have no order between them, and the
      // automation's page changed no decision, so its row has no data
      expect(
        decisions
          .filter((entry) => entry.data !== undefined)
          .filter((entry) => entry.notable && entry.text.includes(" now: "))
          .toSorted((a, b) => a.text.localeCompare(b.text))
          .map((entry) => entry.data),
      ).toMatchObject([
        {
          decision: {
            heading: "Chosen",
            his: false,
            overturned: [],
          },
        },
        { decision: { heading: "Picked", his: true, said, overturned: [] } },
        {
          decision: {
            heading: "Rebuild from scratch",
            his: true,
            said,
            overturned: [
              {
                heading: "Rebuild from scratch",
                text: "Says: Rebuild it as one system.",
              },
            ],
          },
        },
      ]);
    }),
  );
});

test("a whole-page fix queued before a decision of the user's landed goes back to waiting rather than remove it", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;
      const page = path("coordinators/upkeep");

      const whole = yield* wiki.propose(
        proposal({
          path: page,
          kind: "fix",
          text: "The whole page.",
          urgent: true,
        }),
      );

      expect(whole.state).toBe("queued");

      const decision = yield* wiki.propose(
        proposal({
          path: page,
          kind: "decision",
          heading: "Call",
          text: "Says: Keep this.",
          said,
        }),
      );

      yield* wiki.land({ proposals: [decision.id] });

      expect((yield* wiki.land({})).proposals).toEqual([]);
      expect(yield* read("coordinators/upkeep.md")).toContain("Keep this.");
      expect(yield* read("coordinators/upkeep.md")).not.toContain(
        "The whole page.",
      );

      const waiting = yield* wiki.proposals();

      expect(waiting.map((each) => [each.id, each.state])).toEqual([
        [whole.id, "held"],
      ]);

      const [item] = yield* held.list({
        kinds: ["wiki-change"],
        states: ["open"],
        area: "all",
      });

      expect(waiting[0]?.held).toBe(item?.id);
      expect(item?.summary).toContain(
        "coordinators/upkeep Call\nNow: Says: Keep this.\nWould say: (removed)",
      );
    }),
  );
});

test("a change held under the old rule is queued when the Wiki starts again and its emptied card withdrawn, while one that would overturn a decision stays", async () => {
  await runDecided(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;
      const sql = yield* SqlClient.SqlClient;

      const hold = (title: string) =>
        held.hold({
          kind: "wiki-change",
          coordinator: coordinator("machines"),
          title,
          summary: title,
          choices: [
            { id: "approve", label: "Approve all" },
            { id: "reject", label: "Reject all" },
          ],
          about: {},
        });

      const emptied = yield* hold("An old card");
      const kept = yield* hold("A card that still waits");

      // Rows as the old rule stored them: held, with no `Kind:` line
      const store = (id: string, page: string, heading: string, card: string) =>
        sql`INSERT INTO wiki_proposals (id, path, kind, text, heading, why, by, state, held, urgent, at)
          VALUES (${id}, ${page}, 'decision', 'Says: Held before.', ${heading}, 'it changed',
            ${'{"coordinator":"machines"}'}, 'held', ${card}, 0, '2026-12-18T10:00:00.000Z')`;

      yield* store("prop_new", "notes/a", "New", emptied.id);
      yield* store("prop_more", "notes/b", "New", kept.id);
      yield* store("prop_over", "notes/b", "Call", kept.id);

      // Another Wiki over the same store, as a restarted server builds it
      yield* Layer.build(Layer.fresh(layerSql));

      expect(
        (yield* wiki.proposals()).map((each) => [
          each.id,
          each.state,
          each.held,
        ]),
      ).toEqual([
        ["prop_new", "queued", undefined],
        ["prop_more", "queued", undefined],
        ["prop_over", "held", kept.id],
      ]);
      expect((yield* held.get({ held: emptied.id })).state).toBe("withdrawn");
      expect((yield* held.get({ held: kept.id })).state).toBe("open");

      yield* wiki.land({});

      expect(yield* read("notes/a.md")).toContain(
        "### New\n\nKind: design decision, proposed by an agent\nSays: Held before.",
      );
      expect(yield* read("notes/b.md")).toContain("Says: As it is.");
    }),
    ["notes/a", "notes/b"],
  );
});

test("propose refuses a change that means one entry but has no heading, and takes a whole-page fix", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const page = path("coordinators/upkeep");

      const decision = yield* Effect.flip(
        wiki.propose(
          proposal(
            { path: page, kind: "decision", text: "Says: One entry." },
            "upkeep",
          ),
        ),
      );

      const sectioned = yield* Effect.flip(
        wiki.propose(
          proposal(
            {
              path: page,
              kind: "fix",
              section: "Standing notes",
              text: "Says: One entry.",
            },
            "upkeep",
          ),
        ),
      );

      for (const refused of [decision, sectioned]) {
        expect(refused).toBeInstanceOf(ProposalInvalid);
        expect(refused.message).toContain("pass heading");
      }

      expect(yield* wiki.proposals()).toEqual([]);

      const whole = yield* wiki.propose(
        proposal(
          { path: page, kind: "fix", text: "## Summary\n\nThe whole page." },
          "upkeep",
        ),
      );

      expect((yield* wiki.land({})).proposals.map((p) => p.id)).toEqual([
        whole.id,
      ]);
      expect(yield* read("coordinators/upkeep.md")).toBe(
        "# Upkeep coordinator\n\n## Summary\n\nThe whole page.\n",
      );
    }),
  );
});

test("an approved row stored without its heading never lands: its page stays as it was, it's held once, and the rest of its batch lands", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;
      const sql = yield* SqlClient.SqlClient;
      const before = yield* read("coordinators/upkeep.md");

      const make = (fields: Parameters<typeof proposal>[0]) =>
        wiki.propose(proposal(fields, "upkeep"));

      const decision = yield* make({
        path: path("coordinators/upkeep"),
        kind: "decision",
        heading: "Lost",
        text: "Says: One entry.",
      });

      const sectioned = yield* make({
        path: path("coordinators/upkeep"),
        kind: "fix",
        heading: "Also lost",
        section: "Standing notes",
        text: "Says: Another entry.",
      });

      const good = yield* make({
        path: path("repos/timmo001/upkeep"),
        kind: "decision",
        heading: "Rebuild from scratch",
        text: "Says: Keep this.",
        urgent: true,
      });

      // As rows proposed before `propose` refused them are stored
      yield* sql`UPDATE wiki_proposals SET heading = NULL, base_hash = NULL
        WHERE id IN (${decision.id}, ${sectioned.id})`;

      // Neither lost row overturns anything, so they were queued without an item
      const item = (yield* wiki.proposals()).find(
        (p) => p.id === good.id,
      )?.held;

      expect(item).toBeDefined();

      if (item === undefined) return;

      yield* held.answer({
        held: item,
        choice: "approve",
        from: "dashboard",
      });

      yield* until(wiki.proposals(), (all) =>
        all.every((p) => p.state === "queued"),
      );

      expect((yield* wiki.land({})).proposals.map((p) => p.id)).toEqual([
        good.id,
      ]);
      expect(yield* read("coordinators/upkeep.md")).toBe(before);
      expect(yield* read("repos/timmo001/upkeep.md")).toContain("Keep this.");
      expect(yield* wiki.proposals()).toEqual([]);
      expect((yield* wiki.land({})).proposals).toEqual([]);

      const failures = yield* held.list({
        kinds: ["failure"],
        states: ["open"],
        area: "all",
      });

      expect(failures.map((each) => String(each.coordinator))).toEqual([
        "upkeep",
        "upkeep",
      ]);

      for (const failure of failures) {
        expect(failure.summary).toStartWith("The heading check failed: ");
        expect(failure.summary).toContain("pass heading");
      }
    }),
  );
});

/** Every open `wiki-change` item has a proposal still waiting in it. */
const noOrphanedItems = Effect.gen(function* () {
  const wiki = yield* Wiki;
  const held = yield* Held;

  const open = yield* held.list({
    kinds: ["wiki-change"],
    states: ["open"],
    area: "all",
  });

  const waiting = yield* wiki.proposals();

  return open.filter((item) => !waiting.some((p) => p.held === item.id));
});

test("rejecting a proposal as it is batched leaves no open item with nothing in it", async () => {
  await runDecided(
    Effect.gen(function* () {
      const wiki = yield* Wiki;

      for (let round = 0; round < 8; round++) {
        const lone = yield* wiki.propose(
          proposal({
            path: path(`notes/race-${round}`),
            kind: "decision",
            heading: "Call",
            text: `Decision ${round}`,
          }),
        );

        expect(lone.state).toBe("held");

        yield* Effect.all(
          [
            TestClock.adjust("24 hours"),
            Effect.gen(function* () {
              for (let turn = 0; turn < round; turn++) yield* Effect.yieldNow;

              return yield* wiki.reject({ proposal: lone.id });
            }),
          ],
          { concurrency: "unbounded" },
        );

        yield* realMillis(30);

        expect((yield* noOrphanedItems).map((item) => item.id)).toEqual([]);
        expect((yield* wiki.proposals()).some((p) => p.id === lone.id)).toBe(
          false,
        );
      }
    }),
    Array.from({ length: 8 }, (_, round) => `notes/race-${round}`),
  );
});

test("rejecting the last proposal of a batched item withdraws it", async () => {
  await runDecided(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const held = yield* Held;

      const lone = yield* wiki.propose(
        proposal({
          path: path("notes/stale"),
          kind: "decision",
          heading: "Call",
          text: "Decision made.",
        }),
      );

      expect(lone.held).toBeUndefined();

      yield* TestClock.adjust("24 hours");

      const batched = yield* until(
        wiki.proposals(),
        (all) => all.find((p) => p.id === lone.id)?.held !== undefined,
      );

      const heldId = batched.find((p) => p.id === lone.id)?.held;

      expect(heldId).toBeDefined();

      if (heldId === undefined) return;

      const session = SessionId.make("session-1");

      yield* wiki.reject({
        proposal: lone.id,
        decidedBy: { session, name: "Kestrel" },
      });

      const item = yield* held.get({ held: heldId });

      expect(item.state).toBe("withdrawn");
      expect(item.pulledBack).toEqual({
        reason: "Rejected by the agent Kestrel",
        session,
      });

      const log = yield* Log;

      expect(
        (yield* log.read({ kinds: ["wiki"], limit: 200 })).entries.find(
          (entry) => entry.text.startsWith("Rejected "),
        )?.data,
      ).toEqual({ proposal: lone.id, session });
      expect(yield* noOrphanedItems).toEqual([]);
    }),
    ["notes/stale"],
  );
});

/** Writes `file` in the checkout, as someone else editing it would, without committing. */
const edit = (file: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { checkout } = yield* Repos;

    yield* fs.writeFileString(`${checkout}/${file}`, text);
  });

const inCheckout = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { checkout } = yield* Repos;

    return (yield* git(args, checkout)).trim();
  });

/** The files the checkout's newest commit changed. */
const committed = inCheckout(["show", "--name-only", "--format=", "HEAD"]);

/** Moves the test clock on until `fiber` ends, past the waits of a blocked write. */
const waitOut = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    while (fiber.pollUnsafe() === undefined) {
      yield* realMillis(25);
      yield* TestClock.adjust("3 seconds");
    }

    return yield* Fiber.join(fiber);
  });

const theirs = "# Interests\n\nNot committed yet.\n";

const freshPage = proposal({
  path: path("notes/fresh"),
  kind: "new-page",
  text: newPage("Fresh"),
});

test("an uncommitted edit to another file survives a landing that fails and one that passes, and is in neither commit", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const head = yield* checkoutHead;

      yield* edit("interests.md", theirs);
      yield* refusePushes;
      yield* wiki.propose(freshPage);

      expect((yield* Effect.flip(wiki.land({}))).message).toMatch(
        /refused|remote rejected/,
      );
      expect(yield* read("interests.md")).toBe(theirs);
      expect(yield* read("notes/fresh.md")).toBeUndefined();
      expect(yield* checkoutHead).toBe(head);
      expect(yield* dirty).toBe("M interests.md");

      yield* allowPushes;

      expect((yield* wiki.land({})).proposals).toHaveLength(1);
      expect(yield* read("interests.md")).toBe(theirs);
      expect(yield* dirty).toBe("M interests.md");
      expect(yield* committed).toBe("notes/fresh.md");
      expect(yield* remoteHead).toBe(yield* checkoutHead);
    }),
  );
});

test("a staged change to another file stays staged and isn't in the landing's commit", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;

      yield* edit("interests.md", theirs);
      yield* inCheckout(["add", "interests.md"]);
      yield* wiki.propose(freshPage);
      yield* wiki.land({});

      expect(yield* committed).toBe("notes/fresh.md");
      expect(yield* inCheckout(["diff", "--cached", "--name-only"])).toBe(
        "interests.md",
      );
      expect(yield* read("interests.md")).toBe(theirs);
    }),
  );
});

test("a landing onto a page with an uncommitted edit, or whose pull would touch one, fails naming it and leaves it", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const head = yield* checkoutHead;
      const edited = `${upkeepPage}\nNot committed yet.\n`;

      yield* wiki.propose(
        proposal({
          path: path("repos/timmo001/upkeep"),
          kind: "fix",
          heading: "Bun",
          text: "Kind: fact\nSays: Changed.",
        }),
      );
      yield* edit("repos/timmo001/upkeep.md", edited);

      const onPage = yield* waitOut(
        yield* Effect.forkChild(Effect.flip(wiki.land({}))),
      );

      expect(onPage).toBeInstanceOf(LandingFailed);
      expect(onPage.message).toContain("repos/timmo001/upkeep.md");
      expect(yield* read("repos/timmo001/upkeep.md")).toBe(edited);
      expect(yield* checkoutHead).toBe(head);
      expect((yield* wiki.proposals()).map((p) => p.state)).toEqual(["queued"]);

      yield* inCheckout(["checkout", "--", "."]);
      yield* edit("interests.md", theirs);
      yield* pushElsewhere("interests.md", "# Interests\n\nFrom elsewhere.\n");

      const onPull = yield* waitOut(
        yield* Effect.forkChild(Effect.flip(wiki.land({}))),
      );

      expect(onPull.message).toContain("interests.md");
      expect(yield* read("interests.md")).toBe(theirs);
      expect(yield* checkoutHead).toBe(head);
    }),
  );
});

test("a blocked write waits without the lock and lands once the edit is committed", async () => {
  await run(
    Effect.gen(function* () {
      const hooks = yield* AutomationHooks;
      const kestrel = path("repos/timmo001/kestrel.md");

      yield* edit("repos/timmo001/kestrel.md", "# Kestrel\n\nTheirs.\n");

      const waiting = yield* Effect.forkChild(
        hooks.write({ path: kestrel, text: "# Kestrel\n\nOurs.\n" }),
      );

      yield* realMillis(500);
      yield* hooks.write({
        path: path("notes/other.md"),
        text: newPage("Other"),
      });
      expect(waiting.pollUnsafe()).toBeUndefined();

      yield* inCheckout(["commit", "--quiet", "-am", "Theirs"]);
      yield* waitOut(waiting);

      expect(yield* read("repos/timmo001/kestrel.md")).toContain("Ours.");
      expect(yield* dirty).toBe("");
    }),
  );
});

test("a landing works with unrelated uncommitted edits when the remote has moved on", async () => {
  await run(
    Effect.gen(function* () {
      const wiki = yield* Wiki;

      yield* edit("interests.md", theirs);
      yield* pushElsewhere("sources/bun.md", "# Bun\n\nFrom elsewhere.\n");
      yield* wiki.propose(freshPage);

      expect((yield* wiki.land({})).proposals).toHaveLength(1);
      expect(yield* read("sources/bun.md")).toContain("From elsewhere.");
      expect(yield* read("interests.md")).toBe(theirs);
      expect(yield* dirty).toBe("M interests.md");
      expect(yield* remoteHead).toBe(yield* checkoutHead);
    }),
  );
});

test("saves of one page land in the order they came, past one given up in the queue", async () => {
  await run(
    Effect.gen(function* () {
      const hooks = yield* AutomationHooks;

      const save = (text: string) =>
        Effect.forkChild(
          hooks.write({
            path: path("repos/timmo001/kestrel.md"),
            text: `# Kestrel\n\n${text}\n`,
          }),
        );

      yield* edit("repos/timmo001/kestrel.md", "# Kestrel\n\nTheirs.\n");

      const older = yield* save("Older.");
      yield* realMillis(500);
      const dropped = yield* save("Dropped.");
      yield* realMillis(100);
      yield* Fiber.interrupt(dropped);

      yield* inCheckout(["commit", "--quiet", "-am", "Theirs"]);
      const newer = yield* save("Newer.");
      yield* realMillis(500);
      yield* waitOut(older);
      yield* waitOut(newer);

      expect(yield* read("repos/timmo001/kestrel.md")).toContain("Newer.");
      expect(yield* dirty).toBe("");
    }),
  );
});

test("a save that fails with a commit on top of its own leaves what's staged", async () => {
  await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { checkout } = yield* Repos;
      const hooks = yield* AutomationHooks;
      const hook = `${checkout}/.git/hooks/pre-push`;

      // Someone commits and stages between the save's commit and its undo
      yield* fs.writeFileString(
        hook,
        [
          "#!/bin/sh",
          "git commit --quiet --allow-empty --no-verify -m Theirs",
          "echo Theirs >> repos/timmo001/kestrel.md",
          "git add repos/timmo001/kestrel.md",
          "exit 1",
          "",
        ].join("\n"),
      );
      yield* fs.chmod(hook, 0o755);

      yield* Effect.flip(
        hooks.write({
          path: path("repos/timmo001/kestrel.md"),
          text: "# Kestrel\n\nOurs.\n",
        }),
      );

      expect(yield* inCheckout(["diff", "--cached", "--name-only"])).toBe(
        "repos/timmo001/kestrel.md",
      );
      expect(yield* read("repos/timmo001/kestrel.md")).toContain("Theirs");
    }),
  );
});

test("an ignored file is never written over, by a pull or by a save", async () => {
  await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { checkout } = yield* Repos;
      const wiki = yield* Wiki;
      const hooks = yield* AutomationHooks;
      const head = yield* checkoutHead;

      yield* edit(".git/info/exclude", "private/\n");
      yield* fs.makeDirectory(`${checkout}/private`);
      yield* edit("private/notes.md", "Mine.\n");

      const onSave = yield* waitOut(
        yield* Effect.forkChild(
          Effect.flip(
            hooks.write({ path: path("private/notes.md"), text: "Saved.\n" }),
          ),
        ),
      );

      expect(onSave.message).toContain("uncommitted changes in private/notes");
      expect(yield* read("private/notes.md")).toBe("Mine.\n");

      yield* pushElsewhere("private/notes.md", "From elsewhere.\n");
      yield* wiki.propose(freshPage);

      const onPull = yield* waitOut(
        yield* Effect.forkChild(Effect.flip(wiki.land({}))),
      );

      expect(onPull.message).toContain("private/notes.md");
      expect(yield* read("private/notes.md")).toBe("Mine.\n");
      expect(yield* checkoutHead).toBe(head);
    }),
  );
});
