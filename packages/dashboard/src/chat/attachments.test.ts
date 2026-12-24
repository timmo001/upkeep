/**
 * Properties of the composer's attachments and of a steered message in the
 * outbox: the caps hold whatever order files arrive in, a file that fits is
 * never refused, a name and a type always come out, and a message that
 * steers goes ahead of the ones waiting but never ahead of one on its way.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  maxAttachmentBytes,
  maxAttachmentCount,
  maxAttachmentsBytes,
} from "@upkeep/api/files";
import {
  admit,
  mimeOf,
  nameOf,
  refusalLines,
  sizeLabel,
} from "./attachments.ts";
import { enqueue, type Entry, mark, next } from "./outbox.ts";

const sizes = gen.array(gen.int(0, maxAttachmentBytes + 1024 * 1024), {
  minLength: 0,
  maxLength: 8,
});

const incoming = (all: ReadonlyArray<number>) =>
  all.map((bytes, index) => ({ name: `f${index}`, bytes }));

propTest(
  "the files taken never pass the cap each or the cap together, and every refusal says which file",
  property(gen.tuple(sizes, sizes), ([heldSizes, newSizes]) => {
    const held = heldSizes
      .filter((bytes) => bytes <= maxAttachmentBytes)
      .reduce<Array<{ bytes: number }>>((kept, bytes) => {
        const total = kept.reduce((sum, each) => sum + each.bytes, 0);

        return total + bytes > maxAttachmentsBytes
          ? kept
          : [...kept, { bytes }];
      }, []);

    const files = incoming(newSizes);
    const verdict = admit(held, files);

    const taken = verdict.fits.map((at) => files[at]?.bytes ?? 0);

    const total =
      held.reduce((sum, each) => sum + each.bytes, 0) +
      taken.reduce((sum, each) => sum + each, 0);

    expect(taken.every((bytes) => bytes <= maxAttachmentBytes)).toBe(true);
    expect(total).toBeLessThanOrEqual(maxAttachmentsBytes);
    expect(verdict.fits.length + verdict.refused.length).toEqual(files.length);

    for (const each of verdict.refused)
      expect(files.some((file) => each.why.startsWith(file.name))).toBe(true);
  }),
);

propTest(
  "a lone file under the cap is taken, and nothing fits beside a full total",
  property(gen.int(0, maxAttachmentBytes), (bytes) => {
    const alone = admit([], [{ name: "a", bytes }]);

    expect(alone.fits).toEqual([0]);
    expect(
      admit([{ bytes: maxAttachmentsBytes }], [{ name: "a", bytes: 1 }]).fits,
    ).toEqual([]);
  }),
);

propTest(
  "no more files are ever held than the count cap, and those over it are told together",
  property(
    gen.tuple(gen.int(0, maxAttachmentCount), gen.int(0, 30)),
    ([held, arriving]) => {
      const verdict = admit(
        Array.from({ length: held }, () => ({ bytes: 1 })),
        incoming(Array.from({ length: arriving }, () => 1)),
      );

      const over = Math.max(0, held + arriving - maxAttachmentCount);

      expect(verdict.fits.length).toEqual(arriving - over);
      expect(refusalLines(verdict.refused)).toEqual(
        over > 1
          ? [`A message holds at most 20 files, so ${over} weren't attached`]
          : verdict.refused.map((each) => each.why),
      );
    },
  ),
);

propTest(
  "a size always reads with a unit, and a name and type always come out",
  property(
    gen.tuple(
      gen.int(0, maxAttachmentBytes),
      gen.constantFrom("", "image.png", "image.jpeg", "shot.png", "notes"),
      gen.constantFrom("", "image/png", "text/plain"),
      gen.int(1, 9),
    ),
    ([bytes, name, type, count]) => {
      expect(sizeLabel(bytes)).toMatch(/^\d+(\.\d)? (B|KiB|MiB)$/);
      expect(mimeOf(name, type)).not.toEqual("");
      expect(nameOf(name, type, count)).not.toEqual("");

      // Only a screenshot's generic name is replaced
      if (name === "shot.png" || name === "notes")
        expect(nameOf(name, type, count)).toEqual(name);
    },
  ),
);

const entry = (key: string, status: Entry["status"], steer = false): Entry => ({
  key,
  scope: "a",
  text: key,
  at: 0,
  seen: 0,
  status,
  ...(steer && { steer: true }),
});

propTest(
  "a steered message goes next, ahead of everything waiting, but behind a message already on its way",
  property(
    gen.array(gen.constantFrom("queued" as const, "failed" as const), {
      minLength: 0,
      maxLength: 5,
    }),
    (waiting) => {
      const before = [
        entry("sending", "sending"),
        ...waiting.map((status, index) => entry(`w${index}`, status)),
      ];

      const after = enqueue(before, {
        key: "steer",
        scope: "a",
        text: "steer",
        at: 1,
        users: [],
        steer: true,
      });

      const keys = after.map((each) => each.key);

      expect(keys.indexOf("sending")).toBeLessThan(keys.indexOf("steer"));

      for (const each of waiting.keys())
        expect(keys.indexOf("steer")).toBeLessThan(keys.indexOf(`w${each}`));

      // Once the one on its way has gone, the steered message is what is sent next
      const settled = mark(after, "sending", "sent");

      expect(next(settled, "a")?.key).toEqual("steer");
    },
  ),
);

propTest(
  "a message that doesn't steer goes last, and files ride along only when there are some",
  property(gen.int(0, 3), (count) => {
    const files = Array.from({ length: count }, (_, index) => ({
      name: `f${index}`,
      bytes: index,
    }));

    const after = enqueue([entry("first", "queued")], {
      key: "second",
      scope: "a",
      text: "second",
      at: 1,
      users: [],
      files,
    });

    expect(after.map((each) => each.key)).toEqual(["first", "second"]);
    expect(after[1]?.files === undefined).toEqual(count === 0);
  }),
);
