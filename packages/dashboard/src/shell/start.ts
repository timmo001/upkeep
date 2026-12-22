/**
 * Which page this token gets. A light one draws only its own thread
 * (`light/`), so it never fetches the full dashboard; the rest get the shell
 * (`App`). The answer is kept on the device: a full dashboard starts without
 * waiting for it, and reloads once if its token has been made light since.
 */
import * as Infra from "@upkeep/api/infra/Rpc";
import * as InfraService from "@upkeep/api/infra/Service";
import { Effect, Layer } from "effect";
// The app's token is in the page's storage before this module runs
import { androidApp } from "../android-app.ts";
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

const light =
  token !== undefined &&
  (kept === null || kept === "light") &&
  ((await asked) ?? kept) === "light";

void asked.then((scope) => {
  if (scope === undefined) return;

  localStorage.setItem(scopeKey, scope);

  // Made light since the last load, so this has drawn the full dashboard
  if (!light && scope === "light") location.reload();
});

if (light) {
  await import("../light/index.ts");
  document
    .querySelector("upkeep-app")
    ?.replaceWith(document.createElement("upkeep-light"));
  // The launcher's shortcuts open sheets this page hasn't got
  void androidApp?.setShortcuts([]).catch(() => 0);
} else {
  await import("./App.ts");
}
