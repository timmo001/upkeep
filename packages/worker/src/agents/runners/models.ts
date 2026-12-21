/**
 * Pure: the models a machine's OpenCode serves, ordered and labelled for the
 * picker from that machine's own saved state. Favourites come first in the
 * order they were starred, then the recent ones (not already a favourite) in
 * the order they were used, then the rest by provider name and model name.
 * Disabled and deprecated models are left out. A provider without a name from
 * OpenCode is named from its id, so the picker never shows a bare slug.
 */
import type { ModelInfo } from "@upkeep/api/sessions/Schema";
import type { ModelEntry } from "@upkeep/opencode-client/Schema";
import type { ModelState } from "@upkeep/opencode-client/ModelState";

const knownProviders: ReadonlyMap<string, string> = new Map([
  ["github-copilot", "GitHub Copilot"],
  ["claude-agent", "Claude Agent"],
  ["opencode", "OpenCode"],
  ["anthropic", "Anthropic"],
  ["openai", "OpenAI"],
  ["google", "Google"],
  ["xai", "xAI"],
  ["mistral", "Mistral"],
  ["groq", "Groq"],
  ["openrouter", "OpenRouter"],
]);

/** A readable provider name: OpenCode's own, else a known one, else the id in words. */
export const providerName = (
  providerID: string,
  names: ReadonlyMap<string, string>,
): string => {
  const given = names.get(providerID)?.trim();

  if (given !== undefined && given !== "") return given;

  const known = knownProviders.get(providerID.toLowerCase());

  if (known !== undefined) return known;

  return providerID
    .split(/[-_]+/)
    .filter((word) => word !== "")
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(" ");
};

const keyOf = (providerID: string, modelID: string) =>
  `${providerID}/${modelID}`;

/** Each key's first position in a saved list. */
const orderOf = (
  saved: ReadonlyArray<{
    readonly providerID: string;
    readonly modelID: string;
  }>,
) => {
  const order = new Map<string, number>();

  for (const [index, entry] of saved.entries()) {
    const key = keyOf(entry.providerID, entry.modelID);

    if (!order.has(key)) order.set(key, index);
  }

  return order;
};

export const rankModels = (
  entries: ReadonlyArray<ModelEntry>,
  providers: ReadonlyMap<string, string>,
  state: ModelState,
): ReadonlyArray<ModelInfo> => {
  const favorites = orderOf(state.favorite ?? []);
  const recents = orderOf(state.recent ?? []);
  const saved = state.variant ?? {};

  return entries
    .flatMap((entry) => {
      if (entry.enabled === false || entry.status === "deprecated") return [];

      const key = keyOf(entry.providerID, entry.modelID);
      const variants = (entry.variants ?? []).map((variant) => variant.id);
      const last = saved[key];
      const favorite = favorites.get(key);
      const recent = recents.get(key);

      const info: ModelInfo = {
        providerID: entry.providerID,
        providerName: providerName(entry.providerID, providers),
        id: entry.modelID,
        name: entry.name ?? entry.modelID,
        variants,
        favorite: favorite !== undefined,
        recent: favorite === undefined && recent !== undefined,
        preferredVariant:
          last !== undefined && last.trim() !== "" && variants.includes(last)
            ? last
            : null,
        ...(entry.limit !== undefined && { limit: entry.limit }),
      };

      return [
        {
          info,
          bucket: favorite !== undefined ? 0 : recent !== undefined ? 1 : 2,
          rank: favorite ?? recent ?? 0,
        },
      ];
    })
    .toSorted(
      (a, b) =>
        a.bucket - b.bucket ||
        (a.bucket < 2
          ? a.rank - b.rank
          : a.info.providerName.localeCompare(b.info.providerName, undefined, {
              sensitivity: "base",
            }) ||
            a.info.name.localeCompare(b.info.name, undefined, {
              sensitivity: "base",
            })),
    )
    .map(({ info }) => info);
};
