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
    // Launchers show the first four on a long press, so the daily ones lead.
    // Sheets open over the one page from `?sheet=`; there are no other routes
    { name: "Chat", url: "./" },
    { name: "Decisions", url: "./?sheet=decisions" },
    { name: "Work", url: "./?sheet=work" },
    { name: "Search", url: "./?sheet=search" },
    { name: "Automations", url: "./?sheet=automations" },
  ],
  // Shares from a phone or browser open the chat, where they're sent on
  shareTarget: { action: "./" },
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
