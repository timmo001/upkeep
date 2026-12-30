/**
 * The blanks of pull requests that name each other. A number only ever comes
 * from a pull request Upkeep opened from an approved card, the last one handed
 * in to open from that branch.
 */
import type {
  Held,
  PullBlank,
  PullCard,
  PullFill,
  PullFills,
} from "@upkeep/api/held/Schema";
import { fillBlanks, tick } from "@upkeep/api/held/pull";

/** A held item with a pull request card, oldest first in a list of them. */
export interface Card {
  readonly item: Held;
  readonly pull: PullCard;
}

const latest = (cards: ReadonlyArray<Card>, blank: PullBlank) =>
  cards.findLast(
    ({ pull }) =>
      pull.number === undefined &&
      pull.repo === blank.repo &&
      pull.headRepo === blank.headRepo &&
      pull.branch === blank.branch,
  );

const dropped = (cards: ReadonlyArray<Card>, blank: PullBlank) => {
  const card = latest(cards, blank);

  return (
    card !== undefined &&
    (card.item.state === "withdrawn" || card.item.answer?.choice === "drop")
  );
};

/** Each blank with its number as known now; one already on the card stands. */
export const known = (
  cards: ReadonlyArray<Card>,
  blanks: ReadonlyArray<PullBlank>,
): ReadonlyArray<PullBlank> =>
  blanks.map((blank) => {
    const outcome = latest(cards, blank)?.pull.outcome;

    return blank.number === undefined && outcome?._tag === "Done"
      ? Object.assign({}, blank, { number: outcome.number })
      : blank;
  });

/**
 * For a worker settling one card: its blanks, and the open pull requests to
 * write, which are its own and those that name it.
 */
export const fillsFor = (
  cards: ReadonlyArray<Card>,
  held: string,
): PullFills => {
  const fills: Array<PullFill> = [];

  for (const { item, pull } of cards) {
    const { outcome, blanks = [] } = pull;

    if (
      outcome?._tag !== "Done" ||
      (item.id !== held &&
        !blanks.some((blank) => latest(cards, blank)?.item.id === held))
    )
      continue;

    const now = known(cards, blanks);

    const filled = now.flatMap(({ name, number, filled: written }) =>
      written !== true && number !== undefined ? [{ name, number }] : [],
    );

    const gone = now.flatMap((blank) =>
      blank.number === undefined && dropped(cards, blank) ? [blank.name] : [],
    );

    if (filled.length === 0 && gone.length === 0) continue;

    const body = tick(pull.body, item.answer?.ticked ?? []);

    fills.push({
      held: item.id,
      repo: pull.repo,
      number: outcome.number,
      sent: fillBlanks(
        body,
        blanks.map(({ name, repo, number, filled: written }) => ({
          name,
          repo,
          ...(written === true && number !== undefined && { number }),
        })),
      ),
      text: fillBlanks(body, now),
      filled,
      dropped: gone,
      ...(item.about.thread !== undefined && { thread: item.about.thread }),
      coordinator: item.coordinator,
    });
  }

  const own = cards.find(({ item }) => item.id === held);

  return { blanks: known(cards, own?.pull.blanks ?? []), fills };
};
