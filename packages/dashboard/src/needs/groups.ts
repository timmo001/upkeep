/**
 * What the Needs-you column shows of the open held items, as a pure function
 * so it can be property-tested: every permission prompt first, then the rest
 * in the four groups the column names, each item in exactly one place and in
 * the order it came in (the server's own held order).
 */
import type { Held, HeldKind } from "@upkeep/api/held/Schema";

export type GroupId = "now" | "reviews" | "github";

export interface Group {
  readonly id: GroupId;
  readonly label: string;
  readonly items: ReadonlyArray<Held>;
}

export interface Needs {
  /** Every open permission prompt, above everything else. */
  readonly permissions: ReadonlyArray<Held>;
  /** The groups with something in them. */
  readonly groups: ReadonlyArray<Group>;
}

const labels: Readonly<Record<GroupId, string>> = {
  now: "Now",
  reviews: "Reviews and decisions",
  github: "GitHub asks you",
};

const groupOf: Readonly<Record<Exclude<HeldKind, "permission">, GroupId>> = {
  failure: "now",
  "unowned-session": "now",
  decision: "reviews",
  review: "reviews",
  output: "reviews",
  "wiki-change": "reviews",
  landing: "reviews",
  "asks-you": "github",
};

const order: ReadonlyArray<GroupId> = ["now", "reviews", "github"];

/** Who is asking in a permission's title, `<agent> asks: <command>`. */
export const askerOf = (item: Held) => {
  const at = item.title.indexOf(" asks: ");

  return at === -1 ? item.title : item.title.slice(0, at);
};

export const needsOf = (open: ReadonlyArray<Held>): Needs => {
  // A permission a coordinator has isn't his yet
  const shown = open.filter(
    (item) => item.state === "open" && item.withCoordinator === undefined,
  );

  return {
    permissions: shown.filter((item) => item.kind === "permission"),
    groups: order.flatMap((id) => {
      const items = shown.filter(
        (item) => item.kind !== "permission" && groupOf[item.kind] === id,
      );

      return items.length === 0 ? [] : [{ id, label: labels[id], items }];
    }),
  };
};
