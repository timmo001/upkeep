/**
 * The dashboard's PWA connection: registers the service worker, holds the
 * browser's install prompt for the banner and the app bar's button, and routes
 * incoming Web Share Target payloads into the Capture sheet. Under Home
 * Assistant ingress, the page sits in an iframe at a path that changes with
 * each session, so there's nothing to install or keep offline.
 */
import { connectPwa, underIngress } from "@timmo001/groundwork-pwa/view";
import config from "../pwa.config.ts";
import { registry } from "./AtomController.ts";
import { prefillFromShare } from "./capture.ts";
import { captureHref, captureSheetRequest, navigate } from "./upkeep.ts";

export const pwa = connectPwa(config, {
  embedded:
    underIngress() || sessionStorage.getItem("upkeep-api-base") !== null,
  onShare: (share) => {
    const prefill = prefillFromShare(share);

    registry.update(captureSheetRequest, (current) => ({
      seq: current.seq + 1,
      prefill,
    }));
    navigate(captureHref);
  },
});
