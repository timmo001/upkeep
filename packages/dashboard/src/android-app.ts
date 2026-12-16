/**
 * The Android app around the page, when Upkeep opens inside Groundwork's
 * Android shell: reached over its bridge. Outside the app this resolves to
 * `undefined`, and the page runs as a browser or installed PWA. Inside the
 * shell, the bridge supplies the paired admin token on startup, routes
 * same-origin deep links through SPA navigation, subscribes to UnifiedPush
 * with the Bearer token, publishes the app icon's long-press shortcuts, and
 * lets Settings change the server address.
 */
import {
  connectMobile,
  type Mobile,
  type MobilePushOptions,
} from "@timmo001/groundwork-mobile/view";
import { Predicate, Schema } from "effect";
import config from "../pwa.config.ts";
import { registry } from "./AtomController.ts";
import {
  phBell,
  phBriefcase,
  phChatCircle,
  phClockCounterClockwise,
  phNotePencil,
  phRocketLaunch,
} from "./icons.ts";
import { navigate, token } from "./upkeep.ts";

/** Each manifest shortcut's icon, the page's own in the search. */
const shortcutIcons = {
  Chat: phChatCircle,
  Attention: phBell,
  Capture: phNotePencil,
  Activity: phClockCounterClockwise,
  Jobs: phBriefcase,
  Releases: phRocketLaunch,
} satisfies Record<string, string>;

const Phone = Schema.Struct({
  name: Schema.String,
});

const Address = Schema.Struct({
  url: Schema.String,
});

const TokenReply = Schema.Union([
  Schema.Struct({ token: Schema.NullOr(Schema.String) }),
  Schema.NullOr(Schema.String),
]);

const extractToken = (reply: Schema.Schema.Type<typeof TokenReply>): string => {
  if (reply === null) return "";

  return Predicate.isString(reply) ? reply : (reply.token ?? "");
};

export interface AndroidApp {
  readonly mobile: Mobile;
  /** The phone's name, such as `Pixel 9`. */
  readonly phone: string;
  /** The server address the Android app opens. */
  readonly address: string;
  /** The paired admin token held by the Android shell, if any. */
  readonly token: string;
  /** Clears the paired admin token held by the Android shell. */
  readonly clearToken: () => Promise<void>;
  /** Opens the Android app's address screen to change where it connects. */
  readonly changeAddress: () => Promise<void>;
  /** Push subscription options for this phone, including the Bearer token. */
  readonly pushOptions: (clientId: string) => MobilePushOptions;
}

const routeDeepLink = (url: string) => {
  const parsed = URL.parse(url, document.baseURI);

  if (parsed !== null && parsed.origin === location.origin) {
    navigate(parsed.href);
  }
};

/**
 * Connect to Groundwork's Android shell when running inside it, or resolve to
 * `undefined` outside it.
 */
export const connectAndroidApp = async (): Promise<AndroidApp | undefined> => {
  if (globalThis.groundworkShell === undefined) return undefined;

  const mobile = await connectMobile(
    {},
    {
      onDeepLink: routeDeepLink,
    },
  );

  const [phone, address, bridgeToken] = await Promise.all([
    mobile.call("phone", Phone),
    mobile.call("address", Address),
    mobile
      .call("token", TokenReply)
      .then(extractToken)
      .catch(() => ""),
  ]);

  if (bridgeToken !== "" && registry.get(token) !== bridgeToken) {
    registry.set(token, bridgeToken);
  }

  // The app icon's long-press shortcuts: the manifest's, at this server's address
  void mobile
    .setShortcuts(
      (config.shortcuts ?? []).map(({ name, url }) => {
        const icon = new Map(Object.entries(shortcutIcons)).get(name);

        return {
          id: name.toLowerCase(),
          label: name,
          url: new URL(url, document.baseURI).href,
          ...(icon !== undefined && { icon }),
        };
      }),
    )
    .catch(() => 0);

  return {
    mobile,
    phone: phone.name,
    address: address.url,
    token: bridgeToken,
    clearToken: async () => {
      await mobile.call("clearToken", Schema.Boolean).catch(() => false);
    },
    changeAddress: async () => {
      await mobile.call("changeAddress", Schema.Boolean);
    },
    pushOptions: (clientId) => {
      const bearer = registry.get(token);

      return {
        service: new URL("./", document.baseURI).href,
        client: { id: clientId, name: phone.name, platform: "android" },
        ...(bearer !== "" && {
          headers: { Authorization: `Bearer ${bearer}` },
        }),
      };
    },
  };
};

/** Singleton connection to the Android shell, started on page load. */
export const androidApp: Promise<AndroidApp | undefined> = connectAndroidApp();
