/**
 * A Tear model of the Wiki over its real layer, tables and git repositories:
 * seeded, overlapping proposals of every kind (fixes, decisions, new pages,
 * with and without the user's words, some naming a decision of theirs so
 * they're held, some urgent, some repeating a key), answers to the held items
 * from the user's side (approve and reject),
 * `approve` and `reject` calls, `land` (all, a batch of one, or one named
 * proposal) and a remote that refuses pushes now and then. Every proposal's
 * text carries a token of its own, so it can be found in the checkout.
 *
 * A round runs its pushes toggles first, then everything but `land`
 * together, then each `land` in turn, so the order proposals land in is the
 * order their replies arrive in. Coordinators rely on pages from the start,
 * since a rely racing a land has no one right answer. Each call runs under a
 * `Random` seeded by the trial and the call's turn, on a test clock set
 * before the services build, so a replay makes the same ids; replies and
 * snapshots hold no commit ids, paths or times.
 *
 * It checks that a decision of the user's never changes or goes without their
 * words or approval; that a held change never reaches the checkout without an
 * `approve` answer (no unlanded text is in any file; a landed held proposal's
 * item was answered approve and its commit says so); that a landed section
 * always equals the latest landed text for it, with no heading twice and no
 * history stacked; that every landed change notifies every coordinator
 * relying on its page exactly once, with one FYI, and nobody else; that a
 * rejected proposal never lands and one proposal lands once; that a failed
 * landing leaves the checkout clean and level with the remote; and that his
 * answer on an item queues or rejects every proposal in it.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { CoordinatorId, WikiPath } from "@upkeep/api/ids";
import { Service as Infra } from "@upkeep/api/infra/Service";
import type { NewProposal, Proposal } from "@upkeep/api/wiki/Schema";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import {
  Effect,
  type Layer,
  ManagedRuntime,
  Option,
  Random,
  Result,
  Schema,
  Struct,
} from "effect";
import {
  allowPushes,
  checkoutHead,
  dirty,
  git,
  layer,
  read,
  refusePushes,
  remoteHead,
  Repos,
} from "./testing.ts";

const coordinator = Schema.decodeUnknownSync(CoordinatorId);
const wikiPath = Schema.decodeUnknownSync(WikiPath);

const people = ["upkeep", "kestrel", "machines"] as const;
const headings = ["Alpha", "Beta", "Gamma"] as const;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type Person = (typeof people)[number];

type Kind = "fix" | "decision" | "new-page";

/** Who relies on which page from the start; none of these pages has an owner. */
const relies = {
  "notes/p0": ["upkeep", "kestrel"],
  "notes/p1": ["upkeep"],
} as const satisfies Readonly<Record<string, ReadonlyArray<Person>>>;

const reliesOn = (path: string): ReadonlyArray<Person> =>
  Object.entries(relies).find(([name]) => name === path)?.[1] ?? [];

/** The new pages start absent: a new page is only proposed where there is none. */
const tracked = ["notes/p0", "notes/p1", "new/n0", "new/n1"] as const;

const page = (name: string) =>
  [
    `# ${name}`,
    "",
    "A page.",
    "",
    "### Alpha",
    "",
    "Kind: design decision, set by him on 2026-12-18",
    "Says: Original alpha.",
    "",
    "### Beta",
    "",
    "Kind: fact",
    "Says: Original beta.",
    "",
  ].join("\n");

const files = {
  "notes/p0.md": page("P0"),
  "notes/p1.md": page("P1"),
};

type Act =
  | {
      op: "propose";
      kind: Kind;
      page: 0 | 1;
      heading: (typeof headings)[number];
      by: Person;
      urgent: boolean;
      key: string | null;
      /** Whether it carries the user's words. */
      said: boolean;
    }
  | { op: "answer"; proposal: string; choice: "approve" | "reject" }
  | { op: "approve"; proposal: string }
  | { op: "reject"; proposal: string }
  | { op: "land"; mode: "all" | "batch" | "named"; proposal: string | null }
  | { op: "push"; allow: boolean };

/** A proposal as the model sees it: no times, no commit ids. */
const ProposalView = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  kind: Schema.String,
  text: Schema.String,
  heading: Schema.NullOr(Schema.String),
  state: Schema.String,
  held: Schema.NullOr(Schema.String),
  by: Schema.String,
  said: Schema.Boolean,
});

