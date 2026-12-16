/**
 * A Tear model of the pop-ups Notify asks a permission prompt with: real ask
 * commands (a stand-in for `notify-send --wait`, which closes its pop-up on
 * SIGINT only) shown, stopped as their prompt is answered elsewhere, and all
 * stopped as the worker restarts. Checks no pop-up stays up once its prompt
 * is gone, whichever way it went.
 */
import { BunServices } from "@effect/platform-bun";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { join } from "node:path";
import { Effect, Exit, FiberMap, FileSystem, Scope } from "effect";
import { askRun } from "./Notify";

type Id = "p1" | "p2";

type Act =
  { op: "show"; id: Id } | { op: "answer"; id: Id } | { op: "restart" };

interface App {
  readonly dir: string;
  scope: Scope.Closeable;
  asking: FiberMap.FiberMap<string>;
  shown: number;
  readonly up: Set<string>;
}

interface Snap {
  readonly lingering: ReadonlyArray<string>;
}

// Like notify-send --wait: up until a button, closed on SIGINT, left up on SIGTERM
const fakeAsk = (dir: string, popup: string) => [
  "sh",
  "-c",
  `trap 'touch "${dir}/${popup}.closed"; exit 0' INT; touch "${dir}/${popup}.up"; while :; do sleep 0.05; done`,
];

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const exists = (path: string) =>
  run(
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) => fs.exists(path)),
      Effect.orElseSucceed(() => false),
    ),
  );

const fresh = async (app: Pick<App, "scope" | "asking">) => {
  app.scope = await Effect.runPromise(Scope.make());
  app.asking = await Effect.runPromise(
    FiberMap.make<string>().pipe(Scope.provide(app.scope)),
  );
};

const until = async (ready: () => Promise<boolean>) => {
  for (let wait = 0; wait < 200 && !(await ready()); wait += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
};

const popups = host<App, Act, null, Snap>({
  open: async () => {
    const dir = await run(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) =>
          fs.makeTempDirectory({ prefix: "upkeep-popups-" }),
        ),
      ),
    );

    const scope = await Effect.runPromise(Scope.make());

    const app: App = {
      dir,
      scope,
      asking: await Effect.runPromise(
        FiberMap.make<string>().pipe(Scope.provide(scope)),
      ),
      shown: 0,
      up: new Set<string>(),
    };

    return app;
  },
  close: async (app) => {
    await Effect.runPromise(Scope.close(app.scope, Exit.void));
    await run(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.remove(app.dir, { recursive: true })),
        Effect.ignore,
      ),
    );
  },
  act: async (app, a) => {
    switch (a.op) {
      case "show": {
        if ([...app.up].some((popup) => popup.startsWith(`${a.id}-`))) break;

        app.shown += 1;

        const popup = `${a.id}-${app.shown}`;
        const [program = "", ...args] = fakeAsk(app.dir, popup);

        await run(
          FiberMap.run(
            app.asking,
            a.id,
            askRun(program, args).pipe(Effect.ignore),
          ),
        );
        await until(() => exists(join(app.dir, `${popup}.up`)));
        app.up.add(popup);

        break;
      }

      case "answer":
        await Effect.runPromise(FiberMap.remove(app.asking, a.id));

        for (const popup of app.up)
          if (popup.startsWith(`${a.id}-`)) app.up.delete(popup);

        break;

      case "restart":
        await Effect.runPromise(Scope.close(app.scope, Exit.void));
        app.up.clear();
        await fresh(app);

        break;
    }

    return null;
  },
  observe: async (app) => {
    const closed = (popup: string) => exists(join(app.dir, `${popup}.closed`));

    // Every pop-up shown and since gone, given its chance to close
    const gone: string[] = [];

    for (let n = 1; n <= app.shown; n += 1)
      for (const popup of [`p1-${n}`, `p2-${n}`])
        if (!app.up.has(popup) && (await exists(join(app.dir, `${popup}.up`))))
          gone.push(popup);

    const lingering = async () => {
      const left: string[] = [];

      for (const popup of gone) if (!(await closed(popup))) left.push(popup);

      return left;
    };

    await until(async () => (await lingering()).length === 0);

    return { lingering: await lingering() };
  },
});

export default test<Act, Record<string, never>, { popups: typeof popups }>({
  id: "prompt-popups",
  maxSteps: 8,
  hosts: { popups },
  state: () => ({}),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "show", id: "p1" }, 2),
      choice<Act>({ op: "show", id: "p2" }),
      choice<Act>({ op: "answer", id: "p1" }, 2),
      choice<Act>({ op: "answer", id: "p2" }),
      choice<Act>({ op: "restart" }),
    ];
  },
  act(w, a) {
    w.hosts.popups.send(a);
  },
  check(w) {
    const { lingering } = w.snapshots.popups;

    assert(
      lingering.length === 0,
      "answered-popup-closes",
      `still up after their prompt went: ${lingering.join(", ")}`,
    );
  },
});
