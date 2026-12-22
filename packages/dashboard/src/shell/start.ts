/**
 * Which page this token gets, settled before `App.ts`, imported next, defines
 * the shell. A light one draws only its own thread (`light/`): the shell's
 * element is out of the page until the server has said, so the full dashboard
 * never runs for it. The answer is kept on the device: a full dashboard starts
 * without waiting for it, and reloads once if its token has been made light
 * since. The Android app's launcher shortcuts follow the same answer.
 */
import * as Infra from "@upkeep/api/infra/Rpc";
import * as InfraService from "@upkeep/api/infra/Service";
import { Effect, Layer } from "effect";
// The app's token is in the page's storage before this module runs
import { setLauncherShortcuts } from "../android-app.ts";
import { serverUrl } from "./contexts.ts";
import { overHttp } from "./http.ts";
import { scopeKey, storedToken, tokenKey } from "./remote.ts";

/** The token's scope, or none when the server can't be asked or refuses it. */
const scopeOf = (token: string) =>
  Effect.runPromise(
    Effect.flatMap(InfraService.Service, (infra) => infra.whoami()).pipe(
      Effect.map((me): string => me.scope),
      Effect.provide(
        Infra.layerRemote.pipe(
          Layer.provide(overHttp(serverUrl(location), token)),
        ),
      ),
      Effect.timeout("5 seconds"),
      Effect.catchCause(() => Effect.undefined),
    ),
  );

const token = storedToken(localStorage.getItem(tokenKey));
const kept = localStorage.getItem(scopeKey);
const asked = token === undefined ? Promise.resolve(undefined) : scopeOf(token);

/** Not known to be a full dashboard's token, so the page waits for the answer. */
const unsure = token !== undefined && (kept === null || kept === "light");
const shell = document.querySelector("upkeep-app");
const place = document.createComment("upkeep-app");

if (unsure) shell?.replaceWith(place);

const draw = async (scope: string | undefined) => {
  if (scope !== undefined) localStorage.setItem(scopeKey, scope);

  if (!unsure) {
    // Made light since the last load, so this has drawn the full dashboard
    if (scope === "light") location.reload();
    else setLauncherShortcuts(false);
  } else if ((scope ?? kept) !== "light") {
    if (shell !== null) place.replaceWith(shell);

    setLauncherShortcuts(false);
  } else {
    await import("../light/light.ts");
    place.replaceWith(document.createElement("upkeep-light"));
    setLauncherShortcuts(true);
  }
};

// Not awaited: the shell is defined by the next import, which this would hold back
void asked.then(draw);
