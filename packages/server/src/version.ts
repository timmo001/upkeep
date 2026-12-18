/**
 * Builds read `UPKEEP_BUILD_VERSION` through `bun build --env`; from source
 * it's `dev`.
 */
export const version = process.env.UPKEEP_BUILD_VERSION ?? "dev";
