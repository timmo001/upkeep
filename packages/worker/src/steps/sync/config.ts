/**
 * The `sync` step's section of the worker's config (`settings.sync`): for each
 * repository, the commands that check a change to it before it's pushed, in
 * the shape `deps` reads.
 */
import { RepoSettings } from "../deps/config.ts";

export const sectionKey = "sync";

export const SyncConfig = RepoSettings;
