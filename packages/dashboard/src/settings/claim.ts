/**
 * Which sign-ins the one-time choice in Settings offers. Pure, so it's tested
 * without a page.
 */
import type { AccessToken } from "@upkeep/api/infra/Schema";

/**
 * The first time only the ones from before this was recorded are unknown. Once
 * it has opened again, this sign-in being marked as not counting, any
 * dashboard sign-in that doesn't count may be picked, this one included.
 */
export const claimable = (
  tokens: ReadonlyArray<AccessToken>,
  me: string | undefined,
  claims: boolean,
): ReadonlyArray<AccessToken> => {
  if (!claims) return [];

  const uncounted = tokens.filter(
    (token) => token.scope === "dashboard" && token.approves !== true,
  );
  const older = uncounted.filter((token) => token.approves === undefined);
  const again = tokens.find((token) => token.id === me)?.approves === false || older.length === 0;

  return again ? uncounted : older;
};
