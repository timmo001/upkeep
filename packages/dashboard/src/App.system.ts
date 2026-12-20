/**
 * The App suite: the page as the Android app opens it. The app keeps the
 * token the phone was paired with in its own storage and answers the page's
 * `token` and `clearToken` over its bridge, so here `localStorage` starts
 * empty and a stand-in bridge (`appInitScript`) holds the token, as the app
 * does. The page must ask for it and keep it before it connects, which the
 * other suites, seeding `localStorage` themselves, can't show.
 *
 * Actions: resize, and Sign out, which the page confirms and then reloads on.
 * Invariants: the page asked the app for its token; until signed out the
 * token is in the page's storage, the server answers it (`page-authenticated`)
 * and the chat is loaded, with no skeleton and no pairing note; once the app
 * was told to clear its token, a reload leaves the page unpaired, with no
 * token, and its chat says so rather than showing skeleton bars forever.
 */
import { expect } from "@anomaly/tear/mbt";
import { Schema } from "effect";
import { drive, sheetTest, step } from "./search/suite.ts";
import { appInitScript, signOutStage } from "./system-harness.ts";

const ViewSchema = Schema.Struct({
  /** The chat's title once it has loaded; empty before. */
  title: Schema.String,
  skeleton: Schema.Boolean,
  banner: Schema.NullOr(Schema.String),
});

type Action = { readonly kind: "sign-out" };

export default sheetTest<Action, never, typeof ViewSchema.Type>({
  id: "app",
  maxSteps: 4,
  initScript: appInitScript,
  view: ViewSchema,
  look: (page) =>
    page.evaluate(() => {
      const chat = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-chat")?.shadowRoot;

      return {
        title: chat?.querySelector("header.bar h2")?.textContent?.trim() ?? "",
        skeleton: chat?.querySelector("[data-skeleton]") != null,
        banner:
          chat?.querySelector("[data-banner]")?.getAttribute("data-banner") ??
          null,
      };
    }),
  drive: async (page) => {
    // Pressing the header's Sign out, then the popover's, as a person does
    await page.evaluate(() => {
      const header = document
        .querySelector("upkeep-app")
        ?.shadowRoot?.querySelector("upkeep-header")?.shadowRoot;

      const press = (selector: string) => {
        const button = header?.querySelector(selector);

        if (button instanceof HTMLElement) button.click();
      };

      press("[data-sign-out]");
      press("gw-popover gw-button[value='sign-out']");
    });
  },
  choices: (_w, snap) => [
    step({ page: { kind: "resize", to: "phone" } }),
    step({ page: { kind: "resize", to: "wide" } }),
    ...(signOutStage(snap) === "none"
      ? [step(drive<Action, never>({ kind: "sign-out" }))]
      : []),
  ],
  check: (_w, snap, view) => {
    expect(
      snap.bridgeCalls.includes("token"),
      "the-page-asks-the-app-for-its-token",
    ).toEqual(true);

    const stage = signOutStage(snap);

    if (stage !== "none") {
      expect(snap.tokenStored, "signing-out-leaves-no-token").toEqual(false);

      // Until the page has reloaded it is still what it was
      if (stage === "pending") return;

      expect(view.banner, "an-unpaired-chat-says-so").toEqual("unpaired");
      expect(view.skeleton, "an-unpaired-chat-shows-no-skeleton").toEqual(
        false,
      );

      return;
    }

    expect(snap.tokenStored, "the-apps-token-is-kept-by-the-page").toEqual(
      true,
    );

    expect(view.title !== "", "the-chat-loads").toEqual(true);
    expect(view.skeleton, "a-loaded-chat-shows-no-skeleton").toEqual(false);
    expect(view.banner, "a-paired-chat-has-no-banner").toEqual(null);
  },
});
