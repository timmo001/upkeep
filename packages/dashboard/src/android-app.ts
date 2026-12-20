/**
 * The Android app around the page, when Upkeep opens inside Groundwork's
 * Android shell: reached over its bridge. The app keeps the token the phone
 * was paired with in its own storage, never the page's, so on startup the
 * page asks the bridge for it and keeps it where the shell's `App` reads it.
 * This module's top-level await holds `App` back until that's done (it reads
 * the token once, as it's created). Outside the app there is no bridge, and
 * nothing waits.
 *
 * The app also tells the page where a tapped notification or launcher
 * shortcut leads, which the page shows without a reload (`routeDeepLink`),
 * keeping the chat that's open when the link names none;
 * the page gives the launcher its shortcuts, from the manifest's; and the
 * app subscribes this phone to pushes itself, with its own token, which
 * Settings only reads and switches. The shell keeps the system bars in step
 * with the page's theme by itself once connected.
 */
import {
  connectMobile,
  type Mobile,
  type MobilePushOptions,
} from "@timmo001/groundwork-mobile/view";
import { Schema } from "effect";
import config from "../pwa.config.ts";
import { phBriefcase, phChatCircle, phGearSix, phTray } from "./icons.ts";
import { storedToken, tokenKey } from "./shell/remote.ts";

const TokenReply = Schema.Struct({ token: Schema.NullOr(Schema.String) });

const AddressReply = Schema.Struct({ url: Schema.String });

/** Each manifest shortcut's icon on the launcher, the page's own in the command menu. */
const shortcutIcons = new Map([
  ["Chat", phChatCircle],
  ["Decisions", phTray],
  ["Work", phBriefcase],
  ["Automations", phGearSix],
]);

/**
 * Shows where a tapped notification or shortcut leads, the way Back and
 * Forward do: the address changes and the page follows it (`App`'s
 * `popstate`), with no reload. A link to another page of the server is
 * loaded; one to anywhere else is the app's to open outside.
 */
const routeDeepLink = (link: string) => {
  const url = URL.parse(link, document.baseURI);

  if (url === null || url.origin !== location.origin) return;

  if (url.pathname !== location.pathname) {
    location.assign(url);

    return;
  }

  // A link that names no chat (a sheet alone) leaves the open one as it is
  if (!url.searchParams.has("coordinator") && !url.searchParams.has("session"))
    for (const key of ["coordinator", "session"]) {
      const open = new URLSearchParams(location.search).get(key);

      if (open !== null) url.searchParams.set(key, open);
    }

  if (url.href === location.href) return;

  history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
};

/** Connects to the app and keeps its token for the page; an app that doesn't answer leaves the page as it was. */
const connectAndroidApp = async (): Promise<Mobile | undefined> => {
  if (globalThis.groundworkShell === undefined) return undefined;

  const mobile = await connectMobile({}, { onDeepLink: routeDeepLink }).catch(
    () => undefined,
  );

  const reply = await mobile?.call("token", TokenReply).catch(() => undefined);
  const token = storedToken(reply?.token ?? null);

  if (token !== undefined) localStorage.setItem(tokenKey, token);

  // The app icon's long-press shortcuts: the manifest's, at this server's address
  void mobile
    ?.setShortcuts(
      (config.shortcuts ?? []).map(({ name, url }) => {
        const icon = shortcutIcons.get(name);

        return {
          id: name.toLowerCase(),
          label: name,
          url: new URL(url, document.baseURI).href,
          ...(icon !== undefined && { icon }),
        };
      }),
    )
    .catch(() => 0);

  return mobile;
};

/** The connection to the app, or `undefined` outside it. */
export const androidApp = await connectAndroidApp();

/** Has the app forget its token, so a reload doesn't bring it back. */
export const clearAppToken = async () => {
  await androidApp?.call("clearToken", Schema.Boolean).catch(() => false);
};

/** The server address the app opens, or `undefined` outside it. */
export const appAddress = async () =>
  (await androidApp?.call("address", AddressReply))?.url;

/** Has the app show its address screen, to point it at another server. */
export const changeAppAddress = async () => {
  await androidApp?.call("changeAddress", Schema.Boolean);
};

/**
 * What the app's push calls are given. The app subscribes with its own
 * address and token and ignores these, but the bridge's request wants them.
 */
const pushOptions = {
  service: new URL("./", document.baseURI).href,
  client: { id: "upkeep-android", name: "Upkeep app", platform: "android" },
} satisfies MobilePushOptions;

/** Where this phone's pushes stand, and turning them on and off, through the app; `undefined` outside it. */
export const appPush =
  androidApp === undefined
    ? undefined
    : {
        state: () => androidApp.pushState(),
        subscribe: () => androidApp.subscribePush(pushOptions),
        unsubscribe: async () => {
          await androidApp.unsubscribePush(pushOptions);

          return androidApp.pushState();
        },
      };
