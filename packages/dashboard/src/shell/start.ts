/**
 * Which page this token gets. A light one draws only Just ask (`light/`): the
 * shell's element is out of the page until the server has said, so the full
 * dashboard never loads for it. Every other token gets the dashboard, or Just
 * ask as a page of its own at `?view=simple` on a phone; on a wider screen
 * that address opens the dashboard with Just ask in its sheet. Both load on
 * demand, and the page swaps between them as the address changes.
 *
 * The token's kind is kept on the device: a full dashboard starts without
 * waiting for it, and reloads once if its token has been made light since. The
 * Android app's launcher shortcuts follow the same answer.
 */
import { sheetQuery } from "@timmo001/groundwork-ui/adaptive.ts";
import * as Infra from "@upkeep/api/infra/Rpc";
import * as InfraService from "@upkeep/api/infra/Service";
import { Effect, Layer } from "effect";
// The app's token is in the page's storage before this module runs
import { setLauncherShortcuts } from "../android-app.ts";
import { serverUrl } from "./contexts.ts";
import { overHttp } from "./http.ts";
import { scopeKey, storedToken, tokenKey } from "./token.ts";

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

/** Where Just ask is a page of its own rather than the dashboard's sheet. */
const phone = window.matchMedia(sheetQuery());

/** Whether this token has the full dashboard, so its address can move between it and Just ask. */
let full = !unsure;

/** The page a full token has drawn. */
let drawn: Element | undefined;

/** Whether the address asks for Just ask as a page; on a wider screen it becomes the dashboard's sheet. */
const simplePage = () => {
  const url = new URL(location.href);

  if (url.searchParams.get("view") !== "simple") return false;

  if (phone.matches) return true;

  url.searchParams.delete("view");
  url.searchParams.set("sheet", "just-ask");
  history.replaceState(history.state, "", url);

  return false;
};

const showFull = async (): Promise<void> => {
  const page = simplePage();

  if (page) await import("../light/light.ts");
  else await import("./App.ts");

  // The address moved on while it loaded
  if (simplePage() !== page) return showFull();

  if (drawn?.localName === (page ? "upkeep-light" : "upkeep-app")) return;

  const next = page
    ? document.createElement("upkeep-light")
    : drawn === undefined && shell !== null
      ? shell
      : document.createElement("upkeep-app");

  if (page) next.toggleAttribute("full", true);

  const current = drawn ?? (shell?.isConnected === true ? shell : place);

  drawn = next;

  if (current !== next) current.replaceWith(next);
};

// Before the dashboard's own listener, so it reads the address this leaves
window.addEventListener("popstate", () => {
  if (full) void showFull();
});

const draw = async (scope: string | undefined) => {
  if (scope !== undefined) localStorage.setItem(scopeKey, scope);

  if (!unsure) {
    // Made light since the last load, so this has drawn a full token's page
    if (scope === "light") location.reload();
    else setLauncherShortcuts(false);
  } else if ((scope ?? kept) !== "light") {
    full = true;
    await showFull();
    setLauncherShortcuts(false);
  } else {
    await import("../light/light.ts");
    place.replaceWith(document.createElement("upkeep-light"));
    setLauncherShortcuts(true);
  }
};

if (!unsure) void showFull();

// Not awaited, so the page isn't held up on the server's answer
void asked.then(draw);
