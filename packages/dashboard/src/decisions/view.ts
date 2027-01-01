/**
 * What Decisions shows, as pure functions over the held items: which of them
 * are visible under the personal/work split and the coordinator filter, and
 * how one change from `held.changes` lands in the list. Both work on the
 * server's own `HeldOrder`, so the list is in the same order wherever it was
 * built, and a change moves or removes one item without loading anything.
 */
import { heldOrder } from "@upkeep/api/held/order";
import {
  coveredByScript,
  isScriptStanding,
  pulledBackLine,
  recordedLine,
  scriptChoice,
} from "@upkeep/api/held/Schema";
import { isSkillsSubject } from "@upkeep/api/runs/heal";
import type { Held, HeldKind, PermissionScope } from "@upkeep/api/held/Schema";
import type { Message } from "@upkeep/api/coordinators/Schema";
import type {
  CoordinatorId,
  HeldId,
  RepoSlug,
  RunId,
  SessionId,
  WikiPath,
  WorkId,
} from "@upkeep/api/ids";
import { codeSpans } from "@upkeep/api/held/code-spans";
import type { Scope } from "@upkeep/api/pull-requests";
import { Data, DateTime } from "effect";

export const kindLabel: Readonly<Record<HeldKind, string>> = {
  decision: "Decision",
  permission: "Permission",
  review: "Review",
  failure: "Failure",
  output: "Output",
  "wiki-change": "Wiki change",
  "unowned-session": "Needs an owner",
  "asks-you": "Asks you",
  landing: "Landing",
};

/** "Allow for" takes one of these. */
export const scopes: ReadonlyArray<{
  readonly id: PermissionScope;
  readonly label: string;
}> = [
  { id: "these-repos", label: "These repositories" },
  { id: "all-repos", label: "All repositories" },
  { id: "globally", label: "Everywhere" },
];

/** The coordinator that has a permission before the user, while one does. */
export const coordinatorHas = (item: Held) => item.withCoordinator;

/** Urgent is for the user's own: not while a coordinator has it. */
export const marksUrgent = (item: {
  readonly urgent: boolean;
  readonly withCoordinator?: unknown;
}) => item.urgent && item.withCoordinator === undefined;

/** A label where there's no code type, such as a menu or a toast. */
export const plainLabel = (text: string) =>
  text.replace(codeSpans, (found: string, ticks: string) =>
    found.slice(ticks.length, -ticks.length).trim(),
  );

/** How an item that is no longer open was settled, as its read-only page says it: never an agent's pull-back or recorded answer as his own. */
export const closedLine = (item: Held) => {
  const pulled = pulledBackLine(item);

  if (pulled !== undefined) return pulled;

  switch (item.state) {
    case "open":
      return "Still open";
    case "superseded":
      return "Replaced by a newer one";
    case "withdrawn":
      return "Withdrawn";
    case "answered": {
      const recorded = recordedLine(item.answer);

      if (recorded !== undefined) return recorded;

      // `picked` is what was pressed, where `choice` is what OpenCode was told
      const pick = item.answer?.picked;
      const standing = item.answer?.standing;

      if (pick === undefined && standing !== undefined)
        return isScriptStanding(standing)
          ? coveredByScript
          : "Allowed by your lasting answer";

      const choice = item.choices.find(
        (each) => each.id === (pick ?? item.answer?.choice),
      );

      if (pick === scriptChoice && choice !== undefined)
        return plainLabel(choice.label)
          .replace(/^Allow /, "You allowed ")
          .replace(/this script ends$/, "the script ended");

      const said =
        choice === undefined
          ? item.answer?.text?.trim()
          : plainLabel(choice.label);

      return said === undefined || said === ""
        ? "You answered"
        : `You answered: ${said}`;
    }
  }
};

