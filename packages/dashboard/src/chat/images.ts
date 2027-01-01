/**
 * What a person's message carried beside its words. A picture OpenCode was
 * given by hand comes as an `image` part holding its bytes, and where its
 * `[Image N]` stands in the text; here they become thumbnails, and each
 * `[Image N]` becomes a link that opens its picture. A file attached in a chat
 * comes as a `file` part naming it on the server.
 */
import {
  FilePart,
  ImagePart,
  type TranscriptMessage,
} from "@upkeep/api/sessions/Schema";
import { Option, Schema } from "effect";

const decode = Schema.decodeUnknownOption(ImagePart);

const decodeFile = Schema.decodeUnknownOption(FilePart);

const rasterOrVector = /^image\/[a-z0-9.+-]+$/i;

/** The files a message listed, in order, each kept on the server under its id. */
export const filesOf = (message: TranscriptMessage): ReadonlyArray<FilePart> =>
  Array.isArray(message.parts)
    ? message.parts.flatMap((part) => Option.toArray(decodeFile(part)))
    : [];

/** The images a message carries, in order; none for one that carries none. */
export const imagesOf = (
  message: TranscriptMessage,
): ReadonlyArray<ImagePart> =>
  Array.isArray(message.parts)
    ? message.parts.flatMap((part) =>
        Option.toArray(decode(part)).filter((image) =>
          rasterOrVector.test(image.mime),
        ),
      )
    : [];

/** A picture `brief` left the data out of, with the size of the whole in its place. */
const LeftImage = Schema.Struct({
  type: ImagePart.fields.type,
  mime: ImagePart.fields.mime,
  name: ImagePart.fields.name,
  mention: ImagePart.fields.mention,
  size: Schema.Finite,
});

const decodeLeft = Schema.decodeUnknownOption(LeftImage);

/** The pictures a message carries without their data, in order. */
export const leftOutOf = (message: TranscriptMessage) =>
  Array.isArray(message.parts)
    ? message.parts.flatMap((part) =>
        Option.toArray(decodeLeft(part)).filter((image) =>
          rasterOrVector.test(image.mime),
        ),
      )
    : [];

export const sourceOf = (image: ImagePart) =>
  `data:${image.mime};base64,${image.data}`;

/** Where a link to the image at `index` points. */
export const imageHref = (index: number) => `#image-${index}`;

/** The index an `imageHref` names, or none for any other link. */
export const indexOf = (href: string) => {
  const found = /^#image-(\d+)$/.exec(href);

  return found?.[1] === undefined ? undefined : Number(found[1]);
};

/** A message's text with each `[Image N]` that stands for an image made a link to it. */
export const withLinks = (
  text: string,
  images: ReadonlyArray<Pick<ImagePart, "mention">>,
): string =>
  images
    .flatMap((image, index) =>
      image.mention === undefined ? [] : [{ index, ...image.mention }],
    )
    .toSorted((a, b) => b.start - a.start)
    .reduce((linked, { index, start, end }) => {
      const mention = text.slice(start, end);

      return /^\[[^\]\n]+\]$/.test(mention)
        ? `${linked.slice(0, start)}[${mention.slice(1, -1)}](${imageHref(index)})${linked.slice(end)}`
        : linked;
    }, text);
