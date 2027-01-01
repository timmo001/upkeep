/**
 * Each project's mark: the colour, and the logo or icon, drawn beside a
 * repository's or coordinator's name. Plain HTTP beside the RPC group, so
 * nothing in the protocol changes, both to a dashboard, CLI or worker token:
 * `GET marksPath` answers a `MarkList` with an `ETag`, and
 * `GET markIconsPath?text=` the icons whose name or alias matches, best first.
 * The icons are Material Design Icons'.
 */
import { Schema } from "effect";

export const marksPath = "/api/marks";
export const markIconsPath = "/api/marks/icons";

/** The most icons one search answers. */
export const mostIcons = 40;

export const ColourName = Schema.Literals([
  "magenta",
  "sky",
  "teal",
  "blue",
  "lime",
  "yellow",
  "violet",
  "slate",
]);

export type ColourName = typeof ColourName.Type;

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }));

/** Red, green and blue for a lamp or a lit key. */
export const Lamp = Schema.Tuple([Byte, Byte, Byte]);

export type Lamp = typeof Lamp.Type;

/**
 * Each colour on a light and a dark background, and on a lamp. Slate, which
 * anything without a colour is, has no lamp value: a device keeps its own.
 */
export const markColours: Readonly<
  Record<
    ColourName,
    {
      readonly light: string;
      readonly dark: string;
      readonly lamp: Lamp | null;
    }
  >
> = {
  magenta: { light: "#a21caf", dark: "#e58bf0", lamp: [255, 0, 220] },
  sky: { light: "#0369a1", dark: "#4cc3f5", lamp: [0, 190, 255] },
  teal: { light: "#0f766e", dark: "#3fd4c2", lamp: [0, 255, 190] },
  blue: { light: "#2f55d4", dark: "#8fa8ff", lamp: [0, 50, 255] },
  lime: { light: "#4d7c0f", dark: "#b5e655", lamp: [150, 255, 0] },
  yellow: { light: "#7a6400", dark: "#f0d63c", lamp: [255, 225, 0] },
  violet: { light: "#6d28d9", dark: "#b79cff", lamp: [110, 20, 255] },
  slate: { light: "#475569", dark: "#a3b1c6", lamp: null },
};

export const MarkColour = Schema.Struct({
  name: ColourName,
  light: Schema.String,
  dark: Schema.String,
  lamp: Schema.NullOr(Lamp),
});

export interface MarkColour extends Schema.Schema.Type<typeof MarkColour> {}

/**
 * A `data:` address for each background, the same when there's only one image.
 * It's the repository's own file, unfiltered, and an SVG can hold scripts and
 * outside addresses: draw it only in an `<img>`, which runs and loads neither.
 */
export const Logo = Schema.Struct({
  light: Schema.NonEmptyString,
  dark: Schema.NonEmptyString,
});

export interface Logo extends Schema.Schema.Type<typeof Logo> {}

export const Icon = Schema.Struct({
  name: Schema.NonEmptyString,
  /** For a 24 by 24 view box. */
  path: Schema.NonEmptyString,
});

export interface Icon extends Schema.Schema.Type<typeof Icon> {}

export const IconList = Schema.Array(Icon);

export type IconList = typeof IconList.Type;

/** One project's mark. With neither a logo nor an icon, two letters are drawn in the colour. */
export const Mark = Schema.Struct({
  /** A repository's `owner/name`, or a coordinator's id. */
  key: Schema.NonEmptyString,
  colour: MarkColour,
  logo: Schema.optionalKey(Logo),
  icon: Schema.optionalKey(Icon),
});

export interface Mark extends Schema.Schema.Type<typeof Mark> {}

export const MarkList = Schema.Array(Mark);

export type MarkList = typeof MarkList.Type;
