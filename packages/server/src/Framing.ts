/**
 * Whether a page can be shown inside the dashboard, read from the headers it
 * answers with, for the dashboard's link tabs: the server asks because the
 * browser can't read another site's headers.
 */
import { Effect } from "effect";
import { HttpClient } from "effect/http";

/** Whether response headers let any site frame the page. */
export const allowsFraming = (headers: {
  readonly "x-frame-options"?: string | undefined;
  readonly "content-security-policy"?: string | undefined;
}) => {
  if (headers["x-frame-options"] !== undefined) return false;

  const ancestors = (headers["content-security-policy"] ?? "")
    .split(";")
    .map((directive) => directive.trim().split(/\s+/))
    .find(([name]) => name?.toLowerCase() === "frame-ancestors");

  return ancestors === undefined || ancestors.includes("*");
};

/** Ask a page whether it can be framed; one the server can't reach counts as yes. */
export const framing = (url: string) =>
  Effect.gen(function* () {
    const parsed = URL.canParse(url) ? new URL(url) : undefined;

    if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") {
      return { frameable: false };
    }

    const response = yield* HttpClient.get(parsed.href);

    return {
      frameable: allowsFraming({
        "x-frame-options": response.headers["x-frame-options"],
        "content-security-policy": response.headers["content-security-policy"],
      }),
    };
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch(() => Effect.succeed({ frameable: true })),
  );
