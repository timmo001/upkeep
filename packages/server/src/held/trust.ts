/**
 * What the server knows of the repositories a request acts on, which says what
 * an answer for a while may cover there.
 */
import { fieldsOf } from "@upkeep/api/held/kinds";
import { RepoSlug } from "@upkeep/api/ids";
import { Effect, Option, Schema } from "effect";

import { UserGitHub } from "../github/UserGitHub.ts";
import { Repositories } from "../repositories/Repositories.ts";

const Repository = Schema.Struct({
  fork: Schema.Boolean,
  owner: Schema.Struct({ login: Schema.String }),
});

const decodeRepo = Schema.decodeUnknownOption(RepoSlug);

/** Whether it's the user's and no fork; not when GitHub can't say. */
const usersOwn = (slug: string) =>
  Effect.gen(function* () {
    const user = yield* UserGitHub;

    const found = yield* user.use((github) =>
      github.rest({ method: "GET", endpoint: `repos/${slug}` }, Repository),
    );

    const login = yield* user.login;

    return (
      !found.fork && found.owner.login.toLowerCase() === login.toLowerCase()
    );
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => false),
  );

/** The repository `gh.run_cancel` acts on: the one it names, else the session's. */
const cancelled = (input: {
  readonly action?: string | undefined;
  readonly input?: Schema.Json | undefined;
  readonly repository?: string | undefined;
}) =>
  /^gh\.write run_cancel(?: |$)/.test(input.action ?? "")
    ? Option.getOrUndefined(
        decodeRepo(fieldsOf(input.input)?.["repo"] ?? input.repository),
      )
    : undefined;

export const trustOf = Effect.fnUntraced(function* (
  input: {
    readonly action?: string | undefined;
    readonly input?: Schema.Json | undefined;
    readonly repository?: string | undefined;
    readonly pushRepository?: string | undefined;
    readonly command?: string | undefined;
  },
  workRepos: ReadonlyArray<string> | undefined,
) {
  const named = cancelled(input);

  // Only ever written when it's so, as most calls stop no run
  const own =
    named !== undefined && (yield* usersOwn(named))
      ? { repoOwn: true }
      : undefined;

  const pushed = input.pushRepository;

  if (pushed === undefined) return { tracked: false, originOwn: false, ...own };

  const repositories = yield* Repositories;

  const tracked =
    workRepos?.includes(pushed) === true ||
    (yield* repositories.list).some((each) => each.slug === pushed);

  // GitHub is asked only for a line that pushes and isn't settled already
  const originOwn =
    !tracked &&
    /\bpush\b/.test(input.command ?? "") &&
    (yield* usersOwn(pushed));

  return { tracked, originOwn, ...own };
});