type ProposalView = typeof ProposalView.Type;

const Reply = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("propose"),
    key: Schema.NullOr(Schema.String),
    proposal: ProposalView,
  }),
  Schema.Struct({
    op: Schema.Literal("land"),
    ok: Schema.Boolean,
    proposals: Schema.Array(ProposalView),
  }),
  Schema.Struct({
    op: Schema.Literal("reject"),
    proposal: Schema.String,
    state: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    op: Schema.Literal("approve"),
    proposal: Schema.String,
    held: Schema.NullOr(Schema.String),
    ok: Schema.Boolean,
    /** His answer on the item was `approve` when the call was made. */
    answered: Schema.Boolean,
  }),
  Schema.Struct({ op: Schema.Literal("answer"), ok: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("push") }),
  /** A new page proposed where a page already is. */
  Schema.Struct({ op: Schema.Literal("refused") }),
]);

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface PendingView {
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  readonly held: string | null;
}

interface ItemView {
  readonly id: string;
  readonly state: string;
  readonly choice: string | null;
}

interface NoticeView {
  readonly path: string;
  readonly summary: string;
  readonly coordinators: ReadonlyArray<string>;
}

interface FyiView {
  readonly body: string;
  readonly wiki: ReadonlyArray<string>;
}

interface Snap {
  readonly pending: ReadonlyArray<PendingView>;
  readonly items: ReadonlyArray<ItemView>;
  readonly files: Readonly<Record<string, string | null>>;
  readonly trailers: ReadonlyArray<string>;
  readonly clean: boolean;
  readonly synced: boolean;
  readonly notices: Readonly<Record<string, ReadonlyArray<NoticeView>>>;
  readonly fyis: Readonly<Record<string, ReadonlyArray<FyiView>>>;
}

interface State {
  proposed: Record<string, ProposalView>;
  keys: Record<string, string>;
  landed: Array<ProposalView>;
  rejected: Array<string>;
  latest: Record<string, string>;
  approvedHelds: Array<string>;
  /** Proposals approved on their own, while their item was still open. */
  individual: Array<string>;
  /** `path#heading` of each section that's the user's decision, and its text. */
  theirs: Record<string, string>;
}

const viewOf = (p: Proposal): ProposalView => ({
  id: p.id,
  path: p.path,
  kind: p.kind,
  text: p.text,
  heading: p.heading ?? null,
  state: p.state,
  held: p.held ?? null,
  by: p.by.coordinator,
  said: p.said !== undefined,
});

const makeRuntime = () => ManagedRuntime.make(layer({ files }));

interface App {
  readonly runtime: ReturnType<typeof makeRuntime>;
  readonly seed: string;
  readonly calls: { n: number; texts: number };
}

type Services = Layer.Success<ReturnType<typeof layer>>;

