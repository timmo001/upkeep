/**
 * Failures in words a person can act on. GitHub's timeout, network and GraphQL
 * errors have no message of their own, so one is written from what they hold.
 */
import {
  GitHubGraphQLError,
  GitHubHttpError,
  GitHubNetworkError,
  GitHubTimeoutError,
} from "@timmo001/effect-gh";
import { Cause, Duration, Option, Predicate } from "effect";
import { tokenFailure } from "./GitHubApp";

type GitHubFailure =
  | GitHubHttpError
  | GitHubGraphQLError
  | GitHubNetworkError
  | GitHubTimeoutError;

export const isGitHub = (error: unknown): error is GitHubFailure =>
  error instanceof GitHubHttpError ||
  error instanceof GitHubGraphQLError ||
  error instanceof GitHubNetworkError ||
  error instanceof GitHubTimeoutError;

/** Why a GitHub request failed, in one line. */
export const gitHubReason = (error: GitHubFailure) => {
  if (error instanceof GitHubTimeoutError)
    return `GitHub: timed out after ${Duration.format(Duration.millis(error.timeoutMs))}`;

  if (error instanceof GitHubGraphQLError)
    return `GitHub: ${error.errors.map(({ message }) => message).join("; ")}`;

  if (error instanceof GitHubNetworkError)
    return Option.match(tokenFailure(error), {
      onNone: () =>
        `GitHub: couldn't connect${Predicate.isError(error.cause) ? `: ${error.cause.message}` : ""}`,
      onSome: (token) => token.message,
    });

  return `GitHub: ${error.message} (HTTP ${error.status})`;
};

/**
 * The first error in a cause, as one line: its message, or its tag when it
 * has none.
 */
export const reason = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);

  if (isGitHub(error)) return gitHubReason(error);

  if (!Predicate.isError(error)) return String(error);

  return error.message === "" && Predicate.hasProperty(error, "_tag")
    ? String(error._tag)
    : error.message;
};

/**
 * An expected error in words: its tag and message, or GitHub's reason, then
 * what caused it, as a spawn failing names the missing executable only there.
 */
const described = ({ error }: Cause.Fail<unknown>) => {
  if (isGitHub(error)) return `${error._tag}: ${gitHubReason(error)}`;

  if (!Predicate.isError(error)) return String(error);

  const tag = Predicate.hasProperty(error, "_tag")
    ? String(error._tag)
    : error.name;

  const text = error.message === "" ? tag : `${tag}: ${error.message}`;

  return Predicate.isError(error.cause) && !text.includes(error.cause.message)
    ? `${text}\nCaused by: ${error.cause.message}`
    : text;
};

/**
 * A cause in words: each expected error in turn, without its stack, since
 * that only points into the bundled binary, or a defect in full, stack and
 * all, since that's a bug to find.
 */
export const pretty = (cause: Cause.Cause<unknown>) =>
  Cause.hasDies(cause) || !Cause.hasFails(cause)
    ? Cause.pretty(cause)
    : cause.reasons.filter(Cause.isFailReason).map(described).join("\n");
