/**
 * What the GitHub service reads from the environment, as `Config.redacted`
 * values so a secret can't reach a log or an error: the App's id and private
 * key (installation tokens), his own token (Attention searches, since an App
 * token can't see what's assigned to him), and the events queue's account,
 * queue and API token. Every one is optional; the parts that need an absent
 * one stay off, which is how the trial and the tests run.
 */
import { Config, Context, Effect, Layer, Option, Redacted } from "effect";

export interface QueueConfig {
  readonly account: string;
  readonly queue: string;
  readonly token: Redacted.Redacted;
}

export interface AppConfig {
  readonly id: string;
  readonly privateKey: Redacted.Redacted;
}

export class GitHubConfig extends Context.Service<
  GitHubConfig,
  {
    readonly app: Option.Option<AppConfig>;
    readonly userToken: Option.Option<Redacted.Redacted>;
    readonly queue: Option.Option<QueueConfig>;
  }
>()("@upkeep/server/github/GitHubConfig") {}

const configured = Effect.gen(function* () {
  const appId = yield* Config.option(Config.String("UPKEEP_GITHUB_APP_ID"));

  const appKey = yield* Config.option(
    Config.Redacted("UPKEEP_GITHUB_APP_PRIVATE_KEY"),
  );

  const userToken = yield* Config.option(
    Config.Redacted("UPKEEP_GITHUB_USER_TOKEN"),
  );

  const account = yield* Config.option(
    Config.String("UPKEEP_EVENTS_QUEUE_ACCOUNT"),
  );

  const queue = yield* Config.option(Config.String("UPKEEP_EVENTS_QUEUE_ID"));

  const queueToken = yield* Config.option(
    Config.Redacted("UPKEEP_EVENTS_QUEUE_TOKEN"),
  );

  return GitHubConfig.of({
    app: Option.all({ id: appId, privateKey: appKey }),
    userToken,
    queue: Option.all({ account, queue, token: queueToken }),
  });
});

/** `UPKEEP_GITHUB_APP_ID`, `UPKEEP_GITHUB_APP_PRIVATE_KEY`, `UPKEEP_GITHUB_USER_TOKEN`, `UPKEEP_EVENTS_QUEUE_ACCOUNT`, `UPKEEP_EVENTS_QUEUE_ID` and `UPKEEP_EVENTS_QUEUE_TOKEN`. */
export const layer = Layer.effect(GitHubConfig, configured);

/** A fixed configuration for tests; `overrides` replace the defaults, which have nothing set. */
export const layerTest = (overrides: Partial<GitHubConfig["Service"]> = {}) =>
  Layer.succeed(
    GitHubConfig,
    GitHubConfig.of({
      app: Option.none(),
      userToken: Option.none(),
      queue: Option.none(),
      ...overrides,
    }),
  );
