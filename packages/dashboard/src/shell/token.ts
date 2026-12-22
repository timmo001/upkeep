/**
 * The token this device is paired with and what kind it is, as the page keeps
 * them. Apart from `remote.ts`, so reading them loads none of the server's
 * calls.
 */

/** Where the page keeps its token once it's paired. */
export const tokenKey = "upkeep.token";

/** Where the page keeps what kind of token that is, so it knows which page to draw. */
export const scopeKey = "upkeep.scope";

/** The token the page keeps, trimmed of anything pasted around it; none when blank. */
export const storedToken = (stored: string | null) => {
  const token = stored?.trim() ?? "";

  return token === "" ? undefined : token;
};
