/**
 * Moving down a session's model list, decided without I/O: which of OpenCode's
 * failures is a blocked reply, a limit, too much context or a provider error
 * (anything else moves nothing), when a limited model is usable again, whether a model's
 * window can hold a session, and which entry of the list comes next. The list
 * and the rules decide; nothing here picks a model by judgement.
 */
import type { Failed, ModelRef, Profile } from "@upkeep/api/sessions/Schema";
import { DateTime, Duration } from "effect";

/** `route` is OpenCode not serving the model, which only the computer's list can tell apart: `auth` with none of its provider served, else `missing`. */
export type Kind =
  | "limit"
  | "context"
  | "provider"
  | "blocked"
  | "auth"
  | "route"
  | "missing"
  | "other";

export type Said = Pick<
  Failed,
  "type" | "message" | "status" | "body" | "retryAfterMs"
>;

/** What a refused start says, as the worker words it, `OpenCode refused (429): <message>`: the message, and the status when it names one. */
export const refusedOf = (message: string): Said => {
  const status = /OpenCode refused \((\d{3})\)/.exec(message)?.[1];

  return {
    type: "",
    message,
    ...(status !== undefined && { status: Number(status) }),
  };
};

/** `provider.quota`, `provider.rate-limit` and the per-plan `provider.*-limit` types OpenCode names a limit with. */
const limitTypes = /^provider\.(?:quota|rate-limit|[a-z-]+-limit)$/;

const limitWords =
  /usage limit|spend limit|weekly limit|rate.?limit|quota|too many requests|credit balance/i;

const contextWords =
  /prompt is too long|prompt too long|input is too long|context[ _-]?(?:length|window|overflow)|exceeds the (?:maximum )?(?:context|input)|maximum context|too many tokens/i;

const providerTypes = /^provider\.(?:internal|timeout|transport)$/;

// Statuses saying the request was cut off (timed out, or closed before an
// answer), not that it was wrong, whatever type OpenCode gives them
const cutOff: ReadonlySet<number> = new Set([408, 444, 460, 499]);

const providerWords =
  /overloaded|service unavailable|bad gateway|gateway timeout|internal server error/i;

/** The type OpenCode gives a reply the provider's own safeguards refused. */
const blockedType = "provider.content-filter";

/** The same, as a refused start words it: it carries no type. */
const blockedWords =
  /blocked the response|content.?filter|safeguards flagged|content policy/i;

/** `Model unavailable: <provider>/<id>`, for a model OpenCode doesn't serve. */
const routeType = "provider.no-route";

/** The type OpenCode gives a provider's 401 and 403, and a sign-in it needs again. */
const authType = "provider.auth";

// Claude Code's own, which OpenCode types `provider.unknown`: `Claude Code is
// not logged in. Run \`claude auth login\` …`, `… is not installed …` and
// `Failed to authenticate: this login reached its time limit … Run \`claude
// auth login\` …`
const signedOutWords = /\bnot logged in\b|claude auth login/i;

// For a `provider.auth` with no status, to tell access refused from a sign-in
const forbiddenWords = /\b403\b|\bforbidden\b/i;
const signInWords = /\b(?:sign|log)(?:ed|ged|ing|ging)?[ -]?in\b|auth login/i;

/**
 * Whether the model isn't signed in on that computer. A 403 is more often about
 * access than about the sign-in, so it needs the words. A refused start carries
 * no type, and its status is OpenCode's own, not the provider's.
 */
const signedOut = (failure: Said, text: string): boolean => {
  if (failure.type !== "" && !failure.type.startsWith("provider."))
    return false;

  if (signedOutWords.test(text)) return true;

  if (failure.type !== authType)
    return failure.type !== "" && failure.status === 401;

  if (failure.status !== undefined) return failure.status !== 403;

  return !forbiddenWords.test(text) || signInWords.test(text);
};

/** What a failed turn was: blocked by the provider's safeguards, the model not signed in, a model OpenCode doesn't serve, a limit (429, usage, spend, the weekly limit), the context too big for the window, a provider error (5xx, overloaded, a dropped or cut-off request), or anything else, which moves nothing. */
export const classify = (failure: Said): Kind => {
  const text = `${failure.message}\n${failure.body ?? ""}`;
  const { status } = failure;

  if (
    failure.type === blockedType ||
    (failure.type === "" && blockedWords.test(text))
  )
    return "blocked";

  if (signedOut(failure, text)) return "auth";

  if (failure.type === routeType) return "route";

  if (
    limitTypes.test(failure.type) ||
    status === 429 ||
    status === 402 ||
    limitWords.test(text)
  )
    return "limit";

  if (contextWords.test(text)) return "context";

  if (
    providerTypes.test(failure.type) ||
    (status !== undefined &&
      ((status >= 500 && status <= 599) || cutOff.has(status))) ||
    providerWords.test(text)
  )
    return "provider";

  return "other";
};

/** How long a model stays cooled down when its error names no reset time. */
export const defaultCooldown = Duration.hours(1);

/** A reset further off than this isn't believed; the default holds instead. */
const furthest = Duration.days(31);

const isoWhen =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})/;

