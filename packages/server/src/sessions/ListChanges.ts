/**
 * What Settings tells Sessions when the model lists are saved. A server-side
 * tag beside `Sessions.Service`, like `Relocation`, so no RPC reaches it: only
 * a save moves open sessions.
 */
import type { Profiles } from "@upkeep/api/infra/Schema";
import { Context, type Effect } from "effect";

export class ListChanges extends Context.Service<
  ListChanges,
  {
    /** Gives every open session whose list the save changed the new one, and moves it to its first usable model. */
    readonly follow: (
      previous: Profiles,
      next: Profiles,
    ) => Effect.Effect<void>;
  }
>()("@upkeep/server/sessions/ListChanges") {}
