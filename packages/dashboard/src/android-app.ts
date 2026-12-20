/**
 * The Android app around the page, when Upkeep opens inside Groundwork's
 * Android shell: reached over its bridge. The app keeps the token the phone
 * was paired with in its own storage, never the page's, so on startup the
 * page asks the bridge for it and keeps it where the shell's `App` reads it.
 * This module's top-level await holds `App` back until that's done (it reads
 * the token once, as it's created). Outside the app there is no bridge, and
 * nothing waits.
 */
import { connectMobile, type Mobile } from "@timmo001/groundwork-mobile/view";
import { Schema } from "effect";
import { storedToken, tokenKey } from "./shell/remote.ts";

const TokenReply = Schema.Struct({ token: Schema.NullOr(Schema.String) });

/** Connects to the app and keeps its token for the page; an app that doesn't answer leaves the page as it was. */
const connectAndroidApp = async (): Promise<Mobile | undefined> => {
  if (globalThis.groundworkShell === undefined) return undefined;

  const mobile = await connectMobile().catch(() => undefined);
  const reply = await mobile?.call("token", TokenReply).catch(() => undefined);
  const token = storedToken(reply?.token ?? null);

  if (token !== undefined) localStorage.setItem(tokenKey, token);

  return mobile;
};

/** The connection to the app, or `undefined` outside it. */
export const androidApp = await connectAndroidApp();

/** Has the app forget its token, so a reload doesn't bring it back. */
export const clearAppToken = async () => {
  await androidApp?.call("clearToken", Schema.Boolean).catch(() => false);
};
