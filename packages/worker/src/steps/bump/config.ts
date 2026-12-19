/**
 * The `bump` step's section of the worker's config (`settings.bump`): for each
 * consumer, the commands that check a bump, regenerate committed files and
 * make up its regression check, in the shapes `deps` reads.
 */
import { RepoSettings } from "../deps/config.ts";

export const sectionKey = "bump";

export const BumpConfig = RepoSettings;
