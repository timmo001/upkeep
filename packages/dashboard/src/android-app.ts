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
 * keeping the chat that's open when the link names none, and what was shared
 * with the app (`shell/share.ts`);
 * the page gives the launcher its shortcuts (`setLauncherShortcuts`) and asks
 * it to pin a coordinator's to the home screen (`pinCoordinator`); and the
 * app subscribes this phone to pushes itself, with its own token, which
 * Settings only reads and switches. Where the phone has a speech app, the
 * chat box takes what's said from its prompt (`appSpeech`), and offers a
 * photo where there's a camera to take one (`cameraAvailable`). The shell
 * keeps the system bars in step with the page's theme by itself once
 * connected.
 */
import type { SharedFile } from "@timmo001/groundwork-mobile/bridge";
import {
  connectMobile,
  type Mobile,
  type MobilePushOptions,
} from "@timmo001/groundwork-mobile/view";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import { CoordinatorId } from "@upkeep/api/ids";
import { Option, Schema } from "effect";
import config from "../pwa.config.ts";
import {
  phBriefcase,
  phChatCircle,
  phChatTeardropDots,
  phTray,
} from "./icons.ts";
import type { Home } from "./shell/order.ts";
import { followAddress } from "./shell/route.ts";
import {
  offerShare,
  shareCoordinators,
  shareShortcutId,
} from "./shell/share.ts";
import { scopeKey, storedToken, tokenKey } from "./shell/token.ts";

const TokenReply = Schema.Struct({ token: Schema.NullOr(Schema.String) });

const AddressReply = Schema.Struct({ url: Schema.String });

/** Where the coordinators last offered to the share sheet are kept. */
const sharingKey = "upkeep.sharing";

/** Each manifest shortcut's icon on the launcher, the page's own in the command menu. */
const shortcutIcons = new Map([
  ["Chat", phChatCircle],
  ["Just ask", phChatTeardropDots],
  ["Decisions", phTray],
  ["Work", phBriefcase],
]);

/** Shows where a tapped notification or shortcut leads; a link to anywhere but the server is the app's to open outside. */
const routeDeepLink = (link: string) => {
  const url = URL.parse(link, document.baseURI);

  if (url !== null && url.origin === location.origin) followAddress(url);
};

/** Connects to the app and keeps its token for the page; an app that doesn't answer leaves the page as it was. */
const connectAndroidApp = async (): Promise<Mobile | undefined> => {
  if (globalThis.groundworkShell === undefined) return undefined;

  const mobile = await connectMobile(
    {},
    { onDeepLink: routeDeepLink, onShare: offerShare },
  ).catch(() => undefined);

  const reply = await mobile?.call("token", TokenReply).catch(() => undefined);
  const token = storedToken(reply?.token ?? null);

  if (token !== undefined) {
    // Paired again since: what's kept of the old token's kind says nothing about this one
    if (token !== localStorage.getItem(tokenKey)) {
      localStorage.removeItem(scopeKey);
      localStorage.removeItem(sharingKey);
    }

    localStorage.setItem(tokenKey, token);
  }

  return mobile;
};

/** The connection to the app, or `undefined` outside it. */
export const androidApp = await connectAndroidApp();

/** Lets the app stop serving a share's files, once each has gone wherever it's going. */
export const releaseShared = (files: ReadonlyArray<SharedFile>) =>
  void androidApp
    ?.releaseShare(files.map((file) => file.id))
    .catch(() => undefined);

/**
 * Opens the phone's own speech prompt, giving what was said, or `undefined`
 * when nothing was. Missing where there's no prompt to open: outside the app,
 * in an app built before it could, or on a phone with no speech app.
 */
export const appSpeech =
  androidApp !== undefined &&
  (await androidApp.speechAvailable().catch(() => false))
    ? (prompt: string) => androidApp.recognizeSpeech({ prompt })
    : undefined;

/**
 * Whether a file input with `capture` opens a camera: the app answers in the
 * app, and outside it a touch-first browser with a camera can.
 */
export const cameraAvailable: boolean = await (
  globalThis.groundworkShell === undefined
    ? connectMobile()
    : Promise.resolve(androidApp)
)
  .then((mobile) => mobile?.cameraAvailable() ?? false)
  .catch(() => false);

/** The one shortcut a light token's app has, to its one page. */
const lightShortcuts = [
  { id: "ask", label: "Just ask", url: "./", icon: phChatTeardropDots },
];

/** The manifest's shortcuts, which every other token's app has. */
const fullShortcuts = (config.shortcuts ?? []).map(({ name, url }) => {
  const icon = shortcutIcons.get(name);

  return {
    id: name.toLowerCase(),
    label: name,
    url,
    ...(icon !== undefined && { icon }),
  };
});

const Sharing = Schema.Array(
  Schema.Struct({ id: CoordinatorId, name: Schema.String }),
);

const decodeSharing = Schema.decodeUnknownOption(
  Schema.fromJsonString(Sharing),
);

/**
 * The coordinators the share sheet offers, as the chat last listed them. Kept
 * on the device, so a start on Just ask, which has no chat, doesn't take
 * them away.
 */
let sharing: typeof Sharing.Type = Option.getOrElse(
  decodeSharing(localStorage.getItem(sharingKey)),
  () => [],
);

/** Lets go of the kept coordinators, as signing out does. */
export const forgetSharing = () => {
  localStorage.removeItem(sharingKey);
  sharing = [];
};

/** What the app was last given, so a coordinator's every change doesn't give it the same again. */
let published = "";

/**
 * Gives the launcher the app icon's long-press shortcuts, at this server's
 * address, and every token but a light one a sharing shortcut for each
 * coordinator, which the share sheet lists.
 */
export const setLauncherShortcuts = (
  light: boolean,
  coordinators?: Iterable<Coordinator>,
  home?: Home,
) => {
  if (coordinators !== undefined) {
    sharing = shareCoordinators(coordinators, home).map(({ id, name }) => ({
      id,
      name,
    }));
    localStorage.setItem(sharingKey, JSON.stringify(sharing));
  }

  const shortcuts = light
    ? lightShortcuts
    : [
        ...fullShortcuts,
        ...sharing.map((coordinator) => ({
          id: shareShortcutId(coordinator),
          label: coordinator.name,
          url: `./?coordinator=${coordinator.id}`,
          icon: phChatCircle,
          share: true,
        })),
      ];

  const next = JSON.stringify(shortcuts);

  if (next === published) return;

  published = next;

  void androidApp
    ?.setShortcuts(
      shortcuts.map((shortcut) => ({
        ...shortcut,
        url: new URL(shortcut.url, document.baseURI).href,
      })),
    )
    .catch(() => 0);
};

/**
 * Asks the launcher to pin a coordinator's chat to the home screen, which it
 * confirms itself. False where it can't: the launcher or an older app refuses.
 */
export const pinCoordinator = async (coordinator: Coordinator) =>
  (await androidApp
    ?.pinShortcut({
      id: `coordinator-${coordinator.id}`,
      label: coordinator.name,
      url: new URL(`./?coordinator=${coordinator.id}`, document.baseURI).href,
      icon: phChatCircle,
    })
    .catch(() => false)) === true;

/** Opens an address elsewhere: in a tab of its own, or in the app through the phone's browser. */
export const openOutside = (url: string) => {
  if (androidApp === undefined)
    window.open(url, "_blank", "noopener,noreferrer");
  else void androidApp.openExternal(url).catch(() => undefined);
};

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