const usWhen =
  /resets at (\d{1,2}\/\d{1,2}\/\d{4}, \d{1,2}:\d{2}:\d{2} [AP]M (?:GMT|UTC))/i;

/** When the limit lifts, if the error says: the provider's wait, else a timestamp in its text. */
export const resetOf = (
  failure: Pick<Failed, "message" | "body" | "retryAfterMs">,
  now: DateTime.Utc,
): DateTime.Utc | undefined => {
  if (failure.retryAfterMs !== undefined && failure.retryAfterMs > 0)
    return failure.retryAfterMs <= Duration.toMillis(furthest)
      ? DateTime.add(now, { milliseconds: failure.retryAfterMs })
      : undefined;

  const text = `${failure.message}\n${failure.body ?? ""}`;
  const named = isoWhen.exec(text)?.[0] ?? usWhen.exec(text)?.[1];
  const parsed = named === undefined ? Number.NaN : Date.parse(named);

  if (Number.isNaN(parsed)) return undefined;

  const at = DateTime.makeUnsafe(parsed);

  return DateTime.isGreaterThan(at, now) &&
    DateTime.isLessThanOrEqualTo(at, DateTime.addDuration(now, furthest))
    ? at
    : undefined;
};

/** Until when a limited model is skipped: its reset time, else an hour on. */
export const cooldownUntil = (
  failure: Pick<Failed, "message" | "body" | "retryAfterMs">,
  now: DateTime.Utc,
): DateTime.Utc =>
  resetOf(failure, now) ?? DateTime.addDuration(now, defaultCooldown);

/** What a session is linked as before anyone has seen which model it runs. */
export const unknownProfile = "unknown/unknown";

/** The model a profile names, without its variant: a limit is the model's, whichever reasoning effort it ran at. */
export const modelOf = (profile: string): string => profile.split("#")[0] ?? "";

/** The provider of the model a profile names. */
export const providerOf = (profile: string): string =>
  profile.split("/")[0] ?? "";

/** A profile as the model ref a switch takes. */
export const refOf = (profile: Profile): ModelRef => {
  const [model = "", variant] = profile.split("#");
  const slash = model.indexOf("/");

  return {
    providerID: model.slice(0, slash),
    id: model.slice(slash + 1),
    ...(variant !== undefined && { variant }),
  };
};

/** What OpenCode says a model can hold, by `<provider>/<id>`. */
export type Limits = ReadonlyMap<
  string,
  { readonly context: number; readonly input?: number | undefined }
>;

/** The most a prompt can be: the window, or the input cap when it's smaller. */
export const capacityOf = (limit: {
  readonly context: number;
  readonly input?: number | undefined;
}): number | undefined => {
  const caps = [limit.context, limit.input].filter(
    (cap): cap is number => cap !== undefined && cap > 0,
  );

  return caps.length === 0 ? undefined : Math.min(...caps);
};

/** How full a session may leave a window before a model is skipped for it. */
export const headroom = 0.9;

/** Tokens in a text, as four characters each: enough to tell a start that can't fit, not to bill by. */
export const estimateTokens = (text: string): number =>
  Math.ceil(text.length / 4);

/** Whether a window can hold `need` tokens at 90%; a model OpenCode gives no limit for is taken to fit. */
export const holds = (
  limits: Limits,
  profile: string,
  need: number | undefined,
): boolean => {
  const limit = limits.get(modelOf(profile));
  const capacity = limit === undefined ? undefined : capacityOf(limit);

  return need === undefined || capacity === undefined
    ? true
    : capacity * headroom >= need;
};

export interface Options {
  readonly models: ReadonlyArray<Profile>;
  /** Entries before this place aren't candidates: 0 at a start, the place after the current one on a move. */
  readonly from: number;
  /** Models skipped until their reset, by `<provider>/<id>`. */
  readonly cooled: ReadonlySet<string>;
  /** Providers not signed in on the session's computer. */
  readonly signedOut?: ReadonlySet<string> | undefined;
  readonly limits: Limits;
  /** Tokens the session needs room for, when known. */
  readonly need?: number | undefined;
  /** A model that is never a candidate: the one just left. */
  readonly leaving?: string | undefined;
  /** Candidates must have a window bigger than this: a context move. */
  readonly larger?: number | undefined;
}

export interface Chosen {
  readonly profile: Profile;
  readonly index: number;
}

/** The first entry from `from` on that isn't cooled down, isn't the one being left, can hold the session at 90% and, for a context move, has a bigger window; nothing when none is. */
export const choose = (pick: Options): Chosen | undefined => {
  for (const [index, profile] of pick.models.entries()) {
    if (index < pick.from) continue;

    const model = modelOf(profile);

    if (pick.cooled.has(model) || model === pick.leaving) continue;

    if (pick.signedOut?.has(providerOf(model)) === true) continue;

    if (!holds(pick.limits, profile, pick.need)) continue;

    if (pick.larger !== undefined) {
      const limit = pick.limits.get(model);
      const capacity = limit === undefined ? undefined : capacityOf(limit);

      if (capacity === undefined || capacity <= pick.larger) continue;
    }

    return { profile, index };
  }

  return undefined;
};
