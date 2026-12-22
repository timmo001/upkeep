/**
 * The dashboard's entry: its PWA connection, which registers the service
 * worker and hears shares, and the page its token gets (`shell/start.ts`). A
 * page pointed at another server (`?server=`, in tests and dev) is embedded:
 * nothing to install or keep offline.
 */
import { connectPwa } from "@timmo001/groundwork-pwa/view";
import config from "../pwa.config.ts";
import { offerShare } from "./shell/share.ts";
import "./shell/start.ts";
import "./shell/App.ts";

export const pwa = connectPwa(config, {
  embedded: new URL(location.href).searchParams.has("server"),
  onShare: offerShare,
});
