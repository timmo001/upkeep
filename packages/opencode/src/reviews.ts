/**
 * Public twins for Plannotator review links. A review served on the tailnet,
 * such as `https://<host>:19432/`, can also be offered at a public name such
 * as `https://desktop-19432.review.example.com/` by a proxy that signs people
 * in first. The machines, ports and domain come from the plugin's options, so
 * nothing here names a tailnet or a domain. Brought back from the replaced
 * plugin, which did the same.
 */
import type { Tool } from "@opencode/schema/tool";
import { flow, Option, Schema } from "effect";

/** The `reviewLinks` part of the plugin's options. */
export const ReviewLinks = Schema.Struct({
  /** The domain the public names sit under, such as `review.example.com`. */
  domain: Schema.NonEmptyString,
  /** The first and last review port the proxy serves. */
  ports: Schema.Tuple([Schema.Int, Schema.Int]),
  /** Each machine's tailnet host name, to the name it has in public links. */
  hosts: Schema.Record(Schema.String, Schema.NonEmptyString),
});

export interface ReviewLinks extends Schema.Schema.Type<typeof ReviewLinks> {}

const PluginOptions = Schema.Struct({
  reviewLinks: Schema.optionalKey(ReviewLinks),
});

/** The review link settings from the plugin's options, if they're set and valid. */
export const fromOptions = flow(
  Schema.decodeUnknownOption(PluginOptions),
  Option.flatMap((decoded) => Option.fromNullishOr(decoded.reviewLinks)),
);

const linkPattern = /https:\/\/[^\s)\]>"'`]+/g;

/** A review link's public twin, or nothing when it isn't a known review. */
export const publicTwin = (link: string, settings: ReviewLinks) => {
  if (!URL.canParse(link)) return Option.none();

  const url = new URL(link);
  const machine = settings.hosts[url.hostname];
  const port = Number(url.port);
  const [first, last] = settings.ports;

  if (machine === undefined || port < first || port > last)
    return Option.none();

  return Option.some(
    `https://${machine}-${port}.${settings.domain}${url.pathname}${url.search}${url.hash}`,
  );
};

/** The public twins of the review links in a text that it doesn't already hold. */
export const missingTwins = (text: string, settings: ReviewLinks) =>
  [
    ...new Set(
      [...text.matchAll(linkPattern)].flatMap((match) =>
        Option.toArray(publicTwin(match[0], settings)),
      ),
    ),
  ].filter((twin) => !text.includes(twin));

/** The line that gives a review's public link, for anyone off the tailnet. */
export const publicLine = (twins: ReadonlyArray<string>) =>
  `Public: ${twins.join(" · ")}`;

const TextPart = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});

const decodeTextPart = Schema.decodeUnknownOption(TextPart);

/** The text of a tool result's content, from a string or its text parts. */
export const contentText = (content: Tool.Result["content"]) =>
  Array.isArray(content)
    ? content
        .flatMap((part) => Option.toArray(decodeTextPart(part)))
        .map((part) => part.text)
        .join("\n")
    : Schema.is(Schema.String)(content)
      ? content
      : "";
