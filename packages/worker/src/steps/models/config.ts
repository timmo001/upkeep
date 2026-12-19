/**
 * The `model-check` step's section of the worker's config
 * (`settings.model-check`): the files that name models, each a repository
 * and a path read from its default branch, with its kind and, when every
 * place in it does one role's job, that role.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { Role } from "@upkeep/api/sessions/Schema";
import { Effect, Schema } from "effect";
import { Kind } from "./inventory.ts";

export const sectionKey = "model-check";

export const InventoryEntry = Schema.Struct({
  repo: RepoSlug,
  path: Schema.NonEmptyString,
  kind: Kind,
  role: Schema.optionalKey(Role),
});

export interface InventoryEntry extends Schema.Schema.Type<
  typeof InventoryEntry
> {}

export const ModelCheckConfig = Schema.Struct({
  inventory: Schema.Array(InventoryEntry).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
});

export interface ModelCheckConfig extends Schema.Schema.Type<
  typeof ModelCheckConfig
> {}
