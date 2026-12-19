/**
 * Kestrel's health, a pure module: what's wrong in a status read from its
 * server, and which of those are new since the last look. A source not
 * connected, a source clock off by more than the threshold, storage with too
 * little free (or one the source itself calls not fine), and a camera whose
 * recordings leave a gap longer than the threshold are problems. A problem
 * already reported and still there is not new again; one that's gone is
 * cleared.
 *
 * Times are the source's wall clock, such as `2026-11-11T22:24:31`, read as
 * if they were all in one zone, so a difference is a difference of readings.
 */

export interface Thresholds {
  readonly clockSkewSeconds: number;
  readonly minFreePercent: number;
  readonly gapMinutes: number;
}

export interface Source {
  readonly id: string;
  readonly connected: boolean;
  readonly since: string | null;
  readonly error: string | null;
  /** What the source says about itself, when it connects and has details. */
  readonly details?: {
    readonly clock: string | null;
    readonly storage: ReadonlyArray<{
      readonly name: string;
      readonly state: string;
      readonly ok: boolean;
    }>;
    /** Each camera's id, with the stretches it recorded today. */
    readonly cameras: ReadonlyArray<{
      readonly camera: string;
      readonly recordings: ReadonlyArray<{
        readonly begin: string;
        readonly end: string;
      }>;
    }>;
  };
}

export interface Status {
  /** The reader's own wall clock now. */
  readonly now: string;
  readonly sources: ReadonlyArray<Source>;
}

export type Kind = "connection" | "clock" | "storage" | "gap";

export interface Problem {
  readonly key: string;
  readonly source: string;
  readonly camera?: string;
  readonly kind: Kind;
  readonly since: string;
  readonly detail: string;
}

const minute = 60 * 1000;

const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * A wall-clock reading as milliseconds, or undefined when it isn't one. A
 * reading that already says its zone (`Z` or an offset) is taken as said; one
 * that doesn't is read as UTC, so all of them are readings in one zone.
 */
export const parseLocal = (text: string) => {
  const millis = Date.parse(zoned.test(text) ? text : `${text}Z`);

  return Number.isNaN(millis) ? undefined : millis;
};

/** The share of storage free, read out of its state in words, such as `Normal, 42% free`. */
export const percentFree = (state: string) => {
  const found =
    /(\d+(?:\.\d+)?)\s*%\s*free/i.exec(state) ??
    /free\s*:?\s*(\d+(?:\.\d+)?)\s*%/i.exec(state);

  return found?.[1] === undefined ? undefined : Number(found[1]);
};

const keyOf = (source: string, kind: Kind, part?: string) =>
  part === undefined
    ? `kestrel:${source}:${kind}`
    : `kestrel:${source}:${kind}:${part}`;

export const problemsOf = (
  status: Status,
  thresholds: Thresholds,
): ReadonlyArray<Problem> => {
  const now = parseLocal(status.now);
  const problems: Array<Problem> = [];

  for (const source of status.sources) {
    if (!source.connected) {
      problems.push({
        key: keyOf(source.id, "connection"),
        source: source.id,
        kind: "connection",
        since: source.since ?? status.now,
        detail: source.error ?? "Not connected",
      });

      continue;
    }

    const { details } = source;

    if (details === undefined) continue;

    const clock =
      details.clock === null ? undefined : parseLocal(details.clock);

    if (
      clock !== undefined &&
      now !== undefined &&
      Math.abs(clock - now) > thresholds.clockSkewSeconds * 1000
    )
      problems.push({
        key: keyOf(source.id, "clock"),
        source: source.id,
        kind: "clock",
        since: status.now,
        detail: `Its clock reads ${details.clock}, ${Math.round(Math.abs(clock - now) / 1000)} seconds from ${status.now}`,
      });

    for (const each of details.storage) {
      const free = percentFree(each.state);

      if (!each.ok || (free !== undefined && free < thresholds.minFreePercent))
        problems.push({
          key: keyOf(source.id, "storage", each.name),
          source: source.id,
          kind: "storage",
          since: status.now,
          detail: `${each.name}: ${each.state}`,
        });
    }

    for (const camera of details.cameras) {
      const sorted = camera.recordings
        .flatMap((recording) => {
          const begin = parseLocal(recording.begin);
          const end = parseLocal(recording.end);

          return begin === undefined || end === undefined
            ? []
            : [{ begin, end }];
        })
        .toSorted((a, b) => a.begin - b.begin);

      let latest: { readonly from: number; readonly to: number } | undefined;
      let highEnd = Number.NEGATIVE_INFINITY;

      // Measured from the latest end so far, so a recording inside another
      // (or overlapping it) never opens a gap the camera didn't have
      for (const [index, recording] of sorted.entries()) {
        highEnd = Math.max(highEnd, recording.end);

        const next = sorted[index + 1]?.begin ?? now;

        if (
          next !== undefined &&
          next - highEnd > thresholds.gapMinutes * minute
        )
          latest = { from: highEnd, to: next };
      }

      if (latest !== undefined)
        problems.push({
          key: keyOf(source.id, "gap", camera.camera),
          source: source.id,
          camera: camera.camera,
          kind: "gap",
          since: new Date(latest.from).toISOString().slice(0, 19),
          detail: `${camera.camera} recorded nothing for ${Math.round((latest.to - latest.from) / minute)} minutes`,
        });
    }
  }

  return problems;
};

export interface Classified {
  /** Problems not already open: the findings. */
  readonly fresh: ReadonlyArray<Problem>;
  /** The keys of open problems that are gone. */
  readonly cleared: ReadonlyArray<string>;
}

export const classify = (input: {
  readonly current: ReadonlyArray<Problem>;
  readonly open: ReadonlySet<string>;
}): Classified => {
  const now = new Set(input.current.map((problem) => problem.key));

  return {
    fresh: input.current.filter((problem) => !input.open.has(problem.key)),
    cleared: [...input.open].filter((key) => !now.has(key)).toSorted(),
  };
};
