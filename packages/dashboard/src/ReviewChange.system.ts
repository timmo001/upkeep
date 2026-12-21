/**
 * The Review sheet's browser suite for a code review, over one held review of
 * a five-file change as the server keeps it (`held.detail`). It is a suite
 * of its own beside `Review.system.ts`, whose seed is a wiki batch: the
 * sheet opens on the first open review, so one seed holds one kind.
 *
 * It checks that the sheet draws the change, a list of its files (a quoted
 * name among them, as git writes one for a non-ASCII byte or a quote) with the
 * diff of every file beside it, each in a fold, a press of a file taking the
 * diff to its fold, and the facts above that, and that the answers
 * at the top are the item's four
 * answers as three controls: Approve & push (the accent one), Request changes
 * (one button that opens a note field with Resume and Start fresh) and Drop
 * (danger, apart). Each of them answers the item with its own choice, and
 * Request changes carries the note as the answer's text.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId, RepoSlug, RunId, SessionId } from "@upkeep/api/ids";
import * as Held from "@upkeep/api/held/Service";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";
import { serverView } from "./system-harness.ts";

const note = "Please also cover the empty case.";

/** The files as the sheet names them, with their paths as git writes them in a header, quoted when they hold non-ASCII bytes or a quote. */
const changes = [
  { name: "src/feature.ts", a: "a/src/feature.ts", b: "b/src/feature.ts" },
  {
    name: "src/feature.test.ts",
    a: "a/src/feature.test.ts",
    b: "b/src/feature.test.ts",
  },
  { name: "README.md", a: "a/README.md", b: "b/README.md" },
  {
    name: "café.txt",
    a: String.raw`"a/caf\303\251.txt"`,
    b: String.raw`"b/caf\303\251.txt"`,
  },
  {
    name: 'say "hi".txt',
    a: String.raw`"a/say \"hi\".txt"`,
    b: String.raw`"b/say \"hi\".txt"`,
  },
] as const;

const files = changes.map(({ name }) => name);

const patch = changes
  .map(
    ({ name, a, b }, index) =>
      `diff --git ${a} ${b}\n--- ${a}\n+++ ${b}\n@@ -1,2 +1,${3 + index} @@\n one\n+${name}\n two\n`,
  )
  .join("");

const reason = "It didn't land: `mise run check` failed: lint says no";

