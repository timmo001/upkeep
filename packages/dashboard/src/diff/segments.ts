/**
 * A line note's plain text split at its code spans, a pure module. `code`
 * says a segment is what a span holds, less the space each side that lets it
 * start or end with a backtick; the rest is drawn as it is.
 */
import { codeSpans } from "@upkeep/api/held/code-spans";

export interface Segment {
  readonly code: boolean;
  readonly text: string;
}

export const segmentsOf = (text: string): ReadonlyArray<Segment> => {
  const segments: Array<Segment> = [];
  let read = 0;

  for (const match of text.matchAll(codeSpans)) {
    const ticks = match[1]?.length ?? 0;

    segments.push(
      { code: false, text: text.slice(read, match.index) },
      {
        code: true,
        text: match[0].slice(ticks, -ticks).replace(/^ (.*[^ ].*) $/s, "$1"),
      },
    );
    read = match.index + match[0].length;
  }

  return [...segments, { code: false, text: text.slice(read) }];
};
