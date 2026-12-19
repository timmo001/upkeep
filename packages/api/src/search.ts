/**
 * The search query every searchable service takes. Search isn't a service of
 * its own: Work, Sessions, Log and Wiki each search the tables they own, and
 * the dashboard's header asks each of them and lists the hits together.
 */
import { Schema } from "effect";
import { CoordinatorId } from "./ids.ts";

export const SearchQuery = Schema.Struct({
  text: Schema.NonEmptyString,
  coordinator: Schema.optionalKey(CoordinatorId),
  limit: Schema.Int,
});

export interface SearchQuery extends Schema.Schema.Type<typeof SearchQuery> {}
