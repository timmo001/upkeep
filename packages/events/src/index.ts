/**
 * The events Worker, at the GitHub App's webhook URL: each delivery is
 * verified, slimmed to `github.Event` and put on the `upkeep-events` Queue the
 * server pulls from, so nothing on the server is opened to the internet and a
 * delivery waits in the queue while the server restarts. Until the switch the
 * live Worker stays on main's build: don't deploy this from the rebuild
 * branch.
 */
import { Effect } from "effect";
import { type Env, handle } from "./handle.ts";

export default {
  fetch: (request: Request, env: Env) =>
    Effect.runPromise(handle(request, env)),
};
