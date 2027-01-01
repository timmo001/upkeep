/**
 * Pure: a transcript message as a chat that shows tool calls folded needs it
 * (`brief`). A tool result over 4 KB comes as its first and last 1 KB with
 * its whole `size` in bytes, a long value it was given the same way, and a
 * picture or file held inside the message as what it is and its `size`,
 * without its data. What the folded row draws is kept whole: the files an
 * edit changed with their patches, and what an edit replaced when it kept no
 * patch. `sessions.message` gives the whole of one.
 */
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { Predicate, type Schema } from "effect";

/** The most a result or a value is, in bytes, before it's cut. */
const longest = 4096;

/** How much of each end of a cut one is kept, in bytes. */
const kept = 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Fields = Readonly<Record<string, Schema.Json>>;

const isFields = (value: Schema.Json): value is Fields =>
  Predicate.isObject(value);

/** The bytes of a text that's too long, or undefined for one that isn't. */
const tooLong = (text: string) => {
  // No character takes more than three bytes for each of its code units
  if (text.length * 3 <= longest) return undefined;

  const bytes = encoder.encode(text);

  return bytes.length > longest ? bytes : undefined;
};

/** The two ends of a long text, neither ending inside a character. */
const ends = (bytes: Uint8Array) => {
  const inside = (at: number) => ((bytes[at] ?? 0) & 0xc0) === 0x80;
  let head = kept;
  let tail = bytes.length - kept;

  while (inside(head)) head--;

  while (inside(tail)) tail++;

  return `${decoder.decode(bytes.subarray(0, head))}\n…\n${decoder.decode(bytes.subarray(tail))}`;
};

const decodedSize = (base64: string) =>
  Math.floor((base64.length * 3) / 4) -
  (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);

/** What holds a picture's or a file's data, without it, or undefined for anything else. */
const withoutData = (value: Fields): Fields | undefined => {
  const { uri, data, ...rest } = value;

  const typed =
    Predicate.isString(value["mime"]) || Predicate.isString(value["mediaType"]);

  if (Predicate.isString(uri) && uri.startsWith("data:")) {
    // Where the part names no type, only the address says what it is
    const mime = typed ? undefined : /^data:([^;,]+)/.exec(uri)?.[1];

    return Object.assign(rest, {
      ...(mime !== undefined && { mime }),
      size: decodedSize(uri.slice(uri.indexOf(",") + 1)),
    });
  }

  if (Predicate.isString(data) && typed)
    return Object.assign(rest, {
      ...(uri !== undefined && { uri }),
      size: decodedSize(data),
    });

  return undefined;
};

/** A value with its long texts cut and its held data gone, at any depth. */
const shorten = (value: Schema.Json): Schema.Json => {
  if (Predicate.isString(value)) {
    const bytes = tooLong(value);

    return bytes === undefined ? value : ends(bytes);
  }

  if (Array.isArray(value)) return value.map(shorten);

  if (!isFields(value)) return value;

  return (
    withoutData(value) ??
    Object.fromEntries(
      Object.entries(value).map(([key, each]) => [key, shorten(each)]),
    )
  );
};

const isText = (
  item: Schema.Json,
): item is Fields & { readonly text: string } =>
  isFields(item) && item["type"] === "text" && Predicate.isString(item["text"]);

/** A tool's result: its texts count as one, cut together when they're too long. */
const result = (content: Schema.Json): Schema.Json => {
  if (!Array.isArray(content)) return shorten(content);

  const items: ReadonlyArray<Schema.Json> = content;
  const texts = items.filter(isText);

  const bytes = tooLong(texts.map((item) => item.text).join("\n"));
  const first = texts[0];

  return items.flatMap((item) => {
    if (!isText(item)) return [shorten(item)];

    if (bytes === undefined) return [item];

    return item === first
      ? [{ type: "text", text: ends(bytes), size: bytes.length }]
      : [];
  });
};

/** The files an edit changed: their patches are what the row counts. */
const changed = (files: Schema.Json): Schema.Json =>
  Array.isArray(files)
    ? files.map((file: Schema.Json) =>
        isFields(file)
          ? Object.fromEntries(
              Object.entries(file).map(([key, each]) => [
                key,
                key === "patch" ? each : shorten(each),
              ]),
            )
          : file,
      )
    : shorten(files);

const hasPatch = (metadata: Schema.Json | undefined) => {
  const files =
    metadata !== undefined && isFields(metadata)
      ? metadata["files"]
      : undefined;

  return (
    Array.isArray(files) &&
    files.some(
      (file: Schema.Json) =>
        isFields(file) &&
        Predicate.isString(file["patch"]) &&
        file["patch"] !== "",
    )
  );
};

/** A tool call's state, its input and result cut. */
const stateOf = (name: Schema.Json | undefined, state: Fields): Fields => {
  const counted = name === "edit" && !hasPatch(state["metadata"]);

  return Object.fromEntries(
    Object.entries(state).map(([key, value]) => {
      if (key === "content") return [key, result(value)];

      if (key === "metadata" && isFields(value))
        return [
          key,
          Object.fromEntries(
            Object.entries(value).map(([field, each]) => [
              field,
              field === "files" ? changed(each) : shorten(each),
            ]),
          ),
        ];

      if (key === "input" && counted && isFields(value))
        return [
          key,
          Object.fromEntries(
            Object.entries(value).map(([field, each]) => [
              field,
              field === "oldString" || field === "newString"
                ? each
                : shorten(each),
            ]),
          ),
        ];

      return [key, shorten(value)];
    }),
  );
};

const partOf = (part: Schema.Json): Schema.Json => {
  if (!isFields(part)) return part;

  const state = part["state"];

  if (part["type"] === "tool" && state !== undefined && isFields(state))
    return Object.assign({}, part, { state: stateOf(part["name"], state) });

  // A reply's thinking is shown whole when it's opened
  return withoutData(part) ?? part;
};

/** The message with its tool calls and held data cut down. Cutting twice changes nothing more. */
export const brief = (message: TranscriptMessage): TranscriptMessage => {
  const { parts } = message;

  return Array.isArray(parts)
    ? Object.assign({}, message, { parts: parts.map(partOf) })
    : message;
};