/** How long ago, in the words the sheet uses. */
export const ageText = (nowMs: number, thenMs: number) => {
  const minutes = Math.max(0, Math.floor((nowMs - thenMs) / 60_000));

  if (minutes < 1) return "just now";

  if (minutes < 60) return `${minutes} min ago`;

  const hours = Math.floor(minutes / 60);

  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
};

export interface Filter {
  /** His own pick of the split; unset follows the default. */
  readonly split: Scope | undefined;
  /** Only this coordinator's items, when he asks for it. */
  readonly coordinator: CoordinatorId | undefined;
}

export const splitOf = (filter: Filter, opensOn: Scope): Scope =>
  filter.split ?? opensOn;

/** The open items under the filter, in `HeldOrder`. Nothing closed ever shows. */
export const visible = (
  items: ReadonlyArray<Held>,
  filter: Filter,
  opensOn: Scope,
): ReadonlyArray<Held> => {
  const split = splitOf(filter, opensOn);

  return heldOrder(
    items.filter(
      (item) =>
        item.state === "open" &&
        (split === "all" || item.area === split) &&
        (filter.coordinator === undefined ||
          item.coordinator === filter.coordinator),
    ),
  );
};

/**
 * One change from `held.changes` applied to the open items, kept in
 * `HeldOrder`: a new or changed open item is placed by it, and an answered,
 * superseded or withdrawn one leaves. A change that touches nothing here
 * hands the same list back, so nothing redraws.
 */
export const applyHeld = (
  list: ReadonlyArray<Held>,
  held: Held,
): ReadonlyArray<Held> => {
  const present = list.some((item) => item.id === held.id);

  if (held.state !== "open")
    return present ? list.filter((item) => item.id !== held.id) : list;

  return heldOrder([...list.filter((item) => item.id !== held.id), held]);
};

/** What the list is made of: the kinds he thinks in, not the server's. */
export type Category =
  | "permission"
  | "failure"
  | "skill"
  | "review"
  | "wiki"
  | "asks"
  | "session"
  | "handover";

/** The categories in the order the list groups them, with the heading of each group and its short name for the filter. */
export const categories: ReadonlyArray<{
  readonly id: Category;
  readonly heading: string;
  readonly short: string;
}> = [
  { id: "permission", heading: "Permissions", short: "Permissions" },
  { id: "failure", heading: "Failures", short: "Failures" },
  { id: "skill", heading: "Skill changes", short: "Skills" },
  { id: "review", heading: "Reviews and decisions", short: "Reviews" },
  { id: "wiki", heading: "Wiki changes", short: "Wiki" },
  { id: "asks", heading: "GitHub asks you", short: "GitHub" },
  { id: "session", heading: "Sessions needing an owner", short: "Sessions" },
  { id: "handover", heading: "Handovers", short: "Handovers" },
];

/** A skill change names its skill in `about.subject` (`skills:<name>`, from `skillsSubject`), or in the title the older steps gave it. */
const isSkillChange = (item: Held) =>
  isSkillsSubject(item.about.subject) || /^skill change/i.test(item.title);

export const categoryOf = (item: Held): Exclude<Category, "handover"> => {
  if (isSkillChange(item)) return "skill";

  switch (item.kind) {
    case "permission":
      return "permission";
    case "failure":
      return "failure";
    case "wiki-change":
      return "wiki";
    case "asks-you":
      return "asks";
    case "unowned-session":
      return "session";
    case "decision":
    case "review":
    case "output":
    case "landing":
      return "review";
  }
};

/** One thing in the list: an open held item, or a handover a coordinator hasn't read. */
export type Entry = Data.TaggedEnum<{
  Held: { readonly id: string; readonly item: Held };
  Handover: { readonly id: string; readonly message: Message };
}>;

export const Entry = Data.taggedEnum<Entry>();

/** Every open item, in the server's order, then the unread handovers, newest first. */
export const entriesOf = (
  items: ReadonlyArray<Held>,
  handovers: ReadonlyArray<Message>,
): ReadonlyArray<Entry> => [
  ...items.flatMap((item) =>
    item.state === "open" ? [Entry.Held({ id: item.id, item })] : [],
  ),
  ...handovers.map((message) => Entry.Handover({ id: message.id, message })),
];

