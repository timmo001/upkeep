/**
 * The `stalled-updates` step's section of the worker's config
 * (`settings.stalled`): for each repository, the commands that check a taken
 * over update before it's pushed, in the shape `deps` reads.
 */
import { RepoSettings } from "../deps/config.ts";

export const sectionKey = "stalled";

export const StalledConfig = RepoSettings;
