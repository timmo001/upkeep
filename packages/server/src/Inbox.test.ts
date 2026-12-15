/**
 * A pasted link code carries the secret that pairs Upkeep with an Inbox, so
 * it may only ever be sent to a tailnet name over https, as Plannotator
 * itself allows. The thread list Upkeep passes on keeps only the sections
 * that need the person, in the Inbox's own order.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Option } from "effect";
import { needingYou, parseOffer, waitingIn } from "./Inbox";

const sectionIds = [
  "stopped",
  "holding",
  "waiting",
  "new",
  "sent",
  "quiet",
] as const;

propTest(
  "only Stopped, Holding, Waiting and New reach the page, in that order, and New is never told",
  property(
    gen.array(gen.constantFrom(...sectionIds), { minLength: 0, maxLength: 8 }),
    gen.array(gen.int({ min: 0, max: 3 }), { minLength: 8, maxLength: 8 }),
    (order, counts) => {
      const ids = [...new Set(order)];

      const list = {
        sections: ids.map((id, at) => ({
          id,
          label: id,
          threads: Array.from({ length: counts[at] ?? 0 }, (_, n) => ({
            thread_id: `${id}-${n}`,
            // Quiet and Sent rows whose last word is an agent's carry this too
            waiting_on_person: true,
            last_at: "2026-12-01T00:00:00Z",
          })),
        })),
      };

      const cut = needingYou(list);

      expect(cut.sections.map((section) => section.id)).toEqual(
        sectionIds.slice(0, 4).filter((id) => ids.includes(id)),
      );

      for (const section of cut.sections) {
        expect(
          section.threads.every(
            (thread) =>
              thread.section === section.id &&
              thread.id.startsWith(`${section.id}-`),
          ),
        ).toBe(true);
      }

      const told = waitingIn("ibx_1", cut).map((each) => each.thread);

      expect(told).toEqual(
        cut.sections
          .filter((section) => section.id !== "new")
          .flatMap((section) => section.threads.map((thread) => thread.id)),
      );
    },
  ),
);

const link = (tailnet?: string) =>
  `plannotator://link?v=1&id=ibx_01ABC&name=laptop${
    tailnet === undefined ? "" : `&tailnet=${tailnet}`
  }&secret=s3cret&code=123456`;

test("a link code's tailnet door is taken over https for a ts.net name only", () => {
  expect(
    Option.getOrNull(parseOffer(link("laptop.example.ts.net:8443"))),
  ).toEqual({
    id: "ibx_01ABC",
    name: "laptop",
    tailnet: "https://laptop.example.ts.net:8443",
    secret: "s3cret",
  });

  for (const elsewhere of ["evil.example.com:8443", "100.64.0.1:8443"]) {
    expect(Option.getOrNull(parseOffer(link(elsewhere)))?.tailnet).toBeNull();
  }

  expect(Option.getOrNull(parseOffer(link()))?.tailnet).toBeNull();
});

test("anything but a whole link code is turned down", () => {
  for (const pasted of [
    "123456",
    "https://laptop.example.ts.net:8443/",
    "plannotator://pair?v=1&id=ibx_01ABC&secret=s3cret",
    "plannotator://link?v=2&id=ibx_01ABC&secret=s3cret",
    "plannotator://link?v=1&id=ibx_01ABC",
  ]) {
    expect(Option.isNone(parseOffer(pasted))).toBe(true);
  }
});