const seed = Effect.gen(function* () {
  const held = yield* Held.Service;

  // Held again after Approve failed: the error is in the change, and Approve isn't what it recommends
  yield* held.hold({
    kind: "review",
    coordinator: CoordinatorId.make("general"),
    title: "Review: change to acme/app",
    summary: `${reason}\n\nAdded the feature`,
    choices: [
      { id: "approve", label: "Approve & push" },
      { id: "revise-resume", label: "Request changes (resume the builder)" },
      { id: "revise-fresh", label: "Request changes (start fresh)" },
      { id: "drop", label: "Drop" },
    ],
    recommendation: "revise-resume",
    about: { repo: RepoSlug.make("acme/app"), run: RunId.make("run_settle") },
    detail: {
      session: SessionId.make("ses_builder"),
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
      error: reason,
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
  /** The error the item was held again with, as the sheet says it, and the agent's summary under it. */
  error: Schema.NullOr(Schema.String),
  errorFirst: Schema.Boolean,
  summary: Schema.NullOr(Schema.String),
  recommended: Schema.NullOr(Schema.String),
  recommendsApprove: Schema.Boolean,
  /** Where the focus is: the heading, a file's panel, an answer in the footer, anything else, or nowhere. */
  focus: Schema.String,
  /** What the last j or k did: the key, and the index of the file panel the focus was on and the one it moved to (-1 for none). */
  moved: Schema.NullOr(
    Schema.Struct({
      key: Schema.String,
      from: Schema.Number,
      to: Schema.Number,
    }),
  ),
  /** The session and the run in the facts are buttons that open them. */
  opens: Schema.Array(Schema.String),
  /** The file picked as the list marks it, as the address names it. */
  picked: Schema.NullOr(Schema.String),
  addressed: Schema.NullOr(Schema.String),
  /** The files the diff has a fold for, in order, and the one it was last taken to. */
  folds: Schema.Array(Schema.String),
  revealed: Schema.NullOr(Schema.String),
  /** Whether the summary (the facts) is drawn above the diff, in the page beside the list. */
  summaryAbove: Schema.Boolean,
  /** What the last press of a file found: the file, the one picked after, and the one the diff was taken to; null before one. */
  pickPress: Schema.NullOr(
    Schema.Struct({
      path: Schema.String,
      picked: Schema.NullOr(Schema.String),
      revealed: Schema.NullOr(Schema.String),
    }),
  ),
});

type DriveAct =
  | { readonly kind: "look" }
  | { readonly kind: "approve" }
  | { readonly kind: "drop" }
  | { readonly kind: "file"; readonly index: number }
  | { readonly kind: "key"; readonly key: "j" | "k" }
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

      const active = root?.activeElement ?? null;

      const fileIndex = (element: Element | null) =>
        [...(root?.querySelectorAll("[data-files] > li") ?? [])].findIndex(
          (li) => element !== null && li.contains(element),
        );

      const marked = root?.host.getAttribute("data-test-moved")?.split("|");

      const recommended =
        root?.querySelector("[data-recommendation]")?.textContent?.trim() ??
        null;

      const content = root?.querySelector("gw-markdown");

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
        error: root?.querySelector("[data-error]")?.textContent?.trim() ?? null,
        errorFirst:
          root
            ?.querySelector("[data-error]")
            ?.nextElementSibling?.matches("[data-facts]") === true,
        summary:
          content != null && "content" in content
            ? String(content.content)
            : null,
        recommended,
        recommendsApprove: recommended?.includes("Approve") === true,
        focus:
          active === null
            ? "none"
            : active.matches("[data-title]")
              ? "heading"
              : active.closest("[data-footer]") !== null
                ? "answer"
                : fileIndex(active) !== -1
                  ? "file"
                  : "other",
        moved:
          marked?.length === 2
            ? {
                key: marked[0] ?? "",
                from: Number(marked[1]),
                to: fileIndex(active),
              }
            : null,
        opens: [
          ...(root?.querySelectorAll("[data-facts] [data-open]") ?? []),
        ].map((each) => each.getAttribute("data-open") ?? ""),
        picked:
          root
            ?.querySelector("[data-files] > li[aria-current=true]")
            ?.getAttribute("data-file") ?? null,
        addressed: new URL(location.href).searchParams.get("change"),
        folds: [
          ...(root
            ?.querySelector("upkeep-diff")
            ?.shadowRoot?.querySelectorAll("details[data-name]") ?? []),
        ].map((each) => each.getAttribute("data-name") ?? ""),
        revealed:
          root?.querySelector("upkeep-diff")?.getAttribute("data-revealed") ??
          null,
        summaryAbove:
          ((root
            ?.querySelector("[data-summary]")
            ?.compareDocumentPosition(
              root.querySelector("[data-diff]") ?? root,
            ) ?? 0) &
            Node.DOCUMENT_POSITION_FOLLOWING) !==
          0,
        pickPress:
          document.body.dataset["pickPress"] === undefined
            ? null
            : {
                path: document.body.dataset["pickPress"],
                picked:
                  root
                    ?.querySelector("[data-files] > li[aria-current=true]")
                    ?.getAttribute("data-file") ?? null,
                revealed:
                  root
                    ?.querySelector("upkeep-diff")
                    ?.getAttribute("data-revealed") ?? null,
              },
      };
    }),
  drive: (page, action) =>
    page.evaluate(
      ({ act, text }) => {
        const root = document
          .querySelector("upkeep-app")
          ?.shadowRoot?.querySelector("upkeep-review")?.shadowRoot;

        if (act.kind !== "file") delete document.body.dataset["pickPress"];

        if (act.kind === "look") return;

        if (act.kind === "file") {
          const row = root?.querySelectorAll("[data-files] > li")[act.index];

          if (!(row instanceof HTMLElement)) return;

          row.click();

          document.body.dataset["pickPress"] =
            row.getAttribute("data-file") ?? "";

          return;
        }

        if (act.kind === "key") {
          const fileIndex = () =>
            [...(root?.querySelectorAll("[data-files] > li") ?? [])].findIndex(
              (li) =>
                root?.activeElement != null && li.contains(root.activeElement),
            );

          const from = fileIndex();

          (
            root?.activeElement ?? root?.querySelector("[data-title]")
          )?.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: act.key,
              bubbles: true,
              composed: true,
            }),
          );

          // The sheet moves the focus once it has updated; the next look reads where it went
          root?.host.setAttribute("data-test-moved", `${act.key}|${from}`);

          return;
        }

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
          step(drive<DriveAct, never>({ kind: "key", key: "j" })),
          step(drive<DriveAct, never>({ kind: "key", key: "k" })),
          ...files.map((_file, index) =>
            step(drive<DriveAct, never>({ kind: "file", index })),
          ),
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
      expect(view.files, "a-panel-for-each-file").toEqual(files);
      expect(view.footer, "the-footer-is-approve-request-changes-drop").toEqual(
        ["approve", "note", "drop"],
      );
      expect(
        view.approve,
        "approve-isnt-the-accent-one-when-held-again",
      ).toEqual("filled");
      expect(view.drop, "drop-is-danger").toEqual("danger");

      // The sheet is a wide one (60rem or more): the files are a list, and the page beside it has the summary above the diff of every file, each in a fold, and the address names the one picked
      expect(view.picked !== null, "a-file-is-always-picked").toEqual(true);
      expect(view.folds, "the-diff-has-a-fold-for-each-file").toEqual(files);
      expect(view.addressed, "the-address-names-the-picked-file").toEqual(
        view.picked,
      );
      expect(view.summaryAbove, "the-summary-is-above-the-diff").toEqual(true);

      if (view.pickPress !== null) {
        expect(view.pickPress.picked, "a-pressed-file-is-picked").toEqual(
          view.pickPress.path,
        );
        expect(
          view.pickPress.revealed,
          "a-pressed-file-takes-the-diff-to-its-fold",
        ).toEqual(view.pickPress.path);
      }

      // Why it didn't land is the first thing in the change, the agent's summary stays under it
      expect(view.error, "a-held-again-review-shows-its-error").toEqual(reason);
      expect(view.errorFirst, "the-error-is-above-the-facts").toEqual(true);
      expect(view.summary, "the-agents-summary-is-still-shown").toEqual(
        "Added the feature",
      );
      expect(
        view.recommendsApprove,
        "the-recommendation-is-no-longer-approve",
      ).toEqual(false);
      expect(view.opens, "the-session-and-run-open-from-the-facts").toEqual([
        "session",
        "run",
      ]);

      // Opening the sheet never puts the focus on an answer: Enter there would push, drop or send
      expect(
        view.focus === "answer",
        "the-focus-never-lands-on-an-answer",
      ).toEqual(false);

      // j and k move between the file panels, as they do between proposals
      if (view.moved !== null) {
        const last = files.length - 1;
        const forward = view.moved.key === "j";

        const target =
          view.moved.from === -1
            ? forward
              ? 0
              : last
            : view.moved.from + (forward ? 1 : -1);

        const expected = target < 0 || target > last ? view.moved.from : target;

        expect(view.moved.to, "j-and-k-move-between-file-panels").toEqual(
          expected,
        );
      }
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
