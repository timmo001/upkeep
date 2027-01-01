import { Stream } from "effect";
import { woken } from "../sessions/watch.ts";

/** `due`, and once more each time the page is shown again, with nothing while it's hidden. */
export const whileShown = <A, E, R>(due: Stream.Stream<A, E, R>) =>
  Stream.merge(due, Stream.fromEffectRepeat(woken)).pipe(
    Stream.filter(() => document.visibilityState === "visible"),
  );
