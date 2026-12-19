/**
 * What a person types to say what a by-hand run is about, as the bindings a
 * firing carries, a pure module: a pull request (`123`, `#123` or its
 * address), a range (`main..feature`) or a branch. The gate and the steps
 * decide what to do with it; this only says which of the fields it is.
 */
import type { Bindings } from "@upkeep/api/steps";

export const targetBindings = (text: string): Bindings | undefined => {
  const target = text.trim();

  if (target === "") return undefined;

  const pull =
    /^#?(\d+)$/.exec(target)?.[1] ??
    /\/pull\/(\d+)(?:[/?#]|$)/.exec(target)?.[1];

  if (pull !== undefined) return { pr: Number(pull) };

  if (target.includes("..")) return { payload: { range: target } };

  return { branch: target };
};
