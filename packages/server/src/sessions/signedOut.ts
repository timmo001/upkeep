/**
 * Providers that aren't signed in on a computer, as a turn that failed there
 * said (`auth` in `failover.ts`): nothing else shows it, since a stored sign-in
 * can be there and not work. Sessions on that computer skip the provider's
 * models for a few hours, or until its OpenCode restarts, and other computers
 * carry on using it. `provider_signouts` holds each, so it outlasts a restart
 * of the server, and one card in Decisions says so until the provider works
 * there again. The card's key keeps it dismissed once dismissed.
 */
import * as Held from "@upkeep/api/held/Service";
import * as Machines from "@upkeep/api/machines/Service";
import { DateTime, Duration, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { general } from "./owner.ts";

/** How long a provider is skipped on a computer before it's tried again. */
export const retryAfter = Duration.hours(4);

interface Row {
  readonly machine: string;
  readonly provider: string;
  readonly since: string;
  readonly at: string;
  readonly until: string;
  readonly opencode: string | null;
}

const names: ReadonlyMap<string, string> = new Map([
  ["claude-agent", "Claude"],
  ["github-copilot", "GitHub Copilot"],
]);

const nameOf = (provider: string) => names.get(provider) ?? provider;

const signIn = (provider: string, machine: string) =>
  provider === "claude-agent"
    ? `run \`claude auth login\` in a terminal on ${machine}`
    : `run \`opencode2 auth login\` in a terminal on ${machine} and choose ${nameOf(provider)}`;

const subjectOf = (machine: string, provider: string) =>
  `signed-out:${machine}:${provider}`;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const held = yield* Held.Service;
  const machines = yield* Machines.Service;

  const machineOf = (machine: string) =>
    machines
      .list()
      .pipe(Effect.map((all) => all.find((each) => each.id === machine)));

  const rowsOf = (machine: string) =>
    sql<Row>`SELECT * FROM provider_signouts WHERE machine = ${machine}`.pipe(
      Effect.orDie,
    );

  /** The providers to skip on a computer now. */
  const skipped = Effect.fnUntraced(function* (machine: string) {
    const rows = yield* rowsOf(machine);

    if (rows.length === 0) return new Set<string>();

    const now = DateTime.formatIso(yield* DateTime.now);
    const running = (yield* machineOf(machine))?.load?.reading.opencode;

    return new Set(
      rows
        .filter(
          (row) =>
            row.until > now &&
            // Another OpenCode since: it may have read a new sign-in
            (row.opencode === null ||
              running === undefined ||
              row.opencode === running),
        )
        .map((row) => row.provider),
    );
  });

  /** A turn there said the provider isn't signed in: skips it, and says so once. */
  const record = Effect.fnUntraced(function* (
    machine: string,
    provider: string,
    said: string,
  ) {
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    const until = DateTime.formatIso(DateTime.addDuration(now, retryAfter));
    const found = yield* machineOf(machine);
    const running = found?.load?.reading.opencode ?? null;

    const saved = yield* sql<
      Pick<Row, "since">
    >`INSERT INTO provider_signouts (machine, provider, since, at, until, opencode)
      VALUES (${machine}, ${provider}, ${at}, ${at}, ${until}, ${running})
      ON CONFLICT (machine, provider) DO UPDATE SET at = excluded.at,
        until = excluded.until, opencode = excluded.opencode
      RETURNING since`.pipe(Effect.orDie);

    const name = found?.name ?? machine;

    const summary = said.trim().slice(0, 200);

    yield* held.hold({
      key: `${subjectOf(machine, provider)}:${saved[0]?.since ?? at}`,
      kind: "failure",
      coordinator: general,
      title: `${nameOf(provider)} isn't signed in on ${name}`,
      summary: `Agents on ${name} use the next model on their list meanwhile. To sign in, ${signIn(provider, name)}. Upkeep tries ${nameOf(provider)} there again in a few hours, or once OpenCode restarts.\n\nThe provider said: ${summary}`,
      choices: [],
      about: { subject: subjectOf(machine, provider) },
    });
  });

  /** When each provider on a computer last said it wasn't signed in. */
  const failedAt = (machine: string) =>
    rowsOf(machine).pipe(
      Effect.map(
        (rows) =>
          new Map(
            rows.map((row) => [row.provider, DateTime.makeUnsafe(row.at)]),
          ),
      ),
    );

  /** The provider answered there: forgets it, and takes the card back. */
  const works = Effect.fnUntraced(function* (
    machine: string,
    provider: string,
  ) {
    yield* sql`DELETE FROM provider_signouts WHERE machine = ${machine} AND provider = ${provider}`.pipe(
      Effect.orDie,
    );

    const open = yield* held.list({
      kinds: ["failure"],
      states: ["open"],
      area: "all",
    });

    for (const item of open)
      if (item.about.subject === subjectOf(machine, provider))
        yield* held.withdraw({ held: item.id }).pipe(Effect.ignore);
  });

  return { skipped, record, failedAt, works };
});