/** The held item an entry is, if it is one. */
export const heldOf = (entry: Entry): Held | undefined =>
  Entry.$match(entry, {
    Held: ({ item }) => item,
    Handover: () => undefined,
  });

/** Who an entry is for. */
export const coordinatorOf = (entry: Entry): CoordinatorId =>
  Entry.$match(entry, {
    Held: ({ item }) => item.coordinator,
    Handover: ({ message }) => message.to,
  });

/** When it came, in epoch milliseconds. */
export const createdOf = (entry: Entry) =>
  DateTime.toEpochMillis(
    Entry.$match(entry, {
      Held: ({ item }) => item.createdAt,
      Handover: ({ message }) => message.at,
    }),
  );

export const categoryOfEntry = (entry: Entry): Category =>
  Entry.$match(entry, {
    Held: ({ item }) => categoryOf(item),
    Handover: (): Category => "handover",
  });

/** The first line of a text, trimmed. */
export const firstLine = (text: string) => text.split("\n")[0]?.trim() ?? "";

/** What an entry is called: a held item's title, a handover's first line. */
export const titleOfEntry = (entry: Entry) =>
  Entry.$match(entry, {
    Held: ({ item }) => item.title,
    Handover: ({ message }) => firstLine(message.body) || "Handover",
  });

/** What an entry says: a held item's summary, a handover's body after its first line. */
export const textOfEntry = (entry: Entry) =>
  Entry.$match(entry, {
    Held: ({ item }) => item.summary,
    Handover: ({ message }) =>
      message.body.split("\n").slice(1).join("\n").trim(),
  });

/** What a card's chip calls it: what it is, not the server's kind it was held as (a skill change isn't a Failure). */
export const chipOf = (entry: Entry) =>
  Entry.$match(entry, {
    Handover: () => "Handover",
    Held: ({ item }) =>
      categoryOf(item) === "skill" ? "Skill change" : kindLabel[item.kind],
  });

/** An item that asks for text gets a field to answer in: a decision with no choices says so by its kind. Any other item with no choices (a GitHub ask, a failure, an output) gets its real actions, never a box. */
export const asksQuestion = (item: Held) =>
  item.choices.length === 0 && item.kind === "decision";

const slugs = /[\w.-]+\/[\w.-]+/g;

/**
 * A title with a long list of repositories in it, shortened to say how many:
 * "A fix for Dependencies on a/b, c/d, e/f and g/h needs you" reads "A fix
 * for Dependencies on 4 repos needs you". The whole title stays on the card
 * behind Show more.
 */
export const shortTitle = (title: string) => {
  const found = [...title.matchAll(slugs)];
  const first = found[0];
  const last = found.at(-1);

  if (found.length < 4 || first === undefined || last === undefined)
    return title;

  return `${title.slice(0, first.index)}${found.length} repos${title.slice(last.index + last[0].length)}`;
};

/** Somewhere an item's own data points: where Open goes. */
export type Place =
  | { readonly kind: "run"; readonly run: RunId }
  | { readonly kind: "work"; readonly work: WorkId }
  | { readonly kind: "session"; readonly session: SessionId }
  | { readonly kind: "wiki"; readonly path: WikiPath }
  | { readonly kind: "review"; readonly held: HeldId }
  | { readonly kind: "commit"; readonly repo: RepoSlug; readonly sha: string }
  | { readonly kind: "github"; readonly href: string };

export interface Link {
  readonly label: string;
  readonly place: Place;
}

/** An agent's own `gh.pr_create` or `gh.pr_edit`, waiting on its permission. */
export const isPullCall = (item: Held) =>
  item.kind === "permission" && item.permission?.pull === true;

