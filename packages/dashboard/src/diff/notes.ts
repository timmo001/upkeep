/**
 * A line note as `<upkeep-diff>` shows it, under the lines it's about or
 * above their file: why they changed and who asked, with their words and the
 * link. The words are GitHub's and an agent's, so they're drawn as text.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import {
  type ReviewExplanation,
  type ReviewNote,
  sourceLead,
  sourceLinkWords,
} from "@upkeep/api/held/Schema";
import { html, nothing } from "lit";
import { linkOf } from "../pull-requests/model.ts";

/** One file of a change that comes explained. */
export type ExplainedFile =
  ReviewExplanation["chapters"][number]["files"][number];

/** Plain text with what it puts in backticks drawn as code. */
const coded = (text: string) => {
  const parts = text.split("`");

  return parts.length % 2 === 0
    ? text
    : parts.map((part, at) =>
        at % 2 === 1 ? html`<code>${part}</code>` : part,
      );
};

const linesOf = ({ lineStart, lineEnd, side }: ReviewNote) =>
  `${lineStart === lineEnd ? `Line ${lineStart}` : `Lines ${lineStart}-${lineEnd}`}${side === "old" ? " before the change" : ""}`;

/** One note. `placed` is false above the file, where it says which lines it means. */
export const noteCard = (note: ReviewNote, placed: boolean) =>
  html`<gw-alert tone="info" data-note=${`${note.side}:${note.lineEnd}`}>
    ${
      placed && note.lineStart === note.lineEnd
        ? nothing
        : html`<p class="at">${linesOf(note)}</p>`
    }
    ${note.text === "" ? nothing : html`<p class="why">${coded(note.text)}</p>`}
    ${note.sources.map((source) => {
      const address = source.url === undefined ? undefined : linkOf(source.url);

      return html`<p class="source" data-source>
        ${sourceLead(source)}${source.quote === undefined ? "" : html`: “${coded(source.quote)}”`}
        ${
          address === undefined
            ? nothing
            : html`<a href=${address} target="_blank" rel="noopener noreferrer"
                >${sourceLinkWords[source.what]}</a
              >`
        }
      </p>`;
    })}
  </gw-alert>`;
