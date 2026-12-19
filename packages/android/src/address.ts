/**
 * Reading an address as typed, and the route the address page redeems a
 * pairing code at. Kept apart from the page's script so they can be tested
 * without the app's bridge.
 */

/**
 * Infra's pairing completion, `pairingPaths.complete` in `api/src/protocol.ts`
 * without its leading slash: a path relative to the address, so a server
 * served under a path keeps it.
 */
export const completePairingPath = "api/pairing/complete";

/**
 * An address as typed: `https://` added where there's no scheme, and the
 * path kept, as Upkeep can be served under one, such as Home Assistant's. Any
 * scheme but http and https is refused, and the search and hash are emptied.
 */
export const readAddress = (typed: string): URL | undefined => {
  const trimmed = typed.trim();

  if (trimmed === "") return undefined;

  const withScheme = /^[a-z][a-z\d+.-]*:\/\//iu.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  if (!URL.canParse(withScheme)) return undefined;

  const url = new URL(withScheme);

  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;

  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;

  url.search = "";
  url.hash = "";

  return url;
};
