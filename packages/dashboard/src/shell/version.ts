/**
 * The dashboard's watch on the server's version (release-17: 3l). The page
 * names its version on every call (`build-version.ts`) and a server on another
 * version refuses it with a 426. A refused socket can't say
 * why, so the page also asks `/api/health` which version runs, on connecting,
 * when its socket errors and every 20 seconds; when that's another than its
 * own it shows a Reload prompt. Nothing reloads by itself: a page that's
 * reloaded under someone mid-edit loses what they were doing.
 */
import { Effect, Layer, Option, Schedule, Schema } from "effect";
import { isBehind } from "./build-version.ts";

const decodeHealth = Schema.decodeUnknownOption(
  Schema.Struct({ version: Schema.String }),
);

/** The version the server at `server` runs, from its health route; none when it doesn't answer. */
export const serverVersion = (server: string) =>
  fetch(new URL("/api/health", server))
    .then((response) => (response.ok ? response.json() : undefined))
    .then((body) => Option.getOrUndefined(decodeHealth(body))?.version)
    .catch(() => undefined);

const reload = async () => {
  const registration = await navigator.serviceWorker
    ?.getRegistration()
    .catch(() => undefined);

  // The new build's files and worker come from the network, not the old cache
  await registration?.update().catch(() => undefined);

  location.reload();
};

/** The Reload prompt, once: further calls while it shows change nothing. */
export const showReload = (running: string) => {
  if (document.querySelector("[data-reload-prompt]") !== null) return;

  const bar = document.createElement("div");

  bar.dataset["reloadPrompt"] = running;
  bar.style.position = "fixed";
  bar.style.insetBlockStart = "0";
  bar.style.insetInline = "0";
  bar.style.zIndex = "2147483000";
  // The banner's own fill is see-through, so the header would show through it
  bar.style.background = "var(--gw-color-surface-default)";

  const banner = document.createElement("gw-banner");

  banner.setAttribute("tone", "warning");
  banner.setAttribute("urgent", "");
  banner.setAttribute("open", "");

  const message = document.createElement("span");

  message.textContent =
    "The server has been updated. Reload to use this dashboard with it.";

  const button = document.createElement("gw-button");

  button.setAttribute("slot", "actions");
  button.setAttribute("size", "small");
  button.dataset["reload"] = "";
  button.textContent = "Reload";
  button.addEventListener("click", () => void reload());

  banner.append(message, button);
  bar.append(banner);
  document.body.append(bar);

  // Defined on demand, so a page that's never behind doesn't load them here
  void import("@timmo001/groundwork-ui/define/gw-banner.ts");
  void import("@timmo001/groundwork-ui/define/gw-button.ts");
};

/** Asks which version runs and shows the prompt when the page is behind. */
export const checkVersion = (server: string) =>
  Effect.promise(() => serverVersion(server)).pipe(
    Effect.flatMap((running) =>
      running !== undefined && isBehind(running)
        ? Effect.sync(() => showReload(running))
        : Effect.void,
    ),
  );

/** Watches the server's version for as long as the layer's scope is open. */
export const watchLayer = (server: string) =>
  Layer.effectDiscard(
    checkVersion(server).pipe(
      Effect.repeat(Schedule.spaced("20 seconds")),
      Effect.forkScoped,
    ),
  );
