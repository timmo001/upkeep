/**
 * The Review sheet's browser suite for a drift rebase held for review, over
 * one held review as the server keeps it for a branch rebased over a parent that
 * moved: the three parent commits it picked up, 57 replayed commits that came
 * out as they were (a count), and the range-diff of the one that didn't. The
 * sheet draws the commits picked up and the count, the one commit that changed
 * as its only "file", and no list of the branch's 58 commits.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId, RepoSlug, RunId } from "@upkeep/api/ids";
import * as Held from "@upkeep/api/held/Service";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";

const from = "1111111111111111111111111111111111111111";
const to = "4444444444444444444444444444444444444444";

const picked = [
  { sha: "2222222222222222222222222222222222222222", subject: "Move the bar" },
  { sha: "3333333333333333333333333333333333333333", subject: "Mend the baz" },
  { sha: to, subject: "Bump the foo" },
];

const label = "a525dacc Own three";

const because =
  "The review wants a look at how the Own three conflict was resolved.";

const patch = `diff --git a/${label} b/${label}\n--- a/${label}\n+++ b/${label}\n@@ -1,2 +1,3 @@ Own three\n one\n+parent\n two\n`;

const seed = Effect.gen(function* () {
  const held = yield* Held.Service;

  yield* held.hold({
    kind: "review",
    coordinator: CoordinatorId.make("general"),
    title: "Review: change to acme/app",
    summary: "Rebased follow onto main",
    choices: [
      { id: "approve", label: "Approve & push" },
      { id: "drop", label: "Drop" },
    ],
    recommendation: "approve",
    about: { repo: RepoSlug.make("acme/app"), run: RunId.make("run_drift") },
    detail: {
      repo: RepoSlug.make("acme/app"),
      branch: "follow",
      base: "0123456789abcdef0123456789abcdef01234567",
      commits: [
        {
          sha: "89abcdef0123456789abcdef0123456789abcdef",
          subject: "Own three",
        },
      ],
      patch,
      reason: "Keep follow on main",
      agentSummary: "Rebased follow onto main",
      rebase: {
        parent: "main",
        from,
        to,
        picked,
        pickedCount: 501,
        replayed: 58,
        unchanged: 57,
        changed: [
          {
            was: {
              sha: "9821c903cfc885b2bdc943cbdcbf2a0ca8cff58e",
              subject: "Own three",
            },
            now: {
              sha: "a525dacce98b7959901ed59c56bd1916da3e1925",
              subject: "Own three",
            },
          },
        ],
        added: [],
        dropped: [],
        droppedUpstream: 2,
        droppedRegenerate: 1,
      },
      heldBecause: because,
    },
  });
});

const observe = Effect.gen(function* () {
  const all = yield* (yield* Held.Service).list({
    states: ["open"],
    kinds: ["review"],
  });

  return { open: all.length };
});

const ViewSchema = Schema.Struct({
  present: Schema.Boolean,
  /** The commits picked up as the facts list them, and what they say of the replayed ones. */
  picked: Schema.Array(Schema.String),
  replayed: Schema.NullOr(Schema.String),
  /** The count the picked-up commits are folded into, what is left out, and why it is held, which comes first. */
  caughtUp: Schema.NullOr(Schema.String),
  leftOut: Schema.Array(Schema.String),
  because: Schema.NullOr(Schema.String),
  /** The facts' own list of commits, which a rebase doesn't have. */
  commits: Schema.Number,
  files: Schema.Array(Schema.String),
  folds: Schema.Array(Schema.String),
  heading: Schema.NullOr(Schema.String),
});

export default sheetTest<
  { readonly kind: "look" },
  never,
  typeof ViewSchema.Type
>({
  id: "review-rebase",
  maxSteps: 1,
  sheet: "review",
  seed,
  observe,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-review")?.shadowRoot;

      return {
        present: root != null,
        picked: [...(root?.querySelectorAll("[data-picked] > li") ?? [])].map(
          (li) => li.textContent?.replace(/\s+/g, " ").trim() ?? "",
        ),
        replayed:
          root?.querySelector("[data-replayed]")?.textContent?.trim() ?? null,
        caughtUp:
          root
            ?.querySelector("[data-picked-count]")
            ?.textContent?.replace(/\s+/g, " ")
            .trim() ?? null,
        leftOut: [...(root?.querySelectorAll("[data-dropped] li") ?? [])].map(
          (li) => li.textContent?.replace(/\s+/g, " ").trim() ?? "",
        ),
        because:
          root?.querySelector("[data-held-because]")?.textContent?.trim() ??
          null,
        commits:
          root?.querySelectorAll("[data-commits]:not([data-picked])").length ??
          0,
        files: [...(root?.querySelectorAll("[data-files] > li") ?? [])].map(
          (li) => li.getAttribute("data-file") ?? "",
        ),
        folds: [
          ...(root
            ?.querySelector("upkeep-diff")
            ?.shadowRoot?.querySelectorAll("details[data-name]") ?? []),
        ].map((each) => each.getAttribute("data-name") ?? ""),
        heading:
          root?.querySelector("[data-files-heading]")?.textContent?.trim() ??
          null,
      };
    }),
  drive: async () => {},
  choices: () => [
    step(drive<{ readonly kind: "look" }, never>({ kind: "look" })),
  ],
  check: (w, _snap, view) => {
    if (!view.present) return;

    expect(
      view.picked.length,
      "the-newest-picked-up-commits-are-named",
    ).toEqual(picked.length);
    expect(view.caughtUp, "the-picked-up-commits-are-a-count").toEqual(
      "Caught up with 501 commits from main",
    );
    expect(view.because, "the-card-says-why-it-is-held-first").toEqual(because);
    expect(view.leftOut, "the-left-out-commits-are-told-by-kind").toEqual([
      "2 already upstream with the same patch",
      "1 of the bot's regenerate commits, which the parent rebuilds",
    ]);
    expect(view.picked[0], "a-picked-commit-is-its-sha-and-subject").toEqual(
      "22222222 Move the bar",
    );
    expect(view.replayed, "the-replayed-ones-are-a-count").toEqual(
      "57 replayed unchanged · 1 changed",
    );
    expect(view.commits, "no-list-of-the-branchs-commits").toEqual(0);
    expect(view.files, "only-the-changed-commit-is-a-file").toEqual([label]);
    expect(view.folds, "the-diff-has-a-fold-for-it").toEqual([label]);
    expect(view.heading, "the-list-says-commits-not-files").toEqual(
      "1 commit changed",
    );
  },
});
