/**
 * Messages read whole, for what `brief` left out of them: a tool's long
 * result once it's opened, and a picture held in what someone said. Each is
 * kept while the cut one it was read for stays as it was.
 */
import type { SessionId } from "@upkeep/api/ids";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import { Cause, Effect, type ManagedRuntime, Match, Option } from "effect";

interface Entry {
  readonly sign: string;
  /** What was read, kept on screen while a changed one is read again. */
  readonly message?: TranscriptMessage | undefined;
  /** Why it couldn't be read. */
  readonly failed?: string | undefined;
}

export interface Wanted {
  /** The page's connection, of which only the sessions are read. */
  readonly remote: Pick<
    ManagedRuntime.ManagedRuntime<SessionsService.Service, never>,
    "runFork"
  >;
  readonly session: SessionId;
  readonly message: string;
  /** What this is read for, such as a tool's id. */
  readonly key: string;
  /** The cut part as it stands: a change to it is read again. */
  readonly sign: string;
}

const tooOld = "This machine's Upkeep is too old to open this.";

const why = (error: { readonly _tag: string } | undefined) =>
  Match.value(error?._tag).pipe(
    Match.when("MessageNotFound", () => "This is no longer in the session."),
    Match.when("WorkerOutdated", () => tooOld),
    Match.orElse(() => "Couldn't read this."),
  );

export class Wholes {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly redraw: () => void) {}

  /** What has been read for it, asking for it when nothing current has. */
  read(wanted: Wanted): Entry {
    const known = this.entries.get(wanted.key);

    if (known?.sign === wanted.sign) return known;

    const asked: Entry = { sign: wanted.sign, message: known?.message };

    this.entries.set(wanted.key, asked);

    const settle = (found: Partial<Entry>) => {
      // Another chat, or a newer change, has asked since
      if (this.entries.get(wanted.key) !== asked) return;

      this.entries.set(wanted.key, { sign: wanted.sign, ...found });
      this.redraw();
    };

    const { session, message } = wanted;

    void wanted.remote.runFork(
      Effect.gen(function* () {
        const sessions = yield* SessionsService.Service;

        return yield* sessions.message({ session, message }).pipe(
          // An older worker can't pick one out, so the newest page is read whole
          Effect.catchTag("WorkerOutdated", (outdated) =>
            sessions.transcript({ session, limit: 40 }).pipe(
              Effect.flatMap((page) => {
                const found = page.messages.find((each) => each.id === message);

                return found === undefined
                  ? Effect.fail(outdated)
                  : Effect.succeed(found);
              }),
            ),
          ),
        );
      }).pipe(
        // A dropped socket or a worker that dies is a defect, said as well
        Effect.matchCause({
          onFailure: (cause) =>
            settle({
              failed: why(Option.getOrUndefined(Cause.findErrorOption(cause))),
            }),
          onSuccess: (found) => settle({ message: found }),
        }),
      ),
    );

    return asked;
  }

  /** Forgets one that failed, so the next draw asks again. */
  retry(key: string) {
    this.entries.delete(key);
    this.redraw();
  }

  clear() {
    this.entries.clear();
  }
}
