/**
 * The commands a session left running. An interrupt ends its turn and the
 * command it's waiting on, not the ones in the background, so those are ended
 * too before anything else carries its work on. Only commands that name their
 * session: a person's terminal isn't one. Dev servers run by pitchfork and
 * Herdr terminals aren't the agent's own processes, and stay, as does a
 * process a command detached from its group (`setsid`).
 */
import type { OpenCode } from "@upkeep/opencode-client/Client";
import { Effect } from "effect";

export interface Command {
  readonly directory: string;
  readonly shell: string;
  readonly session: string;
  /** The process it started as, which its group is named for. */
  readonly pid?: number;
  readonly text?: string;
  /** Where its output is kept. */
  readonly output?: string;
  /** In milliseconds. */
  readonly started?: number;
  /** Started to outlive its agent. */
  readonly persistent?: boolean;
}

/**
 * Those running now, in every folder OpenCode has loaded: each lists only its
 * own. A folder that can't be listed is in `failed`, and the rest still count.
 */
export const running = (oc: OpenCode["Service"]) =>
  oc.loaded().pipe(
    Effect.flatMap((directories) =>
      Effect.partition(
        directories,
        (directory) =>
          oc.shells(directory).pipe(
            // One that never answers would hold up the others
            Effect.timeout("5 seconds"),
            Effect.map((shells) =>
              shells.flatMap(
                ({
                  id,
                  status,
                  metadata,
                  pid,
                  command,
                  file,
                  time,
                }): ReadonlyArray<Command> =>
                  status === "running" && metadata.sessionID !== undefined
                    ? [
                        {
                          directory,
                          shell: id,
                          session: metadata.sessionID,
                          ...(pid !== undefined && { pid }),
                          ...(command !== undefined && { text: command }),
                          ...(file !== undefined && { output: file }),
                          ...(time?.started !== undefined && {
                            started: time.started,
                          }),
                          ...(metadata.persistent === true && {
                            persistent: true,
                          }),
                        },
                      ]
                    : [],
              ),
            ),
          ),
        { concurrency: 4 },
      ),
    ),
    Effect.map(([found, failed]) => ({ commands: found.flat(), failed })),
  );