/** Runs one call under a `Random` seeded by the trial and the call's turn, so a replay makes the same ids. */
const on = <A, E>(app: App, effect: Effect.Effect<A, E, Services>) =>
  app.runtime.runPromise(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

const proposalOf = (
  app: App,
  a: Extract<Act, { op: "propose" }>,
): NewProposal => {
  const token = `T${app.calls.texts++}`;
  const by = { coordinator: coordinator(a.by) };

  const input: Mutable<NewProposal> =
    a.kind === "new-page"
      ? {
          path: wikiPath(`new/n${a.page}`),
          kind: "new-page",
          text: `---\ntitle: N${a.page}\n---\n\nBody ${token}`,
          why: "a new page",
          by,
        }
      : {
          path: wikiPath(`notes/p${a.page}`),
          kind: a.kind,
          heading: a.heading,
          text:
            a.kind === "decision"
              ? `Says: ${token}`
              : `Kind: fact\nSays: ${token}`,
          why: "it changed",
          by,
        };

  if (a.said) input.said = { quote: "Do that", where: "chat" };

  if (a.key !== null) input.key = a.key;

  if (a.urgent) input.urgent = true;

  return input;
};

const perform = async (app: App, a: Act): Promise<Reply> => {
  switch (a.op) {
    case "propose": {
      const input = proposalOf(app, a);

      const made = await on(
        app,
        Effect.flatMap(Wiki, (wiki) => wiki.propose(input)).pipe(
          Effect.catchTag("ProposalInvalid", (refused) =>
            Effect.succeed(refused),
          ),
        ),
      );

      if ("findings" in made) return { op: "refused" };

      return { op: "propose", key: a.key, proposal: viewOf(made) };
    }

    case "answer": {
      const result = await on(
        app,
        Effect.gen(function* () {
          const wiki = yield* Wiki;
          const held = yield* Held;

          const found = (yield* wiki.proposals()).find(
            (p) => p.id === a.proposal,
          );

          if (found?.held === undefined) return false;

          return Result.isSuccess(
            yield* Effect.result(
              held.answer({
                held: found.held,
                choice: a.choice,
                from: "dashboard",
              }),
            ),
          );
        }),
      );

      return { op: "answer", ok: result };
    }

    case "approve": {
      const result = await on(
        app,
        Effect.gen(function* () {
          const wiki = yield* Wiki;
          const held = yield* Held;

          const found = (yield* wiki.proposals()).find(
            (p) => p.id === a.proposal,
          );

          const item =
            found?.held === undefined
              ? undefined
              : yield* Effect.option(held.get({ held: found.held }));

          const answered =
            item !== undefined &&
            Option.isSome(item) &&
            item.value.state === "answered" &&
            item.value.answer?.choice === "approve";

          const done = yield* Effect.result(
            wiki.approve({ proposal: a.proposal }),
          );

          return {
            answered,
            approved: Result.isSuccess(done) ? done.success : undefined,
          };
        }),
      );

      return {
        op: "approve",
        proposal: a.proposal,
        held: result.approved?.held ?? null,
        ok: result.approved !== undefined,
        answered: result.answered,
      };
    }

    case "reject": {
      const result = await on(
        app,
        Effect.gen(function* () {
          const wiki = yield* Wiki;

          const done = yield* Effect.result(
            wiki.reject({ proposal: a.proposal }),
          );

          return Result.isSuccess(done) ? done.success.state : null;
        }),
      );

      return { op: "reject", proposal: a.proposal, state: result };
    }

    case "land": {
      const result = await on(
        app,
        Effect.gen(function* () {
          const wiki = yield* Wiki;

          return yield* Effect.result(
            wiki.land(
              a.mode === "batch"
                ? { batch: 1 }
                : a.mode === "named" && a.proposal !== null
                  ? { proposals: [a.proposal] }
                  : {},
            ),
          );
        }),
      );

      return Result.isSuccess(result)
        ? {
            op: "land",
            ok: true,
            proposals: result.success.proposals.map(viewOf),
          }
        : { op: "land", ok: false, proposals: [] };
    }

    case "push": {
      await on(app, a.allow ? allowPushes : refusePushes);

      return { op: "push" };
    }
  }
};

const wikiHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const app: App = {
      runtime: makeRuntime(),
      seed: ctx.seed.toString(),
      calls: { n: 0, texts: 0 },
    };

    await on(
      app,
      Effect.gen(function* () {
        const wiki = yield* Wiki;
        const infra = yield* Infra;

        for (const [path, who] of Object.entries(relies))
          for (const person of who)
            yield* wiki.rely({
              coordinator: coordinator(person),
              path: wikiPath(path),
            });

        yield* infra.setSettings(
          Struct.assign(yield* infra.settings(), {
            wikiBatch: { entries: 2, hours: 24 },
          }),
        );
      }),
    );

    return app;
  },
  act: (app, a) => perform(app, a),
  round: async (app, actions) => {
    const replies = new Map<number, Reply>();

    const run = async (index: number) => {
      const action = actions[index];

      if (action !== undefined) replies.set(index, await perform(app, action));
    };

    const indexes = actions.map((_, index) => index);

    const where = (test: (a: Act) => boolean) =>
      indexes.filter((index) => {
        const action = actions[index];

        return action !== undefined && test(action);
      });

    for (const index of where((a) => a.op === "push")) await run(index);

    await Promise.all(
      where((a) => a.op !== "push" && a.op !== "land").map(run),
    );

    for (const index of where((a) => a.op === "land")) await run(index);

    return actions.flatMap((_, index) => {
      const reply = replies.get(index);

      return reply === undefined ? [] : [reply];
    });
  },
  settle: async (app) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const waiting = await on(
        app,
        Effect.gen(function* () {
          const wiki = yield* Wiki;
          const held = yield* Held;

          const items = yield* held.list({
            kinds: ["wiki-change"],
            states: ["answered"],
            area: "all",
          });

          const answered = new Map(
            items.map((item) => [item.id, item.answer?.choice]),
          );

          return (yield* wiki.proposals()).some(
            (p) =>
              p.state === "held" &&
              p.held !== undefined &&
              answered.has(p.held),
          );
        }),
      );

      if (!waiting) return;

      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  },
  observe: async (app): Promise<Snap> =>
    on(
      app,
      Effect.gen(function* () {
        const wiki = yield* Wiki;
        const held = yield* Held;
        const coordinators = yield* Coordinators;
        const { checkout } = yield* Repos;

        const pending = (yield* wiki.proposals()).map((p): PendingView => ({
          id: p.id,
          kind: p.kind,
          state: p.state,
          held: p.held ?? null,
        }));

        const items = (yield* held.list({
          kinds: ["wiki-change"],
          states: ["open", "answered", "superseded", "withdrawn"],
          area: "all",
        }))
          .map((item): ItemView => ({
            id: item.id,
            state: item.state,
            choice: item.answer?.choice ?? null,
          }))
          .toSorted((a, b) => a.id.localeCompare(b.id));

        const contents: Record<string, string | null> = {};

        for (const name of tracked)
          contents[name] = (yield* read(`${name}.md`)) ?? null;

        const log = yield* git(["log", "--format=%B"], checkout);

        const trailers = [
          ...new Set(
            log
              .split("\n")
              .filter((line) => line.startsWith("Approved-by: held/")),
          ),
        ].toSorted();

        const notices: Record<string, Array<NoticeView>> = {};
        const fyis: Record<string, Array<FyiView>> = {};

        for (const person of people) {
          notices[person] = (yield* wiki.notices({
            coordinator: coordinator(person),
          })).map((n) => ({
            path: n.path,
            summary: n.summary,
            coordinators: [...n.coordinators].toSorted(),
          }));

          fyis[person] = (yield* coordinators.messages({
            coordinator: coordinator(person),
          }))
            .filter((m) => m.kind === "fyi" && m.to === person)
            .map((m) => ({ body: m.body, wiki: [...(m.wiki ?? [])] }));
        }

        return {
          pending,
          items,
          files: contents,
          trailers,
          clean: (yield* dirty) === "",
          synced: (yield* checkoutHead) === (yield* remoteHead),
          notices,
          fyis,
        };
      }),
    ),
  close: (app) => app.runtime.dispose(),
});

