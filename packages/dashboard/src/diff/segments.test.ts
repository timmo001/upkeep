/**
 * What a line note draws as code: code spans as a markdown reader finds them,
 * so a double-backtick span holds the backticks inside it.
 */
import { expect, test } from "bun:test";
import { segmentsOf } from "./segments.ts";

test("a double-backtick span keeps its inner backticks, with nothing empty", () => {
  // A review comment on a public pull request, as its quote reads
  expect(
    segmentsOf(
      'wildcard key types like `` `panel.${string}` `` let `localize("panel.config_typo")` pass.',
    ),
  ).toEqual([
    { code: false, text: "wildcard key types like " },
    { code: true, text: "`panel.${string}`" },
    { code: false, text: " let " },
    { code: true, text: 'localize("panel.config_typo")' },
    { code: false, text: " pass." },
  ]);
});

test("backticks with no partner of their own length stay as they are", () => {
  expect(segmentsOf("a ``` b `c` d`")).toEqual([
    { code: false, text: "a ``` b " },
    { code: true, text: "c" },
    { code: false, text: " d`" },
  ]);
});
