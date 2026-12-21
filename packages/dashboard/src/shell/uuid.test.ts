/**
 * Properties of the page's id maker: with `randomUUID` missing, as on a page
 * that isn't a secure context, it still gives a well-formed v4 UUID for any
 * bytes, and with `randomUUID` there it uses it.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { uuid } from "./uuid.ts";

const v4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

propTest(
  "without randomUUID any 16 bytes make a v4 UUID",
  property(
    gen.array(gen.int(0, 255), { minLength: 16, maxLength: 16 }),
    (bytes) => {
      const id = uuid({
        getRandomValues: <T extends ArrayBufferView | null>(array: T): T => {
          if (array instanceof Uint8Array) array.set(bytes);

          return array;
        },
      });

      expect(id).toMatch(v4);
    },
  ),
);

test("randomUUID is used when the browser has it, and the real one works as is", () => {
  const id = "11111111-2222-4333-8444-555555555555";

  expect(
    uuid({ getRandomValues: <T>(array: T) => array, randomUUID: () => id }),
  ).toBe(id);
  expect(uuid()).toMatch(v4);
  expect(uuid()).not.toBe(uuid());
});
