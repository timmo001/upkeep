/**
 * What `<upkeep-diff commentable>` adds to a drawn diff: every line can be
 * pressed, by pointer or from the keyboard, and a comment's field sits under
 * its line. The fields are kept, so a redraw never loses what's typed.
 */

/** A comment on a side and line of a file; an empty `text` is a field just opened. */
export interface LineComment {
  readonly path: string;
  readonly side: "old" | "new";
  readonly line: number;
  readonly text: string;
}

export type LineSpot = Omit<LineComment, "text">;

/** What the drawing library is handed to leave room under a line. */
export interface CommentSlot extends LineSpot {
  readonly comment: true;
}

export const spotKey = (spot: LineSpot) =>
  `${spot.path}:${spot.side}:${spot.line}`;

const spotOf = (path: string, row: HTMLElement): LineSpot => ({
  path,
  side: row.dataset.lineType === "change-deletion" ? "old" : "new",
  line: Number(row.dataset.line),
});

const whereOf = (spot: LineSpot) =>
  `${spot.path.split("/").at(-1)} ${spot.side === "old" ? "removed " : ""}line ${spot.line}`;

export class Fields {
  readonly #made = new Map<string, HTMLElement>();

  constructor(private readonly typed: (comment: LineComment) => void) {}

  field(spot: LineSpot, text: string) {
    const key = spotKey(spot);
    const made = this.#made.get(key);

    if (made !== undefined) return made;

    const box = document.createElement("div");
    const area = document.createElement("textarea");

    box.className = "line-comment";
    area.rows = 2;
    area.placeholder = "Comment on this";
    area.setAttribute("aria-label", `Comment on ${whereOf(spot)}`);
    area.value = text;
    area.addEventListener("input", () =>
      this.typed({
        path: spot.path,
        side: spot.side,
        line: spot.line,
        text: area.value,
      }),
    );
    box.append(area);
    this.#made.set(key, box);

    return box;
  }

  focus(spot: LineSpot) {
    this.#made.get(spotKey(spot))?.querySelector("textarea")?.focus();
  }

  /** Drops the fields that aren't wanted any more, and takes the text given. */
  keep(comments: ReadonlyArray<LineComment>) {
    for (const [key, box] of this.#made) {
      const comment = comments.find((each) => spotKey(each) === key);
      const area = box.querySelector("textarea");

      if (comment === undefined) this.#made.delete(key);
      else if (area !== null && area.value !== comment.text)
        area.value = comment.text;
    }
  }
}

const listening = new WeakSet<ShadowRoot>();

const rowsOf = (root: ShadowRoot) =>
  [...root.querySelectorAll("[data-line]")].flatMap((row) =>
    row instanceof HTMLElement ? [row] : [],
  );

const moveTo = (rows: ReadonlyArray<HTMLElement>, to: HTMLElement) => {
  for (const row of rows) row.tabIndex = row === to ? 0 : -1;

  to.focus();
};

/**
 * Makes a drawn file's lines one tab stop: the arrows, Home and End move
 * between them, removed lines too, and Enter or Space presses one.
 */
export const keyboardLines = (
  root: ShadowRoot,
  path: string,
  press: (spot: LineSpot) => void,
) => {
  const rows = rowsOf(root);
  const current = rows.find((row) => row.tabIndex === 0) ?? rows[0];

  for (const row of rows) {
    const spot = spotOf(path, row);

    row.tabIndex = row === current ? 0 : -1;
    row.setAttribute("role", "button");
    row.setAttribute(
      "aria-label",
      `Comment on ${spot.side === "old" ? "removed " : ""}line ${spot.line}: ${row.textContent?.trim() ?? ""}`,
    );
  }

  if (listening.has(root)) return;

  listening.add(root);
  root.addEventListener("keydown", (event) => {
    const row = event.target;

    if (
      !(event instanceof KeyboardEvent) ||
      !(row instanceof HTMLElement) ||
      row.dataset.line === undefined ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;

    const all = rowsOf(root);
    const at = all.indexOf(row);

    const to = {
      ArrowDown: all[at + 1],
      ArrowUp: all[at - 1],
      Home: all[0],
      End: all.at(-1),
    }[event.key];

    if (event.key === "Enter" || event.key === " ") press(spotOf(path, row));
    else if (to !== undefined) moveTo(all, to);
    else if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;

    event.preventDefault();
    event.stopPropagation();
  });
};
