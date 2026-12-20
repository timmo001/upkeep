/**
 * The dashboard's watch on the server's version (release-17: 3l). The page
 * names its version on every call (`build-version.ts`) and a server built from
 * another commit refuses it with a 426. A refused socket can't say why, so the
 * page also asks `/api/health` which version runs, on connecting, when its
 * socket errors, when it's shown again after being hidden and every 20 seconds
 * while it's showing; when that's another build than its own it tells the
 * Reload prompt (`reload.ts`) and stops asking. A hidden page doesn't ask at
 * all, so a tab left in the background costs the server and the phone's radio
 * nothing.
 */
import { Effect, Layer, Option, Schedule, Schema } from "effect";
import { buildVersion, isOtherBuild } from "./build-version.ts";

/** What the watch sends on the window when the server runs another build than this page; `detail` is the server's version. */
export const versionChangedEvent = "upkeep-version-changed";

const decodeHealth = Schema.decodeUnknownOption(
  Schema.Struct({ version: Schema.String }),
);

/** The version the server at `server` runs, from its health route; none when it doesn't answer. */
export const serverVersion = (server: string) =>
  fetch(new URL("/api/health", server))
    .then((response) => (response.ok ? response.json() : undefined))
    .then((body) => Option.getOrUndefined(decodeHealth(body))?.version)
    .catch(() => undefined);

/** What the watch reads of the page: whether it's hidden, and a call for each time it's shown again, which gives back the way to stop listening. */
export interface Visibility {
  readonly hidden: () => boolean;
  readonly onShown: (call: () => void) => () => void;
}

const pageVisibility: Visibility = {
  hidden: () => document.hidden,
  onShown: (call) => {
    const changed = () => {
      if (!document.hidden) call();
    };

    document.addEventListener("visibilitychange", changed);

    return () => document.removeEventListener("visibilitychange", changed);
  },
};

/** What the page is told when the server runs another build. */
const announce = (running: string) =>
  window.dispatchEvent(
    new CustomEvent(versionChangedEvent, { detail: running }),
  );

/** What a watch can be given besides the server: all of it has a default, for the page itself. */
export interface WatchOptions {
  /** Called with the server's version, once, when it's another build than `own`. */
  readonly onChanged?: (running: string) => void;
  readonly visibility?: Visibility;
  /** The build the page is on. */
  readonly own?: string;
  /** How the server's version is read; the page asks its health route, a test gives its own answer. */
  readonly read?: (server: string) => Effect.Effect<string | undefined>;
}

/**
 * A watch on the server at `server`: `check` asks which version runs and
 * calls `onChanged` with it, once, when it's another build than the page's,
 * and asks nothing after that; `changed` says whether it has; `layer` keeps
 * checking, while the page is showing, for as long as its scope is open.
 * `check` asks nothing while the page is hidden, whatever calls it, such as
 * the socket failing.
 */
export const versionWatch = (
  server: string,
  {
    onChanged = announce,
    visibility = pageVisibility,
    own = buildVersion,
    read = (url) => Effect.promise(() => serverVersion(url)),
  }: WatchOptions = {},
) => {
  let changed = false;

  const check = Effect.suspend(() =>
    changed || visibility.hidden()
      ? Effect.void
      : read(server).pipe(
          Effect.flatMap((running) =>
            running !== undefined && isOtherBuild(running, own)
              ? Effect.sync(() => {
                  if (changed) return;

                  changed = true;
                  onChanged(running);
                })
              : Effect.void,
          ),
        ),
  );

  const layer = Layer.effectDiscard(
    Effect.gen(function* () {
      const stop = visibility.onShown(() => void Effect.runFork(check));

      yield* Effect.addFinalizer(() => Effect.sync(stop));

      yield* check.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("20 seconds"),
          until: () => changed,
        }),
        Effect.forkScoped,
      );
    }),
  );

  return { check, changed: () => changed, layer };
};

export type VersionWatch = ReturnType<typeof versionWatch>;