/** The Review button of an item that has something to look at: a wiki change, a review, a skill change, an agent's own pull request. It opens the review sheet at the item. */
export const reviewOf = (item: Held): Link | undefined =>
  item.kind === "wiki-change" ||
  item.kind === "review" ||
  isPullCall(item) ||
  (item.kind === "failure" && isSkillsSubject(item.about.subject))
    ? { label: "Review", place: { kind: "review", held: item.id } }
    : undefined;

/** The choice that approves a wiki-change batch or a pull request. */
const approval = "approve";

/** A held pull request: a handed-in one, which the server marks by what it's about, or an agent's own call. */
export const isPull = (item: Held) =>
  isPullCall(item) ||
  (item.kind === "review" && item.about.subject?.startsWith("pull:") === true);

/** Approved only on what shows all of it: a wiki-change batch and a pull request. */
const approvedInReview = (item: Held) =>
  item.kind === "wiki-change" || isPull(item);

/**
 * The choices a card draws as answers. A wiki-change batch is never approved
 * from a card: approving all of it can drop notes that replace the same
 * section, so Approve is given only in the Review sheet, where each note shows.
 * Nor is a pull request: Approve opens it in the user's name, so it's only on
 * the card that shows what would be sent. An agent's own call is answered
 * only there, so its card draws no answer at all.
 */
export const choicesOf = (item: Held): Held["choices"] => {
  if (isPullCall(item)) return [];

  return approvedInReview(item)
    ? item.choices.filter((choice) => choice.id !== approval)
    : item.choices;
};

/** What settling an item with a choice does from its card: answers it, or for a wiki-change batch or a pull request (whatever is picked or not) opens the Review sheet for anything but a choice it offers. */
export type Settling =
  | { readonly kind: "answer"; readonly choice: string }
  | { readonly kind: "review"; readonly link: Link };

export const settleOf = (
  item: Held,
  choice: string | undefined,
): Settling | undefined => {
  const offered =
    choice !== undefined && choicesOf(item).some((each) => each.id === choice);

  if (offered) return { kind: "answer", choice };

  const link = approvedInReview(item) ? reviewOf(item) : undefined;

  return link === undefined ? undefined : { kind: "review", link };
};

/** The recommended choice a row offers as one press: an item that isn't a permission, whose recommendation is a choice its card answers with (a wiki change's approval is only in Review). */
export const quickChoiceOf = (item: Held) => {
  const settling =
    item.kind === "permission"
      ? undefined
      : settleOf(item, item.recommendation);

  return settling?.kind === "answer"
    ? item.choices.find((choice) => choice.id === settling.choice)
    : undefined;
};

/** What an item is about, as the Open buttons it offers, in the order they'd most likely be wanted. */
export const linksOf = (about: Held["about"]): ReadonlyArray<Link> => {
  const repo = about.repo;

  return [
    ...(about.run === undefined
      ? []
      : [
          {
            label: "Open run",
            place: { kind: "run", run: about.run },
          } as const,
        ]),
    ...(about.work === undefined
      ? []
      : [
          {
            label: "Open work",
            place: { kind: "work", work: about.work },
          } as const,
        ]),
    ...(repo !== undefined && about.number !== undefined
      ? [
          {
            label: `Open #${about.number}`,
            place: {
              kind: "github",
              href: `https://github.com/${repo}/issues/${about.number}`,
            },
          } as const,
        ]
      : repo === undefined
        ? []
        : [
            {
              label: "Open repo",
              place: { kind: "github", href: `https://github.com/${repo}` },
            } as const,
          ]),
    ...(about.wiki === undefined
      ? []
      : [
          {
            label: "Open page",
            place: { kind: "wiki", path: about.wiki },
          } as const,
        ]),
    ...(about.session === undefined
      ? []
      : [
          {
            label: "Open session",
            place: { kind: "session", session: about.session },
          } as const,
        ]),
  ];
};

