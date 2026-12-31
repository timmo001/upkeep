/**
 * Who ended a session, in words, for the Log line the server writes as it ends
 * one and for the chat's banner.
 */
import { Match } from "effect";
import type { Ended } from "./Schema.ts";

/** Who did it to `it`: "General ended it", "you archived this agent". */
export const whoEnded = ({ by, name }: Ended, it: string) =>
  Match.value(by).pipe(
    Match.when("user", () => `you archived ${it}`),
    Match.when("agent", () => `${name ?? "an agent"} ended ${it}`),
    Match.when("upkeep", () => `Upkeep ended ${it}`),
    Match.when("gone", () => `${it} was gone from OpenCode`),
    Match.exhaustive,
  );
