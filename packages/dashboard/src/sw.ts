/**
 * The service worker, bundled to `sw.js`: keeps the app shell so the app
 * starts offline, and shows Web Push notifications for installed web PWAs and
 * opens their link on click. Each notification closes itself once the
 * `data.expires` its push carried has passed. Each build's worker carries its
 * own version, so it replaces the last one and its cache, and takes over open
 * pages by itself.
 */
import { decodePushPayload } from "@timmo001/groundwork-pwa/push";
import {
  servePush,
  serveShell,
  type PushWorkerScope,
  type ShellWorkerScope,
} from "@timmo001/groundwork-pwa/worker";
import config from "../pwa.config.ts";

declare const self: ShellWorkerScope & PushWorkerScope;

/** The worker's registration, whose expired notifications are closed from. */
declare const registration: {
  readonly getNotifications: () => Promise<
    ReadonlyArray<{
      readonly tag: string;
      readonly data: unknown;
      readonly close: () => void;
    }>
  >;
};

// The server's own routes are live, so they always go to the network rather
// than being answered from the cache
const live = ["api/", "push/"].map(
  (path) => new URL(path, self.location.href).href,
);

serveShell(self, config, {
  routes: [
    ({ request }) =>
      live.some((prefix) => request.url.startsWith(prefix))
        ? fetch(request)
        : undefined,
  ],
});

servePush(self, config);

/**
 * Closes the notifications whose `data.expires` has passed, but for the one
 * with `keep`'s tag, which a push is showing now. A browser can't time a
 * notification out, and a push that shows nothing costs the site its push in
 * some browsers, so this runs as each push arrives and as the app's pages
 * load, rather than at each one's expiry.
 */
const closeExpired = (keep?: string) =>
  registration.getNotifications().then((shown) => {
    const now = Date.now();

    for (const notification of shown) {
      const expires = Number(
        decodePushPayload(JSON.stringify(notification.data))?.data?.["expires"],
      );

      if (notification.tag !== keep && expires <= now) notification.close();
    }
  });

/** When the app's pages last closed expired notifications, so it's once a minute at most. */
let lastClosed = 0;

self.addEventListener("fetch", (event) => {
  const now = Date.now();

  if (now - lastClosed < 60_000) return;

  lastClosed = now;
  event.waitUntil(closeExpired());
});

self.addEventListener("push", (event) => {
  const payload = decodePushPayload(event.data?.text() ?? "");

  event.waitUntil(closeExpired(payload?.ongoing?.id ?? payload?.tag));
});
