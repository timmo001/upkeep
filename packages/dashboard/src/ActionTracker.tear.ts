/**
 * A Tear model of the action tracker under buttons on several rows, as each
 * held change's Approve on the skills page is. A stand-in server answers or
 * refuses each row's request, and a row only says it's done once its own
 * request was answered, says why when refused, and never spins without a
 * request open. The tracker's imports need a page, so happy-dom gives it one.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Effect, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import type { ReactiveControllerHost, TemplateResult, nothing } from "lit";
import { isTemplateResult, TemplateResultType } from "lit/directive-helpers.js";
import type { ActionTracker } from "./ActionTracker.ts";

type Key = "a" | "b";

type Act =
  | { op: "press"; key: Key }
  | { op: "answer"; key: Key }
  | { op: "refuse"; key: Key };

type Reply = { readonly done: boolean };

interface Answer {
  readonly key: Key;
}

type Resume = (effect: Effect.Effect<Answer, Error>) => void;

interface App {
  readonly tracker: ActionTracker;
  readonly request: (row: string) => Atom.Writable<unknown, Key>;
  /** The server's requests not answered yet, by key. */
  readonly pending: Map<Key, Resume>;
  /** The keys the server answered. */
  readonly answered: Set<Key>;
}

interface Row {
  readonly status: string;
  readonly busy: boolean;
}

interface Snap {
  readonly keys: Readonly<Record<Key, Row>>;
  readonly pending: ReadonlyArray<Key>;
  readonly answered: ReadonlyArray<Key>;
}

/** A status as text, from its template's strings and the text in its values. */
const text = (status: TemplateResult | typeof nothing): string =>
  isTemplateResult(status)
    ? status.strings
        .map((part, index) => {
          const value = status.values[index];

          return (
            part +
            (Predicate.isString(value)
              ? value
              : isTemplateResult(value, TemplateResultType.HTML)
                ? text(value)
                : "")
          );
        })
        .join("")
    : "";

/** A status's words as a person reads them, without its markup. */
const shown = (status: string) =>
  status
    .replaceAll(/<svg[\s\S]*?<\/svg>|<[^>]+>/g, "")
    .replaceAll(/\s+/g, " ")
    .trim();

const words = (key: Key) => ({
  sending: `sending-${key}`,
  waiting: `waiting-${key}`,
  running: `running-${key}`,
  done: `done-${key}`,
  failed: `failed-${key}`,
});

const page: ReactiveControllerHost = {
  addController() {},
  removeController() {},
  requestUpdate() {},
  updateComplete: Promise.resolve(true),
};

/** Answer or refuse the request open for `key`, if there is one. */
const settle = (app: App, key: Key, answer: boolean): Reply => {
  const resume = app.pending.get(key);

  if (resume === undefined) return { done: false };

  app.pending.delete(key);

  if (answer) {
    app.answered.add(key);
    resume(Effect.succeed({ key }));
  } else resume(Effect.fail(new Error(`refused ${key}`)));

  return { done: true };
};

const tracker = host<App, Act, Reply, Snap>({
  open: async () => {
    // At an address, as the page's imports read its base URL when they load
    if (!GlobalRegistrator.isRegistered)
      GlobalRegistrator.register({ url: "http://localhost/" });

    const { ActionTracker } = await import("./ActionTracker.ts");
    const pending = new Map<Key, Resume>();

    // A request atom for each row, as the dashboard's tracked requests are
    const request = Atom.family((_row: string) =>
      Atom.fn((key: Key) =>
        Effect.callback<Answer, Error>((resume) => {
          pending.set(key, resume);

          return Effect.sync(() => {
            if (pending.get(key) === resume) pending.delete(key);
          });
        }),
      ),
    );

    return {
      tracker: new ActionTracker(page),
      request,
      pending,
      answered: new Set(),
    };
  },
  act: (app, a) => {
    switch (a.op) {
      case "press":
        app.tracker.track(a.key, "approve", words(a.key), app.request, a.key);

        return { done: true };

      case "answer":
        return settle(app, a.key, true);

      case "refuse":
        return settle(app, a.key, false);
    }
  },
  observe: (app) => {
    const row = (key: Key): Row => ({
      status: text(app.tracker.status(key)),
      busy: app.tracker.busy(key, "approve"),
    });

    return {
      keys: { a: row("a"), b: row("b") },
      pending: [...app.pending.keys()],
      answered: [...app.answered],
    };
  },
});

const keys: ReadonlyArray<Key> = ["a", "b"];

export default test<Act, undefined, { tracker: typeof tracker }>({
  id: "action-tracker-rows",
  maxSteps: 8,
  hosts: { tracker },
  choices(w): Choice<Act>[] {
    const pending = w.snapshots.tracker?.pending ?? [];

    return [
      ...keys.map((key) => choice<Act>({ op: "press", key })),
      ...pending.map((key) => choice<Act>({ op: "answer", key }, 2)),
      ...pending.map((key) => choice<Act>({ op: "refuse", key })),
    ];
  },
  act(w, a) {
    w.hosts.tracker.send(a);
  },
  check(w) {
    const snap = w.snapshots.tracker;

    for (const key of keys) {
      const { status, busy } = snap.keys[key];

      // A row still busy is waiting on its own request, or it spins for ever
      assert(
        !busy || snap.pending.includes(key),
        "busy-has-request",
        `${key} is still busy with no request open`,
      );

      assert(
        !status.includes(`done-${key}`) || snap.answered.includes(key),
        "done-only-when-answered",
        `${key} says done though the server never answered it (requests open: ${JSON.stringify(snap.pending)})`,
      );

      assert(
        !status.includes(`failed-${key}`) || status.includes(`refused ${key}`),
        "failed-with-own-reason",
        `${key} says "${shown(status)}"`,
      );
    }
  },
});
