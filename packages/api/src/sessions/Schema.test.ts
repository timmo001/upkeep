/**
 * Properties of the rules the session schemas encode: an attachment holds at
 * most 10 MiB and a message's together 25 MiB, a message's text may be empty
 * only when it brings attachments, and the context use is a percentage.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Schema } from "effect";
import {
  Attachment,
  Attachments,
  ContextPct,
  maxAttachmentBytes,
  maxAttachmentsBytes,
  Say,
} from "./Schema.ts";

/** Base64 of `blocks` blocks of 3 bytes each. */
const dataOf = (blocks: number) => "A".repeat(blocks * 4);

const file = (blocks: number) => ({
  name: "file.bin",
  mime: "application/octet-stream",
  data: dataOf(blocks),
});

const one = { name: "a.png", mime: "image/png", data: "AAAA" };

propTest(
  "an attachment is accepted exactly when it decodes to at most 10 MiB",
  { maxRuns: 20 },
  property(
    gen.int({
      min: Math.floor(maxAttachmentBytes / 3) - 4,
      max: Math.floor(maxAttachmentBytes / 3) + 4,
    }),
    (blocks) => {
      expect(Schema.is(Attachment)(file(blocks))).toBe(
        blocks * 3 <= maxAttachmentBytes,
      );
    },
  ),
);

propTest(
  "a message's attachments are accepted exactly when together they decode to at most 25 MiB",
  { maxRuns: 20 },
  property(gen.int({ min: 1, max: 4 }), (count) => {
    // 8 MiB less a little, so each passes alone
    const blocks = Math.floor((8 * 1024 * 1024) / 3);

    expect(
      Schema.is(Attachments)(Array.from({ length: count }, () => file(blocks))),
    ).toBe(count * blocks * 3 <= maxAttachmentsBytes);
  }),
);

propTest(
  "a message's text may be empty only when attachments come with it",
  property(
    gen.record({
      text: gen.constantFrom("", "hello"),
      attached: gen.bool(),
    }),
    ({ text, attached }) => {
      expect(
        Schema.is(Say)({
          key: "k",
          session: "ses_1",
          text,
          ...(attached && { attachments: [one] }),
        }),
      ).toBe(text !== "" || attached);
    },
  ),
);

propTest(
  "the context use is a whole percentage from 0 to 100",
  property(gen.int({ min: -5, max: 105 }), (pct) => {
    expect(Schema.is(ContextPct)(pct)).toBe(pct >= 0 && pct <= 100);
  }),
);
