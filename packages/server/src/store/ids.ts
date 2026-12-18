/**
 * Sortable ids for every server part: the prefix, then the Clock's
 * milliseconds as 10 Crockford base32 characters, then 16 from `Random`. An
 * id made later sorts later (the alphabet is in ASCII order), which Log's
 * `before` cursor relies on; ids in the same millisecond differ by their
 * random tail. Time and randomness come from Effect so Tear can replay.
 */
import { Clock, Effect, Random } from "effect";

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const timeLength = 10;
const randomLength = 16;

const encodeTime = (millis: number) => {
  let rest = millis;
  let out = "";

  for (let index = 0; index < timeLength; index++) {
    out = alphabet.charAt(rest % 32) + out;
    rest = Math.floor(rest / 32);
  }

  return out;
};

export const newId = Effect.fn("ids.newId")(function* (prefix: string) {
  const now = yield* Clock.currentTimeMillis;

  let tail = "";

  for (let index = 0; index < randomLength; index++) {
    tail += alphabet.charAt(yield* Random.nextIntBetween(0, 31));
  }

  return `${prefix}_${encodeTime(now)}${tail}`;
});
