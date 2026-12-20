/**
 * The Review sheet's browser suite for a code review, over one held review of
 * a three-file change as the server keeps it (`held.detail`). It is a suite
 * of its own beside `Review.system.ts`, whose seed is a wiki batch: the
 * sheet opens on the first open review, so one seed holds one kind.
 *
 * It checks that the sheet draws the change, a folded panel for each of its
 * files with the facts above them, and that the footer is the item's four
 * answers as three controls: Approve & push (the accent one), Request changes
 * (one button that opens a note field with Resume and Start fresh) and Drop
 * (danger, apart). Each of them answers the item with its own choice, and
 * Request changes carries the note as the answer's text.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import * as Held from "@upkeep/api/held/Service";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";
import { serverView } from "./system-harness.ts";

const note = "Please also cover the empty case.";

const files = ["src/feature.ts", "src/feature.test.ts", "README.md"] as const;

const patch = files
  .map(
    (path, index) =>
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,2 +1,${3 + index} @@\n one\n+${path}\n two\n`,
  )
  .join("");

const seed = Effect.gen(function* () {
  const held = yield* Held.Service;

  yield* held.hold({
    kind: "review",
    coordinator: CoordinatorId.make("general"),
    title: "Review: change to acme/app",
    summary: "Added the feature",
    choices: [
      { id: "approve", label: "Approve & push" },
      { id: "revise-resume", label: "Request changes (resume the builder)" },
      { id: "revise-fresh", label: "Request changes (start fresh)" },
      { id: "drop", label: "Drop" },
    ],
    recommendation: "approve",
    about: { repo: RepoSlug.make("acme/app") },
    detail: {
      repo: RepoSlug.make("acme/app"),
      branch: "main",
      base: "0123456789abcdef0123456789abcdef01234567",
      commits: [
        {
          sha: "89abcdef0123456789abcdef0123456789abcdef",
          subject: "Add the feature",
        },
      ],
      patch,
      reason: "Make the feature",
      agentSummary: "Added the feature",
    },
  });
});

const ServerView = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      state: Schema.String,
      choice: Schema.optionalKey(Schema.String),
      text: Schema.optionalKey(Schema.String),
    }),
  ),
});

const observe = Effect.gen(function* () {
  const all = yield* (yield* Held.Service).list({
    states: ["open", "answered"],
    kinds: ["review"],
  });

  return {
    items: all.map((each) => ({
      state: each.state,
      ...(each.answer?.choice !== undefined && { choice: each.answer.choice }),
      ...(each.answer?.text !== undefined && { text: each.answer.text }),
    })),
  };
});

const ViewSchema = Schema.Struct({
  present: Schema.Boolean,
  facts: Schema.Boolean,
  files: Schema.Array(Schema.String),
  /** The answers in the footer, in order, with the one button for Request changes named `note`. */
  footer: Schema.Array(Schema.String),
  approve: Schema.NullOr(Schema.String),
  drop: Schema.NullOr(Schema.String),
  /** The sheet the address says is open: a file panel's toggle must not close it. */
  sheet: Schema.NullOr(Schema.String),
});

type DriveAct =
  | { readonly kind: "look" }
  | { readonly kind: "approve" }
  | { readonly kind: "drop" }
  | { readonly kind: "request"; readonly choice: string };

export default sheetTest<DriveAct, never, typeof ViewSchema.Type>({
  id: "review-change",
  maxSteps: 2,
  sheet: "review",
  seed,
  observe,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const root = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-review")?.shadowRoot;

      const answers = [
        ...(root?.querySelectorAll(
          "[data-footer] > [data-answer], [data-footer] > [data-answer-note]",
        ) ?? []),
      ];

      const named = (name: string) =>
        root
          ?.querySelector(`[data-footer] [data-answer=${name}]`)
          ?.getAttribute(name === "approve" ? "appearance" : "variant") ?? null;

      return {
        present: root != null,
        facts: root?.querySelector("gw-facts[data-facts]") != null,
        files: [...(root?.querySelectorAll("[data-files] > li") ?? [])].map(
          (li) => li.getAttribute("data-file") ?? "",
        ),
        footer: answers.map((each) =>
          each.hasAttribute("data-answer-note")
            ? "note"
            : (each.getAttribute("data-answer") ?? ""),
        ),
        approve: named("approve"),
        drop: named("drop"),
        sheet: new URL(location.href).searchParams.get("sheet"),
      };
    }),
  drive: (page, action) =>
    page.evaluate(
      ({ act, text }) => {
        const root = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-review")?.shadowRoot;

        if (act.kind === "look") return;

        if (act.kind !== "request") {
          const button = root?.querySelector(
            `[data-footer] [data-answer=${act.kind}]`,
          );

          if (button instanceof HTMLElement) button.click();

          return;
        }

        const noteRoot = root?.querySelector("upkeep-review-note")?.shadowRoot;
        const open = noteRoot?.querySelector("[data-note]");

        if (open instanceof HTMLElement) open.click();

        const field = noteRoot?.querySelector("[data-note-text]");

        if (field instanceof HTMLElement) {
          Object.assign(field, { value: text });
          field.dispatchEvent(new Event("input", { bubbles: true }));
        }

        const submit = noteRoot?.querySelector(`[data-choice=${act.choice}]`);

        if (submit instanceof HTMLElement) submit.click();
      },
      { act: action, text: note },
    ),
  choices: (_w, _snap, view) => [
    // A step that only looks gives the sheet a turn to draw before anything is pressed
    step(drive<DriveAct, never>({ kind: "look" })),
    ...(view.present && view.footer.length > 0
      ? [
          step(drive<DriveAct, never>({ kind: "approve" })),
          step(drive<DriveAct, never>({ kind: "drop" })),
          step(
            drive<DriveAct, never>({
              kind: "request",
              choice: "revise-resume",
            }),
          ),
          step(
            drive<DriveAct, never>({ kind: "request", choice: "revise-fresh" }),
          ),
        ]
      : []),
  ],
  check: (w, _snap, view) => {
    const server = serverView(w, ServerView);
    const open = server.items.some((each) => each.state === "open");

    if (open)
      expect(view.sheet, "the-sheet-stays-open-while-the-item-is-open").toEqual(
        "review",
      );

    if (view.present && open) {
      expect(view.facts, "the-change-draws-its-facts").toEqual(true);
      expect(view.files, "a-panel-for-each-file").toEqual([...files]);
      expect(view.footer, "the-footer-is-approve-request-changes-drop").toEqual(
        ["approve", "note", "drop"],
      );
      expect(view.approve, "approve-is-the-accent-one").toEqual("accent");
      expect(view.drop, "drop-is-danger").toEqual("danger");
    }

    for (const each of server.items) {
      if (each.state !== "answered") continue;

      expect(
        each.choice === undefined
          ? "none"
          : ["approve", "drop", "revise-resume", "revise-fresh"].includes(
                each.choice,
              )
            ? "item's own"
            : each.choice,
        "an-answer-is-one-of-the-items-choices",
      ).toEqual("item's own");

      if (each.choice?.startsWith("revise") === true)
        expect(each.text, "request-changes-carries-the-note").toEqual(note);
    }
  },
});
