/**
 * Whether a running run whose lease lapsed was cut off by a restart rather
 * than by a fault, a pure decision (times in epoch milliseconds). A restart
 * is either the worker coming back as a new process, which says so by its
 * instance id in the hello (`startedAt` is when that process first said
 * hello), or the server itself starting up after the run's last heartbeat.
 * A link that dropped and came back as the same process is neither, so its
 * run keeps going.
 */
export const cutByRestart = (input: {
  /** When the run last beat, or 0 when it never did. */
  readonly lastBeat: number;
  /** When its machine's current process first said hello, if the machine is known. */
  readonly workerStartedAt: number | undefined;
  /** When this server process started. */
  readonly serverStartedAt: number;
}) =>
  (input.workerStartedAt ?? 0) > input.lastBeat ||
  input.serverStartedAt > input.lastBeat;