/** The text under `### <heading>`, and how many such headings the page has. */
const sectionOf = (markdown: string, heading: string) => {
  const lines = markdown.split("\n");
  const at = lines.findIndex((line) => line === `### ${heading}`);
  const count = lines.filter((line) => line === `### ${heading}`).length;

  if (at < 0) return { text: undefined, count };

  const rest = lines.slice(at + 1);
  const end = rest.findIndex((line) => /^#{1,3} /.test(line));

  return {
    text: (end < 0 ? rest : rest.slice(0, end)).join("\n").trim(),
    count,
  };
};

const tokenOf = (text: string) => /T\d+/.exec(text)?.[0] ?? "";

/** Whether the text names the token as a whole (T1 is not in T10). */
const names = (text: string, token: string) =>
  new RegExp(`\\b${token}\\b`).test(text);

export default test<Act, State, { wiki: typeof wikiHost }>({
  id: "wiki-proposals",
  maxSteps: 14,
  concurrency: 2,
  hosts: { wiki: wikiHost },
  state: () => ({
    proposed: {},
    keys: {},
    landed: [],
    rejected: [],
    latest: {},
    approvedHelds: [],
    individual: [],
    theirs: {
      "notes/p0#Alpha":
        "Kind: design decision, set by him on 2026-12-18\nSays: Original alpha.",
      "notes/p1#Alpha":
        "Kind: design decision, set by him on 2026-12-18\nSays: Original alpha.",
    },
  }),
  choices(w): Array<Choice<Act>> {
    const pending = w.snapshots.wiki?.pending ?? [];

    const proposals = people.flatMap((by) =>
      (["fix", "decision", "new-page"] as const).flatMap((kind) =>
        ([0, 1] as const).flatMap((pageIndex) =>
          [false, true].map((said) =>
            choice<Act>(
              {
                op: "propose",
                kind,
                page: pageIndex,
                heading:
                  headings[(pageIndex + people.indexOf(by)) % 3] ?? "Alpha",
                by,
                urgent: kind === "decision" && by === "machines",
                key: null,
                said,
              },
              kind === "fix" && !said ? 2 : 1,
            ),
          ),
        ),
      ),
    );

    const targeted = pending
      .slice(-5)
      .flatMap((p): Array<Choice<Act>> => [
        choice<Act>({ op: "approve", proposal: p.id }, 2),
        choice<Act>({ op: "reject", proposal: p.id }),
        choice<Act>({ op: "answer", proposal: p.id, choice: "approve" }, 2),
        choice<Act>({ op: "answer", proposal: p.id, choice: "reject" }),
        choice<Act>({ op: "land", mode: "named", proposal: p.id }),
      ]);

    return [
      ...proposals,
      choice<Act>({
        op: "propose",
        kind: "fix",
        page: 0,
        heading: "Beta",
        by: "upkeep",
        urgent: false,
        key: "k0",
        said: false,
      }),
      choice<Act>({
        op: "propose",
        kind: "decision",
        page: 1,
        heading: "Gamma",
        by: "kestrel",
        urgent: false,
        key: "k1",
        said: false,
      }),
      ...targeted,
      choice<Act>({ op: "land", mode: "all", proposal: null }, 4),
      choice<Act>({ op: "land", mode: "batch", proposal: null }),
      choice<Act>({ op: "push", allow: false }),
      choice<Act>({ op: "push", allow: true }, 2),
    ];
  },
  act(w, a) {
    w.hosts.wiki.send(a);
  },
  reply(w, sent, rawReply) {
    const raw = decodeReply(rawReply);

    switch (raw.op) {
      case "propose": {
        const known = raw.key === null ? undefined : w.state.keys[raw.key];

        if (raw.key !== null) {
          assert(
            known === undefined || known === raw.proposal.id,
            "a-repeated-key-is-one-proposal",
            `${raw.key}: ${known} then ${raw.proposal.id}`,
          );

          w.state.keys[raw.key] = raw.proposal.id;
        }

        w.state.proposed[raw.proposal.id] ??= raw.proposal;

        break;
      }

      case "land":
        for (const landed of raw.proposals) {
          assert(
            !w.state.landed.some((each) => each.id === landed.id),
            "a-proposal-lands-once",
            landed.id,
          );
          assert(
            landed.state === "landed",
            "landed-proposals-say-so",
            landed.id,
          );

          w.state.landed.push(landed);

          const key =
            landed.kind === "new-page"
              ? `page:${landed.path}`
              : `${landed.path}#${landed.heading ?? ""}`;

          w.state.latest[key] = landed.text;

          const theirs = w.state.theirs[key];

          if (theirs !== undefined && theirs !== landed.text.trim())
            assert(
              landed.said || landed.held !== null,
              "a-decision-of-the-users-never-changes-without-their-words-or-approval",
              `${landed.id} over ${key}: ${landed.text}`,
            );

          if (/^Kind: design decision, set by/m.test(landed.text))
            w.state.theirs[key] = landed.text.trim();
          else delete w.state.theirs[key];
        }

        break;

      case "reject":
        if (raw.state === "rejected") w.state.rejected.push(raw.proposal);

        break;

      case "approve":
        if (raw.ok && raw.held !== null) {
          if (raw.answered) w.state.approvedHelds.push(raw.held);
          else w.state.individual.push(raw.proposal);
        }

        break;

      case "refused":
        assert(
          sent.action.op === "propose" && sent.action.kind === "new-page",
          "only-a-new-page-over-a-page-is-refused",
          JSON.stringify(sent.action),
        );

        break;

      default:
        break;
    }
  },
  check(w) {
    const snap = w.snapshots.wiki;

    if (snap === undefined) return;

    expect(snap.clean, "a-failed-landing-leaves-the-checkout-clean").toEqual(
      true,
    );
    expect(snap.synced, "the-checkout-is-level-with-the-remote").toEqual(true);

    const items = new Map(snap.items.map((item) => [item.id, item]));
    const landedIds = new Set(w.state.landed.map((landed) => landed.id));
    const pendingIds = new Set(snap.pending.map((p) => p.id));

    for (const id of landedIds)
      assert(!pendingIds.has(id), "landed-is-not-pending", id);

    for (const held of w.state.approvedHelds)
      assert(
        items.get(held)?.choice === "approve",
        "approve-needs-his-answer",
        `${held} is ${JSON.stringify(items.get(held))}`,
      );

    for (const pending of snap.pending) {
      const item = pending.held === null ? undefined : items.get(pending.held);
      const own = w.state.individual.includes(pending.id);

      if (pending.state === "queued" && pending.held !== null)
        assert(
          item?.choice === "approve" || own,
          "a-queued-decision-change-was-approved",
          `${pending.id}: ${JSON.stringify(item)}`,
        );

      if (own)
        assert(
          pending.state !== "held",
          "approving-on-its-own-queues-the-proposal",
          pending.id,
        );

      if (item?.choice === "approve" && pending.state === "held")
        assert(false, "his-approve-queues-the-proposal", pending.id);

      if (item?.choice === "reject" && !own)
        assert(false, "his-reject-leaves-the-queue", pending.id);
    }

    for (const id of w.state.rejected)
      assert(!landedIds.has(id), "a-rejected-proposal-never-lands", id);

    const contents = Object.values(snap.files).filter((text) => text !== null);

    for (const proposal of Object.values(w.state.proposed)) {
      const token = tokenOf(proposal.text);

      if (
        contents.some(
          (text) => text.includes(`${token}\n`) || text.endsWith(token),
        )
      )
        assert(
          landedIds.has(proposal.id),
          "unlanded-text-never-reaches-the-checkout",
          `${proposal.id} (${proposal.kind}, ${proposal.state}) is in a file`,
        );
    }

    for (const landed of w.state.landed) {
      const made = w.state.proposed[landed.id];

      if (landed.held !== null)
        assert(
          (items.get(landed.held)?.choice === "approve" ||
            w.state.individual.includes(landed.id)) &&
            snap.trailers.includes(`Approved-by: held/${landed.held}`),
          "a-decision-change-lands-only-on-his-approve",
          `${landed.id}: ${JSON.stringify(items.get(landed.held))}`,
        );

      if (made?.state === "held")
        assert(
          landed.held !== null,
          "a-held-proposal-lands-with-its-item",
          landed.id,
        );
    }

    for (const [key, text] of Object.entries(w.state.latest)) {
      const [path = "", heading = ""] = key.startsWith("page:")
        ? [key.slice(5), ""]
        : key.split("#");

      const file = snap.files[path];

      if (key.startsWith("page:")) {
        expect(file ?? null, "a-new-page-is-the-latest-text").toEqual(
          text.endsWith("\n") ? text : `${text}\n`,
        );

        continue;
      }

      const found = sectionOf(file ?? "", heading);

      assert(
        found.count === 1,
        "a-heading-is-never-twice",
        `${key}: ${found.count}`,
      );
      expect(found.text ?? null, "a-landed-section-is-the-latest-text").toEqual(
        text.trim(),
      );
      assert(!(file ?? "").includes("Earlier"), "no-history-is-stacked", key);
    }

    for (const landed of w.state.landed) {
      const token = tokenOf(landed.text);

      const expected = reliesOn(landed.path).filter(
        (person) => person !== landed.by,
      );

      for (const person of people) {
        const mine = (snap.notices[person] ?? []).filter(
          (n) => n.path === landed.path && names(n.summary, token),
        );

        const fyis = (snap.fyis[person] ?? []).filter(
          (m) => names(m.body, token) && m.wiki.includes(landed.path),
        );

        const should = expected.includes(person) ? 1 : 0;

        expect(mine.length, `notified-once-${person}`).toEqual(should);
        expect(fyis.length, `one-fyi-${person}`).toEqual(should);

        for (const notice of mine)
          expect(
            notice.coordinators,
            "the-notice-names-every-relying-coordinator",
          ).toEqual([...expected].toSorted());
      }
    }
  },
});
