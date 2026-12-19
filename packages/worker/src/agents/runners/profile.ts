/**
 * Pure: a `Profile` (`<provider>/<id>#<variant>`) split into the provider,
 * model and variant OpenCode takes, and joined back. The model id may itself
 * hold slashes (`openrouter/vendor/model`), so the split is at the first one.
 */
import { Profile } from "@upkeep/api/sessions/Schema";
import { Schema } from "effect";

export interface Parts {
  readonly providerID: string;
  readonly modelID: string;
  readonly variant?: string | undefined;
}

export const split = (profile: Profile): Parts => {
  const hash = profile.indexOf("#");
  const model = hash === -1 ? profile : profile.slice(0, hash);
  const slash = model.indexOf("/");

  return {
    providerID: model.slice(0, slash),
    modelID: model.slice(slash + 1),
    ...(hash !== -1 && { variant: profile.slice(hash + 1) }),
  };
};

const decode = Schema.decodeUnknownSync(Profile);

export const join = (parts: Parts): Profile =>
  decode(
    `${parts.providerID}/${parts.modelID}${parts.variant === undefined ? "" : `#${parts.variant}`}`,
  );
