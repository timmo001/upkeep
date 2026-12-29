/**
 * Pure: what the model picker shows and does with a machine's models. A model
 * is written as the profile it saves to, `<provider>/<id>#<variant>`, so the
 * chat's session and Settings' roles hold the same value; the list's rows
 * are the models by `<provider>/<id>` (favourites first, then recents, then
 * each provider), a model is picked with the variant it was last used with
 * (else the one already chosen, else its first), and the button reads the
 * value as the model's name and variant (and its provider, where Settings
 * shows it or another listed model has the same name), or as written when the
 * machine doesn't list it.
 */
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import type { Machine } from "@upkeep/api/machines/Schema";
import {
  type ModelInfo,
  type ModelRef,
  profileOf,
} from "@upkeep/api/sessions/Schema";
import { phStar } from "../icons.ts";

/** The value of the row that clears a choice, where the picker offers one. */
export const noneValue = "none";

/** A profile as the provider, the model and the variant it names; none for a malformed one. */
export const parseProfile = (profile: string): ModelRef | undefined => {
  const [base = "", variant, ...rest] = profile.split("#");
  const slash = base.indexOf("/");
  const providerID = base.slice(0, slash);
  const id = base.slice(slash + 1);

  if (slash <= 0 || id === "" || rest.length > 0 || variant === "")
    return undefined;

  return { providerID, id, ...(variant !== undefined && { variant }) };
};

/** The model's row value. */
export const keyOf = (model: Pick<ModelRef, "providerID" | "id">) =>
  `${model.providerID}/${model.id}`;

/** What the list has for a model, if anything. */
export const find = (
  models: ReadonlyArray<ModelInfo>,
  model: Pick<ModelRef, "providerID" | "id"> | undefined,
) =>
  model === undefined
    ? undefined
    : models.find(
        (each) => each.providerID === model.providerID && each.id === model.id,
      );

/** The variant a model is switched to: the one last used with it there, else the current one if it has it, else its first. */
export const variantFor = (
  model: ModelInfo,
  current: ModelRef | undefined,
): string | undefined => {
  if (model.preferredVariant !== null) return model.preferredVariant;

  const same =
    current?.variant !== undefined && model.variants.includes(current.variant)
      ? current.variant
      : undefined;

  return same ?? model.variants[0];
};

/** The profile a pick of `model` saves, with `variant` or the one it's switched to by default. */
export const profileFor = (
  model: ModelInfo,
  current: ModelRef | undefined,
  variant: string | undefined = variantFor(model, current),
) =>
  profileOf({
    providerID: model.providerID,
    id: model.id,
    ...(variant !== undefined && { variant }),
  });

const cache = new WeakMap<
  ReadonlyArray<ModelInfo>,
  ReadonlyArray<OptionItem>
>();

/** The rows for a list, built once for each list there is. */
export const optionsOf = (
  models: ReadonlyArray<ModelInfo>,
): ReadonlyArray<OptionItem> => {
  const known = cache.get(models);

  if (known !== undefined) return known;

  const built = models.map((model): OptionItem => ({
    value: keyOf(model),
    label: model.name,
    description: model.favorite || model.recent ? model.providerName : model.id,
    group: model.favorite
      ? "Favorites"
      : model.recent
        ? "Recent"
        : model.providerName,
    keywords: [model.id, model.providerID, model.providerName],
    ...(model.favorite && { icon: phStar }),
    ...(model.preferredVariant !== null && {
      chip: model.preferredVariant,
      chipTone: "neutral" as const,
    }),
  }));

  cache.set(models, built);

  return built;
};

/** The picked model's row, its chip saying the effort the profile is on rather than the one a pick starts with. */
export const rowOn = (
  row: OptionItem,
  variant: string | undefined,
): OptionItem => {
  const { chip, ...rest } = row;

  if (chip === undefined) return row;

  return variant === undefined ? rest : { ...rest, chip: variant };
};

/** A button's text: the model's name, its variant and its provider, apart. */
export interface ModelLabel {
  readonly name: string;
  readonly variant: string | undefined;
  readonly provider: string | undefined;
}

/** When a label names the provider: always, or only where another listed model has the same name. */
export type ProviderShown = "always" | "shared";

/** What the button says, as the model's name, the variant and the provider apart (so the name can give way and the rest stays), the value as written when it isn't listed, or `empty` for none. */
export const partsOf = (
  value: string,
  models: ReadonlyArray<ModelInfo> | undefined,
  empty: string,
  shown: ProviderShown = "shared",
): ModelLabel => {
  if (value === "")
    return { name: empty, variant: undefined, provider: undefined };

  const parsed = parseProfile(value);
  const found = models === undefined ? undefined : find(models, parsed);

  if (parsed === undefined || found === undefined || models === undefined)
    return { name: value, variant: undefined, provider: undefined };

  const shared = models.some(
    (each) => each.name === found.name && keyOf(each) !== keyOf(found),
  );

  return {
    name: found.name,
    variant: parsed.variant,
    provider: shown === "always" || shared ? found.providerName : undefined,
  };
};

/** The parts as one line. */
export const labelOf = (
  value: string,
  models: ReadonlyArray<ModelInfo> | undefined,
  empty: string,
  shown: ProviderShown = "shared",
) => {
  const { name, variant, provider } = partsOf(value, models, empty, shown);

  return [name, variant, provider]
    .filter((part) => part !== undefined)
    .join(" · ");
};

/** Whether a set value is one the list doesn't have, so the picker says so. */
export const unlisted = (
  value: string,
  models: ReadonlyArray<ModelInfo> | undefined,
) =>
  value !== "" &&
  models !== undefined &&
  find(models, parseProfile(value)) === undefined;

/** A machine's name, as it is shown. */
export const nameOf = (machine: Pick<Machine, "id" | "name">) =>
  machine.name ?? machine.id;

const station = (machine: Pick<Machine, "id" | "name">) =>
  /station/i.test(`${machine.id} ${machine.name ?? ""}`);

/**
 * The machines to ask for the models a role may use, best first: only those
 * connected, Station, where coordinators run by default, then one with a
 * Herdr home, then the rest by id, so the first that can answer is the one
 * the server runs them on when it can.
 */
export const askOrder = <
  M extends Pick<Machine, "id" | "name" | "connected"> & {
    readonly placement: Pick<Machine["placement"], "herdrHome">;
  },
>(
  machines: ReadonlyArray<M>,
): ReadonlyArray<M> =>
  machines
    .filter((machine) => machine.connected)
    .toSorted(
      (a, b) =>
        Number(station(b)) - Number(station(a)) ||
        Number(b.placement.herdrHome) - Number(a.placement.herdrHome) ||
        a.id.localeCompare(b.id),
    );
