/**
 * The Review sheet in a browser that isn't paired: it says so, and how to pair
 * it, instead of loading for ever, and goes on to the item its link names once
 * it is.
 */
import { expect } from "@anomaly/tear/mbt";
import { CoordinatorId } from "@upkeep/api/ids";
import * as Held from "@upkeep/api/held/Service";
import { Effect, Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";
import { initScript, serverView } from "./system-harness.ts";
import { tokenKey } from "./shell/token.ts";

const seed = Effect.gen(function* () {
  const held = yield* Held.Service;

  yield* held.hold({
    kind: "review",
    coordinator: CoordinatorId.make("general"),
    title: "Review: change to acme/app",
    summary: "Added the feature",
    choices: [{ id: "drop", label: "Drop" }],
    about: {},
  });
});

const ServerView = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const observe = Effect.gen(function* () {
  const held = yield* Held.Service;

  return { items: (yield* held.list({})).map(({ id }) => ({ id })) };
});

const ViewSchema = Schema.Struct({
  present: Schema.Boolean,
  paired: Schema.Boolean,
  said: Schema.NullOr(Schema.String),
  loading: Schema.Boolean,
  held: Schema.NullOr(Schema.String),
  heading: Schema.NullOr(Schema.String),
});

type DriveAct =
  { readonly kind: "open"; readonly held: string } | { readonly kind: "pair" };

export default sheetTest<DriveAct, never, typeof ViewSchema.Type>({
  id: "review-signed-out",
  maxSteps: 2,
  sheet: "review",
  signedOut: true,
  // Unpaired until the trial pairs it, which a reload keeps
  initScript: `${initScript}
    if (sessionStorage.getItem("test.paired") === null) localStorage.removeItem(${JSON.stringify(tokenKey)});`,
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
        paired: sessionStorage.getItem("test.paired") !== null,
        said:
          root?.querySelector("[data-unpaired]")?.textContent?.trim() ?? null,
        loading: root?.querySelector("gw-skeleton-lines") != null,
        held: new URL(location.href).searchParams.get("held"),
        heading: root?.querySelector("h2")?.textContent?.trim() ?? null,
      };
    }),
  // Left to load by itself: its replies arrive once the step is over
  drive: (page, action) =>
    action.kind === "open"
      ? page.evaluate((held) => {
          setTimeout(() => {
            location.search = `${location.search}&held=${held}`;
          });
        }, action.held)
      : page.evaluate(() => {
          sessionStorage.setItem("test.paired", "yes");
          setTimeout(() => location.reload());
        }),
  settling: (view) => !view.present,
  choices: (w, _snap, view) => {
    if (view.paired) return [];

    const [item] = serverView(w, ServerView).items;

    return view.held === null && item !== undefined
      ? [step(drive<DriveAct, never>({ kind: "open", held: item.id }))]
      : [step(drive<DriveAct, never>({ kind: "pair" }))];
  },
  check(_w, _snap, view) {
    if (view.paired) {
      expect(view.said, "paired-says-nothing-of-it").toEqual(null);
      expect(
        view.heading?.includes("change to acme/app"),
        "goes-on-to-the-same-item",
      ).toEqual(true);
    } else if (view.present) {
      expect(
        view.said?.includes("upkeep.token"),
        "signed-out-says-how-to-pair",
      ).toEqual(true);
      expect(view.loading, "never-a-skeleton-signed-out").toEqual(false);
    }
  },
});
