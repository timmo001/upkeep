/**
 * The catalogue of each coordinator, and of each agent written to: what its
 * chat's box can offer. It's read when first wanted, then again when its
 * session changes or goes from idle to running.
 */
import type { SessionId } from "@upkeep/api/ids";
import type { Catalog, CatalogSource } from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import { Cause, Effect, Match, Option, Predicate } from "effect";
import type { Remote } from "../shell/remote.ts";

export interface Source {
  readonly remote: Remote;
  readonly of: CatalogSource;
  /** Which listing it is: a coordinator's id, or an agent's session. */
  readonly key: string;
  readonly name: string;
  readonly session: SessionId | undefined;
  /** Its session is at work, as far as the page can see. */
  readonly running: boolean;
}

export interface Listing {
  readonly source: Source;
  /** Which read it is, so only the newest one's answer counts. */
  readonly read: number;
  readonly catalog?: Catalog | undefined;
  /** Why it couldn't be read, as a sentence. */
  readonly failure?: string | undefined;
}

const unread = "Couldn't read the commands and skills.";

export class Catalogs {
  private readonly listings = new Map<string, Listing>();
  private readonly changed: () => void;
  private reads = 0;

  constructor(changed: () => void) {
    this.changed = changed;
  }

  of(key: string) {
    return this.listings.get(key);
  }

  /** The box or a menu wants it: reads one not read yet, or that failed. */
  want(source: Source) {
    const known = this.listings.get(source.key);

    if (known === undefined || known.failure !== undefined) this.read(source);
    else this.follow(source);
  }

  /** Reads one already wanted again, if what it was read for has changed. */
  follow(source: Source) {
    const known = this.listings.get(source.key);

    if (known === undefined) return;

    if (
      known.source.remote !== source.remote ||
      known.source.session !== source.session ||
      (source.running && !known.source.running)
    )
      this.read(source);
    else if (known.source.running !== source.running)
      this.listings.set(source.key, { ...known, source });
  }

  private read(source: Source) {
    const { key, name, remote } = source;
    const known = this.listings.get(key);

    // One read for another session's folder and actions says nothing here
    const catalog =
      known?.source.session === source.session ? known?.catalog : undefined;

    this.reads += 1;

    const read = this.reads;

    this.listings.set(key, { source, read, catalog });

    const settle = (answer: Pick<Listing, "catalog" | "failure">) => {
      const now = this.listings.get(key);

      if (now?.read !== read) return;

      this.listings.set(key, { source: now.source, read, ...answer });
      this.changed();
    };

    void remote.runFork(
      SessionsService.Service.use((sessions) =>
        sessions.catalog(source.of),
      ).pipe(
        Effect.timeout("30 seconds"),
        Effect.matchCause({
          onSuccess: (listed) => settle({ catalog: listed }),
          onFailure: (cause) =>
            settle({
              failure: Option.match(Cause.findErrorOption(cause), {
                onNone: () => unread,
                onSome: (error) =>
                  Match.value(error).pipe(
                    Match.when(
                      Predicate.isTagged("WorkerOutdated"),
                      (outdated) => outdated.message,
                    ),
                    Match.when(
                      Predicate.isTagged("NoRunner"),
                      () => `${name}'s machine isn't reachable.`,
                    ),
                    Match.orElse(() => unread),
                  ),
              }),
            }),
        }),
      ),
    );
  }
}
