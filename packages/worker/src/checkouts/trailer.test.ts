/**
 * The run trailer as properties: reading what was written gives the run
 * back, writing twice changes nothing, other trailers survive, and a line in
 * the body that only looks like the trailer is never read.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import * as Trailer from "./trailer.ts";

const run = gen.stringOf(
  gen.constantFrom(..."abcdef0123456789_.:-".split("")),
  {
    minLength: 1,
    maxLength: 12,
  },
);

const text = gen.constantFrom(
  "Update the pins",
  "Fix the build",
  "Why: it broke",
  "- one change",
  "see https://example.test/a: b",
  "",
  "  indented",
  "Upkeep-Run: from the body",
);

const known = gen.constantFrom(
  "Signed-off-by: A <a@example.test>",
  "Co-authored-by: B <b@example.test>",
  "Fixes: #12",
);

const lines = gen.array(text, { maxLength: 6 });

const message = lines.map((body) => body.join("\n"));

propTest(
  "the run written is the run read, for any message",
  property(message, run, (text, id, cx) => {
    cx.collect(text.trim() === "" ? "empty" : "text");

    expect(Trailer.runOf(Trailer.with(text, id))).toBe(id);
  }),
);

propTest(
  "adding the trailer twice changes nothing, and a new run takes the old one's place",
  property(message, run, run, (text, one, other) => {
    const once = Trailer.with(text, one);

    expect(Trailer.with(once, one)).toBe(once);
    expect(Trailer.runOf(Trailer.with(once, other))).toBe(other);
    expect(
      Trailer.with(once, other)
        .split(/\n[ \t]*\n/)
        .at(-1)
        ?.split("\n")
        .filter((each) => each.startsWith("Upkeep-Run:")),
    ).toHaveLength(1);
  }),
);

propTest(
  "other trailers and the body are kept",
  property(
    lines,
    gen.array(known, { maxLength: 3 }),
    gen.option(run, { nil: undefined }),
    run,
    (body, trailers, stale, id) => {
      const text = [
        "Subject",
        "",
        ...body.filter((each) => each !== "" && !each.includes(":")),
        "",
        ...trailers,
        ...(stale === undefined ? [] : [`Upkeep-Run: ${stale}`]),
      ].join("\n");

      const out = Trailer.with(text, id);

      for (const each of trailers) expect(out).toContain(each);

      expect(out.startsWith("Subject\n")).toBe(true);
      expect(Trailer.runOf(out)).toBe(id);
      expect(
        out
          .split(/\n[ \t]*\n/)
          .at(-1)
          ?.split("\n")
          .filter((each) => each.startsWith("Upkeep-Run:")),
      ).toHaveLength(1);
    },
  ),
);

propTest(
  "a trailer-looking line outside the last paragraph is never the run",
  property(run, lines, (id, body) => {
    const text = `Subject\n\nUpkeep-Run: ${id}\n\nplain closing text\n${body
      .filter((each) => !each.includes(":"))
      .join("\n")}`;

    expect(Trailer.runOf(text)).toBeUndefined();
  }),
);

propTest(
  "the ids Upkeep makes are safe to quote",
  property(run, (id) => {
    expect(Trailer.isSafe(id)).toBe(true);
    expect(Trailer.isSafe(`${id} x`)).toBe(false);
    expect(Trailer.isSafe(`${id}'`)).toBe(false);
  }),
);

const who = "a-app[bot] <1+a-app[bot]@users.noreply.github.com>";

propTest(
  "crediting twice changes nothing, others stay, and taking it off leaves none",
  property(
    lines,
    gen.array(known, { maxLength: 3 }),
    run,
    (body, trailers, id) => {
      const text = Trailer.with(
        ["Subject", "", ...body, "", ...trailers].join("\n"),
        id,
      );

      const once = Trailer.credit(text, who);

      expect(Trailer.credit(once, who)).toBe(once);
      expect(Trailer.runOf(once)).toBe(id);

      for (const each of trailers) expect(once).toContain(each);

      expect(Trailer.uncredit(once, who)).toBe(text);
    },
  ),
);
