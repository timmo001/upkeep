/**
 * The dashboard's entry: the one page's shell, and its PWA connection,
 * which registers the service worker. Inside the Android app the shell waits
 * for the app's token (`android-app.ts`). A page pointed at another server
 * (`?server=`, in tests and dev) is embedded: nothing to install or keep
 * offline.
 */
import { connectPwa } from "@timmo001/groundwork-pwa/view";
import config from "../pwa.config.ts";
import "./shell/App.ts";

export const pwa = connectPwa(config, {
  embedded: new URL(location.href).searchParams.has("server"),
});
