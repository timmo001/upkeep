/**
 * What the server knows of the repository a request's folder pushes to, which
 * says what an answer for a while may cover there.
 */
import { Effect, Schema } from "effect";

import { UserGitHub } from "../github/UserGitHub.ts";
import { Repositories } from "../repositories/Repositories.ts";

const Repository = Schema.Struct({
  fork: Schema.Boolean,
  owner: Schema.Struct({ login: Schema.String }),
});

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

export const trustOf = Effect.fnUntraced(function* (
  input: {
    readonly pushRepository?: string | undefined;
    readonly command?: string | undefined;
  },
  workRepos: ReadonlyArray<string> | undefined,
) {
  const pushed = input.pushRepository;

  if (pushed === undefined) return { tracked: false, originOwn: false };

  const repositories = yield* Repositories;

  const tracked =
    workRepos?.includes(pushed) === true ||
    (yield* repositories.list).some((each) => each.slug === pushed);

  // GitHub is asked only for a line that pushes and isn't settled already
  const originOwn =
    !tracked &&
    /\bpush\b/.test(input.command ?? "") &&
    (yield* usersOwn(pushed));

  return { tracked, originOwn };
});
