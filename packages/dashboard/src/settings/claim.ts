/**
 * Which sign-ins the one-time choice in Settings offers. Pure, so it's tested
 * without a page.
 */
import type { AccessToken, Whoami } from "@upkeep/api/infra/Schema";

/**
 * The first time only the ones from before this was recorded are unknown. Once
 * it has opened again, any dashboard sign-in that doesn't count may be picked,
 * this one included. The server says which it is.
 */
export const claimable = (
  tokens: ReadonlyArray<AccessToken>,
  { claims, reopened }: Pick<Whoami, "claims" | "reopened">,
): ReadonlyArray<AccessToken> =>
  claims !== true
    ? []
    : tokens.filter(
        (token) =>
          token.scope === "dashboard" &&
          token.approves !== true &&
          (reopened === true || token.approves === undefined),
      );
