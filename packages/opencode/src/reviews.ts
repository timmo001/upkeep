/**
 * Public twins for Plannotator review links. A review served on the tailnet,
 * such as `https://<host>:19432/`, can also be offered at a public name such
 * as `https://desktop-19432.review.example.com/` by a proxy that signs people
 * in first. The machines, ports and domain come from the plugin's options, so
 * nothing here names a tailnet or a domain. Brought back from the replaced
 * plugin, which did the same. A review a machine serves only on its own
 * loopback (`http://localhost:<port>`) is first rewritten to its tailnet
 * address, as a person on another device can't open it.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the plugin imports nothing from Upkeep, so it asks `tailscale` for the machine's own host name with plain Bun */
import type { Tool } from "@opencode/schema/tool";
import { Effect, flow, Option, Schema } from "effect";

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

const localPattern = /http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/g;

/** Whether a text links a loopback address. */
export const mentionsLoopback = (text: string) =>
  /http:\/\/(?:localhost|127\.0\.0\.1):\d+/.test(text);

/**
 * A review served on this machine's own loopback, which a person on another
 * device can't open, written with this machine's tailnet host instead. Only
 * the review ports are rewritten; other local addresses are left alone.
 */
export const tailnetLinks = (
  text: string,
  settings: ReviewLinks,
  host: string,
) => {
  const [first, last] = settings.ports;

  return text.replace(localPattern, (whole, port: string) =>
    Number(port) >= first && Number(port) <= last
      ? `https://${host}:${port}`
      : whole,
  );
};

const decodeStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ Self: Schema.Struct({ DNSName: Schema.String }) }),
  ),
);

/** The host name `tailscale` reports for this machine: nothing when it isn't installed, fails, doesn't answer within a few seconds or has no name. */
export const tailscaleHost = Effect.promise(async () => {
  try {
    const child = Bun.spawn(["tailscale", "status", "--self", "--json"], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      timeout: 5000,
    });

    const name = Option.getOrUndefined(
      decodeStatus(await new Response(child.stdout).text()),
    )?.Self.DNSName.replace(/\.$/, "");

    return name === undefined || name === "" ? undefined : name;
  } catch {
    return undefined;
  }
});

/**
 * This machine's tailnet host from the plugin's options when `tailscale` can't
 * say: the one whose public name is one of this machine's names (its short
 * name, such as `station`), or whose own name is that host name or starts with
 * it (`arch-station` for `arch-station.<tailnet>.ts.net`).
 */
export const optionsHost = (
  settings: ReviewLinks,
  names: ReadonlyArray<string>,
) =>
  Object.entries(settings.hosts).find(([host, mine]) =>
    names.some(
      (name) =>
        name !== "" &&
        (mine === name || host === name || host.startsWith(`${name}.`)),
    ),
  )?.[0];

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
