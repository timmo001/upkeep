/**
 * The Android shell's config: Upkeep's name on its notification channels, and
 * answering in place. A permission's Allow once and Deny are sent by the app
 * itself (`Answers.kt`) without opening it. Everything else is answered in the
 * dashboard the notification opens.
 */
import { defineMobileConfig } from "@timmo001/groundwork-mobile";

export default defineMobileConfig({
  answerInPlace: true,
  labels: { notifications: "Upkeep", ongoing: "Running work" },
});
