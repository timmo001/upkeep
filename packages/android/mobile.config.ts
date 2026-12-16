/**
 * The Android shell's config: Upkeep's name on its notification channels, and
 * a reply typed in a notification sent straight to the server.
 */
import { defineMobileConfig } from "@timmo001/groundwork-mobile";

export default defineMobileConfig({
  answerInPlace: true,
  labels: { notifications: "Upkeep", ongoing: "Running tasks" },
});
