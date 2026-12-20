/**
 * The repositories the machine's `dot` knows, which the dashboard names an
 * agent's row after. Plain HTTP beside the RPC group, so nothing in the
 * protocol changes: `GET repositoriesPath` answers a `RepositoryList` to a
 * dashboard or CLI token, empty when `dot` isn't there.
 */
import { Schema } from "effect";

export const repositoriesPath = "/api/repositories";

export const Repository = Schema.Struct({
  /** Its display name, as the person who keeps the list wrote it. */
  name: Schema.NonEmptyString,
  /** Where its checkout is on the server's machine. */
  path: Schema.NonEmptyString,
  /** Its GitHub `owner/name`, `null` when it has none. */
  slug: Schema.NullOr(Schema.NonEmptyString),
  aliases: Schema.Array(Schema.NonEmptyString),
});

export interface Repository extends Schema.Schema.Type<typeof Repository> {}

export const RepositoryList = Schema.Array(Repository);

export type RepositoryList = typeof RepositoryList.Type;
