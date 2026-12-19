/**
 * Builds read `UPKEEP_BUILD_VERSION` through `bun build --env`; from source
 * it's `dev`. The worker says it in its hello and in `worker.describe`.
 */
export const version = process.env.UPKEEP_BUILD_VERSION ?? "dev";