export interface EntryFilter {
  /** His own pick of the split; unset follows the default. */
  readonly split: Scope | undefined;
  readonly coordinator: CoordinatorId | undefined;
  readonly category: Category | undefined;
  readonly query: string;
}

export const everything: EntryFilter = {
  split: undefined,
  coordinator: undefined,
  category: undefined,
  query: "",
};

const mentions = (
  entry: Entry,
  query: string,
  nameOf: (id: CoordinatorId) => string,
) => {
  const needle = query.trim().toLowerCase();

  if (needle === "") return true;

  const text = [
    titleOfEntry(entry),
    Entry.$match(entry, {
      Held: ({ item }) => item.summary,
      Handover: ({ message }) => message.body,
    }),
    nameOf(coordinatorOf(entry)),
  ];

  return text.some((part) => part.toLowerCase().includes(needle));
};

const inSplit = (entry: Entry, split: Scope) =>
  split === "all" || (heldOf(entry)?.area ?? split) === split;

const forCoordinator = (entry: Entry, coordinator: CoordinatorId | undefined) =>
  coordinator === undefined || coordinatorOf(entry) === coordinator;

/**
 * The entries the filter lets through, in order. `category` is left out when
 * counting, so each category's count says what choosing it would show.
 */
export const shownEntries = (
  entries: ReadonlyArray<Entry>,
  filter: EntryFilter,
  opensOn: Scope,
  nameOf: (id: CoordinatorId) => string,
  options: { readonly ignoreCategory?: boolean } = {},
): ReadonlyArray<Entry> => {
  const split = splitOf(filter, opensOn);

  return entries.filter(
    (entry) =>
      inSplit(entry, split) &&
      forCoordinator(entry, filter.coordinator) &&
      mentions(entry, filter.query, nameOf) &&
      (options.ignoreCategory === true ||
        filter.category === undefined ||
        categoryOfEntry(entry) === filter.category),
  );
};

export interface Group {
  readonly category: Category;
  readonly heading: string;
  readonly entries: ReadonlyArray<Entry>;
}

/** The entries in a group for each category that has one, in the categories' order, each in the order it came in. */
export const groupsOf = (entries: ReadonlyArray<Entry>): ReadonlyArray<Group> =>
  categories.flatMap(({ id, heading }) => {
    const found = entries.filter((entry) => categoryOfEntry(entry) === id);

    return found.length === 0
      ? []
      : [{ category: id, heading, entries: found }];
  });

/** How many entries each category would show. */
export const countsOf = (
  entries: ReadonlyArray<Entry>,
): ReadonlyMap<Category, number> =>
  entries.reduce(
    (counts, entry) =>
      counts.set(
        categoryOfEntry(entry),
        (counts.get(categoryOfEntry(entry)) ?? 0) + 1,
      ),
    new Map<Category, number>(),
  );

/**
 * The filter to open the list on for an entry he asked for: his own when it
 * already shows it, else everything, so the entry is there however the list
 * was last set. It never keeps a search, a category or a coordinator that
 * would hide it. A list that follows his work time hasn't heard it yet when
 * the sheet opens, so only a split he chose is kept: the default one could
 * hide the entry once the work time arrives.
 */
export const revealing = (
  filter: EntryFilter,
  entries: ReadonlyArray<Entry>,
  wanted: string,
  opensOn: Scope,
  nameOf: (id: CoordinatorId) => string,
): EntryFilter =>
  filter.split !== undefined &&
  shownEntries(entries, filter, opensOn, nameOf).some(
    (entry) => entry.id === wanted,
  )
    ? filter
    : { ...everything, split: "all" };

/** The entry after or before `from` in the order shown, staying on the ends. */
export const neighbour = (
  shown: ReadonlyArray<string>,
  from: string | undefined,
  by: 1 | -1,
) => {
  const at = from === undefined ? -1 : shown.indexOf(from);

  return shown[Math.min(Math.max(at + by, 0), shown.length - 1)];
};
