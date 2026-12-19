/**
 * The Android shell's config: Upkeep's name on its notification channels. The
 * Notifier's pushes carry a title, text and a link and no reply action, so
 * nothing is answered from a notification: decisions are answered in the
 * dashboard the notification opens.
 */
import { defineMobileConfig } from "@timmo001/groundwork-mobile";

export default defineMobileConfig({
  answerInPlace: false,
  labels: { notifications: "Upkeep", ongoing: "Running work" },
});
