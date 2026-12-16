/**
 * The dashboard's PWA config: what `@timmo001/groundwork-pwa` gives it. The
 * build writes the manifest from it, and the page and service worker read it.
 */
import { definePwaConfig } from "@timmo001/groundwork-pwa";

export default definePwaConfig({
  name: "Upkeep",
  shortName: "Upkeep",
  description:
    "What needs doing across your repositories, and the jobs that do it",
  theme: "glazing",
  // The splash screen and task switcher take one colour, and the dashboard
  // leans dark
  mode: "dark",
  shortcuts: [
    // Launchers show the first four on a long press, so the daily ones lead
    { name: "Chat", url: "./" },
    { name: "Attention", url: "./attention" },
    { name: "Capture", url: "./capture" },
    { name: "Activity", url: "./activity" },
    { name: "Jobs", url: "./jobs" },
    { name: "Releases", url: "./releases" },
  ],
  // Shares from a phone or browser open the Capture sheet on the one-page app
  shareTarget: { action: "./capture" },
  offline: {
    // The built files are added by the build, which knows their hashed names
    shell: [
      "./",
      "manifest.webmanifest",
      "icons/icon-192.png",
      "icons/icon-512.png",
      "icons/maskable-512.png",
    ],
  },
  manifest: {
    categories: ["developer", "productivity"],
    launch_handler: { client_mode: "navigate-existing" },
  },
});
