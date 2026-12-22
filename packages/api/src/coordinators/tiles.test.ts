/**
 * The status tiles as properties: a set is kept with a label once (the last
 * one set wins) in the order set, stamped and given the default ttl when it
 * has none; a tile is gone only once it is older than its ttl; and the grid
 * keeps the server's tiles, which win a label a coordinator also set.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { DateTime, Option, Schema } from "effect";
import { NewTile as NewTileSchema, type NewTile, type Tile } from "./Schema.ts";
import { defaultTtl, gridOf, keptOf, liveOf } from "./tiles.ts";

const now = DateTime.makeUnsafe("2026-12-18T14:00:00.000Z");

const newTiles = gen.array(
  gen.record({
    label: gen.constantFrom("a", "b", "c", "d", "e"),
    value: gen.string({ minLength: 0, maxLength: 20 }),
    state: gen.constantFrom("ok", "warn", "off"),
    ttl: gen.constantFrom(undefined, 60, 3600),
    kind: gen.constantFrom(undefined, "note", "running"),
  }),
  { maxLength: 12 },
);

const asNew = (
  tiles: ReadonlyArray<{
    label: string;
    value: string;
    state: Tile["state"];
    ttl: number | undefined;
    kind: Tile["kind"];
  }>,
) =>
  tiles.map((tile): NewTile => ({
    label: tile.label,
    value: tile.value,
    state: tile.state,
    ...(tile.ttl !== undefined && { ttl: tile.ttl }),
    ...(tile.kind !== undefined && { kind: tile.kind }),
  }));

propTest(
  "a set keeps each label once, the last one set, in the order set, stamped now",
  property(newTiles, (given) => {
    const kept = keptOf(asNew(given), now);

    expect(new Set(kept.map((tile) => tile.label)).size).toBe(kept.length);

    for (const tile of kept) {
      const last = given.findLast((entry) => entry.label === tile.label);

      expect(last).toMatchObject({ value: tile.value });
      expect(tile.ttl).toBe(last?.ttl ?? defaultTtl);
      expect(tile.setAt).toEqual(now);
      expect(tile.by).toBe("coordinator");
      expect(tile.kind).toBe(last?.kind);
    }

    const order = given
      .map((tile, index) => ({ tile, index }))
      .filter(
        ({ tile, index }) =>
          given.findLastIndex((entry) => entry.label === tile.label) === index,
      )
      .map(({ tile }) => tile.label);

    expect(kept.map((tile) => tile.label)).toEqual(order);
  }),
);

propTest(
  "a tile is gone only once it is older than its ttl",
  property(
    gen.record({
      ttl: gen.int({ min: 1, max: 100_000 }),
      age: gen.int({ min: 0, max: 200_000_000 }),
    }),
    ({ ttl, age }) => {
      const tile: Tile = {
        label: "a",
        value: "b",
        state: "ok",
        ttl,
        setAt: DateTime.subtract(now, { milliseconds: age }),
        by: "coordinator",
      };

      expect(liveOf([tile], now)).toEqual(age > ttl * 1000 ? [] : [tile]);
    },
  ),
);

propTest(
  "the grid lists the server's tiles first and drops a coordinator tile with a server tile's label",
  property(
    gen.record({ server: newTiles, own: newTiles }),
    ({ server, own }) => {
      const mine = keptOf(asNew(own), now);

      const theirs = keptOf(asNew(server), now).map((tile): Tile => ({
        label: tile.label,
        value: tile.value,
        state: tile.state,
        ttl: tile.ttl,
        setAt: tile.setAt,
        by: "server",
      }));

      const grid = gridOf(theirs, mine);

      expect(grid.slice(0, theirs.length)).toEqual(theirs);

      const labels = grid.map((tile) => tile.label);

      expect(new Set(labels).size).toBe(labels.length);
    },
  ),
);

test("a tile's link is a web address and nothing else", () => {
  const decode = (link: string) =>
    Schema.decodeUnknownOption(NewTileSchema)({
      label: "a",
      value: "b",
      state: "ok",
      link,
    });

  expect(Option.isSome(decode("https://example.com/x"))).toBe(true);
  expect(Option.isSome(decode("http://localhost:3000"))).toBe(true);
  expect(Option.isNone(decode("javascript:alert(1)"))).toBe(true);
  expect(Option.isNone(decode("data:text/html,x"))).toBe(true);
  expect(Option.isNone(decode("example.com"))).toBe(true);
});
