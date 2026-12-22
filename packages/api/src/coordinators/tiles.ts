/**
 * A coordinator's status tiles, the pure parts: what a tile set by a
 * coordinator is kept as, when it has run out, and the one grid the server's
 * tiles and the coordinator's own make. A tile older than its `ttl` is gone,
 * so nothing lingers past its use.
 */
import { DateTime } from "effect";
import type { NewTile, Tile } from "./Schema.ts";

/** How long a tile with no `ttl` lasts, in seconds: four hours. */
export const defaultTtl = 4 * 60 * 60;

/** What a coordinator's tiles are kept as: stamped, with a label only once (the last one set wins). */
export const keptOf = (
  tiles: ReadonlyArray<NewTile>,
  now: DateTime.Utc,
): ReadonlyArray<Tile> => {
  const last = new Map(tiles.map((tile) => [tile.label, tile]));

  return tiles.flatMap((tile): ReadonlyArray<Tile> =>
    last.get(tile.label) === tile
      ? [
          {
            label: tile.label,
            value: tile.value,
            state: tile.state,
            ...(tile.link !== undefined && { link: tile.link }),
            ...(tile.kind !== undefined && { kind: tile.kind }),
            ttl: tile.ttl ?? defaultTtl,
            setAt: now,
            by: "coordinator",
          },
        ]
      : [],
  );
};

/** How long ago a tile was set, in milliseconds. */
export const ageMsOf = (tile: Pick<Tile, "setAt">, now: DateTime.Utc) =>
  Math.max(0, DateTime.toEpochMillis(now) - DateTime.toEpochMillis(tile.setAt));

/** Whether a tile is older than its time to live. */
export const isStale = (tile: Pick<Tile, "setAt" | "ttl">, now: DateTime.Utc) =>
  ageMsOf(tile, now) > tile.ttl * 1000;

/** The tiles that still last, in the order given. */
export const liveOf = (
  tiles: ReadonlyArray<Tile>,
  now: DateTime.Utc,
): ReadonlyArray<Tile> => tiles.filter((tile) => !isStale(tile, now));

/** The grid: the server's tiles first, which win a label the coordinator also set, then the coordinator's own in the order it set them. */
export const gridOf = (
  server: ReadonlyArray<Tile>,
  own: ReadonlyArray<Tile>,
): ReadonlyArray<Tile> => {
  const taken = new Set(server.map((tile) => tile.label));

  return [...server, ...own.filter((tile) => !taken.has(tile.label))];
};
