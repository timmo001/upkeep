/**
 * The service worker, bundled to `sw.js`: keeps the app shell so the app
 * starts offline, and shows Web Push notifications for installed web PWAs and
 * opens their link on click. A button that carries an answer for a held item
 * (Allow once, Deny) answers it in place instead, as the dashboard, from what
 * the page last kept (`worker-session.ts`), and brings the dashboard forward at
 * the item (in its open window, else a new one) only when that fails. The
 * worker names no build version to the server, so one older than the server
 * isn't refused with a 426 as it answers. Each notification closes itself once the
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
import { Option } from "effect";
import config from "../pwa.config.ts";
import {
  answerInPlace,
  decodeAnswer,
  workerSession,
} from "./shell/worker-session.ts";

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

/** Opens the dashboard at `target`, in the window already open on it when there is one, as a tap on a plain notification does. */
const bringForward = (target: string) =>
  self.clients
    .matchAll({ type: "window", includeUncontrolled: true })
    .then(async (windows) => {
      const base = new URL("./", self.location.href).href;
      const existing = windows.find(({ url }) => url.startsWith(base));

      if (existing === undefined) return self.clients.openWindow(target);

      await existing.navigate(target);

      return existing.focus();
    });

serveShell(self, config, {
  routes: [
    // Only reads: what's sent goes to the network anyway, and a browser says
    // nothing of an upload's progress once the worker takes the request
    ({ request }) =>
      request.method === "GET" &&
      live.some((prefix) => request.url.startsWith(prefix))
        ? fetch(request)
        : undefined,
  ],
});

// Registered before the push worker's own tap handler, which opens a button's
// link, so an answer the button carries takes the tap first
self.addEventListener("notificationclick", (event) => {
  const payload = decodePushPayload(JSON.stringify(event.notification.data));

  const action =
    event.action === undefined || event.action === ""
      ? undefined
      : payload?.actions?.[Number(event.action)];

  const answer = Option.flatMap(
    Option.fromNullishOr(action?.request),
    (request) =>
      request.path === "held.answer"
        ? decodeAnswer(request.body)
        : Option.none(),
  );

  if (Option.isNone(answer)) return;

  event.stopImmediatePropagation();
  event.notification.close();

  event.waitUntil(
    workerSession()
      .then((session) =>
        session === undefined ? "failed" : answerInPlace(session, answer.value),
      )
      .then((outcome) =>
        outcome === "answered"
          ? undefined
          : bringForward(
              new URL(action?.link ?? payload?.link ?? "./", self.location.href)
                .href,
            ),
      ),
  );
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
