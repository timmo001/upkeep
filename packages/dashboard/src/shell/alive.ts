/**
 * Notices a socket that died with nothing to say so, as a phone's does while
 * it sleeps or changes network. Asked when the page is shown or the network
 * changes, rather than waiting for the next ping to go unanswered, and closed
 * when nothing comes back, so the page connects again at once.
 */
import { constPing } from "effect/rpc/RpcMessage";
import type { Socket } from "effect/socket";

/** How long a socket has to answer before it's taken as dead. */
const answerWithin = 3000;

export const noticeDead = (socket: Socket.WebSocketLike) => {
  // A worker or a test has no page to be shown, and its socket no events to send
  if (typeof document === "undefined" || !(socket instanceof WebSocket)) return;

  const connection =
    "connection" in navigator && navigator.connection instanceof EventTarget
      ? navigator.connection
      : undefined;

  let heard = 0;
  let asked: number | undefined;

  const ask = () => {
    if (
      document.visibilityState !== "visible" ||
      socket.readyState !== WebSocket.OPEN ||
      asked !== undefined
    )
      return;

    const before = heard;

    // The protocol's own ping, which any server answers
    socket.send(JSON.stringify(constPing));

    asked = window.setTimeout(() => {
      asked = undefined;

      if (heard !== before) return;

      // A browser can hold a dead socket's close back for minutes, so it's said here
      socket.dispatchEvent(
        new CloseEvent("close", { code: 4000, reason: "No answer" }),
      );
      socket.close();
    }, answerWithin);
  };

  const watched: ReadonlyArray<readonly [EventTarget, string]> = [
    [document, "visibilitychange"],
    [window, "online"],
    [window, "offline"],
    ...(connection === undefined ? [] : [[connection, "change"] as const]),
  ];

  for (const [target, event] of watched) target.addEventListener(event, ask);

  socket.addEventListener("message", () => heard++);

  socket.addEventListener("close", () => {
    window.clearTimeout(asked);

    for (const [target, event] of watched)
      target.removeEventListener(event, ask);
  });
};
