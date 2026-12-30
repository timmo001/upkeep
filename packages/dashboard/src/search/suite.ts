/**
 * What the C3 suites (Decisions, Work, Settings and Header) share beyond the
 * dashboard harness: a page host that is the harness's own page, with its
 * authentication, error recording and counters, plus the area's actions and
 * a look at the sheet's drawn rows. The harness's page can only resize the
 * window and open a sheet through the command menu (`PageAction`) and read counters,
 * so a suite that checks what a sheet shows or lets a person answer, edit or
 * save needs these two hooks:
 *
 * - `drive` performs the area's own actions (`{ page: { kind: "drive", ... } }`)
 *   with events dispatched from script, never a real press, so the page's
 *   `inputs` stays 0 and an open stream (`held.changes`, `work.changes`)
 *   keeps reaching it; Tear-browser stops open streams after a real press.
 * - `look` reads the drawn sheet into plain data, decoded as `view` and
 *   handed to `choices` and `check` beside the harness's own snapshot.
 *
 * The sheet opens at the page's first load (`?sheet=<id>`), so no press is
 * needed to see it. The server's seeds, actions and view are the harness's.
 */
import { choice as pick, test, type Choice } from "@anomaly/tear/mbt";
import { browser, type Page } from "@anomaly/tear-browser";
import {
  links as systemLinks,
  serverHost,
  services,
  type ServerOptions,
} from "@upkeep/system-test/harness";
import { Schema } from "effect";
import {
  checkEverywhere,
  decodeSnap,
  type DashboardWorld,
  type PageAction,
  page,
  pageUrl,
  type Snap,
} from "../system-harness.ts";

/** One of the area's own actions, as the page host carries it. */
export interface Drive<A> {
  readonly kind: "drive";
  readonly action: A;
}

export type Step<A, S> = { page: PageAction | Drive<A> } | { server: S };

/** A step the model may take. */
export const step = <A, S>(action: Step<A, S>): Choice<Step<A, S>> =>
  pick(action);

/** One of the area's own page actions as a step. */
export const drive = <A, S>(action: A): Step<A, S> => ({
  page: { kind: "drive", action },
});

export interface SheetSuite<A, S, V> {
  readonly id: string;
  readonly maxSteps: number;
  /** How far time runs by itself after each step, for a server with timers to meet. */
  readonly horizonMs?: number;
  /** The sheet that opens with the page, by its id in the registry. */
  readonly sheet?: string;
  /** The page's own initial script, where it isn't the harness's (which holds the token in `localStorage`). */
  readonly initScript?: string;
  /** For an area whose page starts unpaired, and says so until it's paired. */
  readonly signedOut?: boolean;
  readonly seed?: ServerOptions<S>["seed"];
  readonly act?: ServerOptions<S>["act"];
  readonly observe?: ServerOptions<S>["observe"];
  /** What `look` reads, as plain JSON. */
  readonly view: Schema.Codec<V>;
  /** Reads the drawn sheet; runs in the page, so it can use nothing from this file. */
  readonly look: (page: Page) => Promise<V>;
  /** Carries out one of the area's actions on the page, by events dispatched from script. */
  readonly drive: (page: Page, action: A) => Promise<void>;
  readonly choices: (
    w: DashboardWorld,
    snap: Snap,
    view: V,
  ) => Array<Choice<Step<A, S>>>;
  /** Whether the page is between loads, so this step has nothing to check. */
  readonly settling?: (view: V) => boolean;
  readonly check: (w: DashboardWorld, snap: Snap, view: V) => void;
}

/** The harness's page options, which this host extends rather than repeats. */
const base = page.platform().options;

export const sheetTest = <A, S = never, V = never>(
  suite: SheetSuite<A, S, V>,
) => {
  const decodePage = Schema.decodeUnknownSync(
    Schema.Struct({ view: suite.view }),
  );

  const host = browser<void, PageAction | Drive<A>, Snap & { view: V }>({
    ...base,
    ...(suite.initScript !== undefined && { initScript: suite.initScript }),
    url: (ctx) => pageUrl(ctx.urls["server"], suite.sheet),
    act: async (current, action, ctx, app) => {
      await current.evaluate(() => {
        delete document.documentElement.dataset["tearHit"];
      });

      if (action.kind === "drive") return suite.drive(current, action.action);

      return base.act?.(current, action, ctx, app);
    },
    observe: async (current, ctx, app) => {
      const harness = await base.observe?.(current, ctx, app);

      return { ...decodeSnap(harness), view: await suite.look(current) };
    },
  });

  return test<Step<A, S>>({
    id: suite.id,
    maxSteps: suite.maxSteps,
    horizonMs: suite.horizonMs ?? 60,
    hosts: {
      page: host,
      server: serverHost<S>({
        ...(suite.seed !== undefined && { seed: suite.seed }),
        ...(suite.act !== undefined && { act: suite.act }),
        ...(suite.observe !== undefined && { observe: suite.observe }),
      }),
    },
    services,
    links: { server: systemLinks.server, page: ["server"] },
    choices: (w) =>
      suite.choices(
        w,
        decodeSnap(w.snapshots["page"]),
        decodePage(w.snapshots["page"]).view,
      ),
    check(w) {
      const snap = decodeSnap(w.snapshots["page"]);
      const { view } = decodePage(w.snapshots["page"]);

      if (suite.settling?.(view) === true) return;

      checkEverywhere(snap, suite.signedOut);
      suite.check(w, snap, view);
    },
  });
};
