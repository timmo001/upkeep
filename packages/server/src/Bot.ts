/**
 * timmo001-bot, which posts the assist drafts you approve in the Inbox and
 * the evidence behind Shepherd's fixes. Only the server holds its token, in
 * `$UPKEEP_BOT_TOKEN`, so a worker can ask it to post a draft you approved,
 * or a fix's evidence about something that fix took up, but nothing else.
 * Without the token, approving a draft fails it with why, and evidence isn't
 * posted.
 */
import {
  Attachment,
  GitHub,
  type GitHubError,
  layer as gitHub,
} from "@timmo001/effect-gh";
import { Api, type Domain } from "@upkeep/api";
import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from "effect";

/** Where a Shepherd fix's evidence goes: a review thread, else its pull request. */
export interface ShepherdTarget {
  readonly repo: string;
  readonly number: number;
  /** The review thread's node ID, to reply in. */
  readonly thread: string | null;
  readonly run: string;
}

/** A picture or video a draft refers to as `media/<name>`, as base64. */
export interface Media {
  readonly name: string;
  readonly type: string;
  readonly data: string;
}

const Repository = Schema.Struct({ private: Schema.Boolean });

const Posted = Schema.Struct({ html_url: Schema.String });

const Item = Schema.Struct({ closed_at: Schema.NullOr(Schema.String) });

const Comments = Schema.Array(Schema.Struct({ id: Schema.Int }));

const Pull = Schema.Struct({ head: Schema.Struct({ sha: Schema.String }) });

const Author = Schema.Struct({
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
});

/** The comment ID in a posted comment's URL, `…#issuecomment-<id>`. */
export const commentId = (url: string) => /#issuecomment-(\d+)$/.exec(url)?.[1];

export class Bot extends Context.Service<
  Bot,
  {
    /** Whether the token is set; without it, nothing can be posted. */
    readonly enabled: boolean;
    /**
     * What changed on a draft's issue or pull request since `since`, when
     * its run read it, in words: closed, new commits on a pull request, or
     * comments added or edited. Empty when nothing did.
     */
    readonly changes: (
      draft: Domain.AssistDraft,
      since: number,
    ) => Effect.Effect<ReadonlyArray<string>, Api.AssistPostError>;
    /** Post a draft as a comment on its issue or pull request, returning the comment's URL. */
    readonly post: (
      draft: Domain.AssistDraft,
      media: ReadonlyArray<Media>,
    ) => Effect.Effect<string, Api.AssistPostError>;
    /**
     * Whether a draft may be posted without your approval: the issue or pull
     * request is in a repository of `$UPKEEP_BOT_AUTO_POST_FOR`'s and they
     * opened it. Never without that setting.
     */
    readonly mayPostNow: (
      draft: Domain.AssistDraft,
    ) => Effect.Effect<boolean, Api.AssistPostError>;
    /** Delete a draft's posted comment. */
    readonly remove: (
      draft: Domain.AssistDraft,
    ) => Effect.Effect<void, Api.AssistPostError>;
    /**
     * Post a Shepherd fix's evidence, with a one-line footnote: in reply to
     * a review thread, or on the pull request. Returns the comment's URL.
     */
    readonly shepherd: (
      where: ShepherdTarget,
      text: string,
    ) => Effect.Effect<string, GitHubError>;
  }
>()("@upkeep/server/Bot") {
  static readonly none = Layer.succeed(
    Bot,
    Bot.of({
      enabled: false,
      // Posting fails anyway, and says why
      changes: () => Effect.succeed([]),
      post: (draft) =>
        Effect.fail(
          new Api.AssistPostError({
            id: draft.id,
            reason: "set UPKEEP_BOT_TOKEN to post drafts",
          }),
        ),
      mayPostNow: () => Effect.succeed(false),
      shepherd: () =>
        Effect.die(new Error("the bot has no token, so nothing is posted")),
      remove: (draft) =>
        Effect.fail(
          new Api.AssistPostError({
            id: draft.id,
            reason: "set UPKEEP_BOT_TOKEN to delete comments",
          }),
        ),
    }),
  );

  /** The bot with the classic token in `$UPKEEP_BOT_TOKEN`. */
  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const token = yield* Config.Redacted("UPKEEP_BOT_TOKEN").pipe(
        Config.option,
      );

      if (Option.isNone(token)) return Bot.none;

      yield* Effect.logInfo("Posting approved assist drafts as the bot");

      // A public repository of the bot's own, so it can attach media to a
      // post on a repository it can't write to
      const uploads = yield* Config.String("UPKEEP_BOT_UPLOAD_REPOSITORY").pipe(
        Config.option,
      );

      // Whose own issues and pull requests are posted on without approval
      const postsFor = yield* Config.String("UPKEEP_BOT_AUTO_POST_FOR").pipe(
        Config.option,
      );

      if (Option.isSome(postsFor))
        yield* Effect.logInfo(
          `Posting drafts straight away on ${postsFor.value}'s own issues and pull requests`,
        );

      return Layer.effect(Bot, make(uploads, postsFor)).pipe(
        Layer.provide(gitHub({ token: token.value, userAgent: "upkeep" })),
      );
    }),
  );
}

/** The repository and number of an issue or pull request URL. */
export const target = (url: string) => {
  const [, repo = "", number = ""] =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)$/.exec(
      url,
    ) ?? [];

  return { repo, number };
};

/** Two lines saying who and what made it. Never the machine. */
export const signature = (draft: Domain.AssistDraft) =>
  `<sub>🤖 Automated assistant working for @timmo001 · ${draft.model} in OpenCode<br>` +
  `Checked: ${draft.checked} · Upkeep run \`${draft.run}\`</sub>`;

/**
 * The bot, uploading a draft's media against `uploads` when set, else against
 * the repository it posts on, which the bot must be able to write to.
 */
const make = Effect.fnUntraced(function* (
  uploads: Option.Option<string>,
  postsFor: Option.Option<string>,
) {
  const github = yield* GitHub;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const changes = (draft: Domain.AssistDraft, since: number) =>
    Effect.gen(function* () {
      const { repo, number } = target(draft.url);
      const kind = draft.url.includes("/pull/") ? "pull request" : "issue";

      const item = yield* github.rest(
        { method: "GET", endpoint: `repos/${repo}/issues/${number}` },
        Item,
      );

      // GitHub counts a comment edited since then too
      const comments = yield* github.rest(
        {
          method: "GET",
          endpoint: `repos/${repo}/issues/${number}/comments`,
          query: { since: new Date(since).toISOString(), per_page: 100 },
        },
        Comments,
      );

      const closed =
        item.closed_at !== null && Date.parse(item.closed_at) >= since;

      // A pull request's draft names the commit it checked
      const pushed =
        draft.head !== null &&
        (yield* github.rest(
          { method: "GET", endpoint: `repos/${repo}/pulls/${number}` },
          Pull,
        )).head.sha !== draft.head;

      return [
        ...(closed ? [`the ${kind} was closed`] : []),
        ...(pushed ? ["new commits were pushed"] : []),
        ...(comments.length === 0
          ? []
          : [
              comments.length === 1
                ? "a comment was added or edited"
                : `${comments.length} comments were added or edited`,
            ]),
      ];
    }).pipe(
      Effect.mapError(
        (error) =>
          new Api.AssistPostError({
            id: draft.id,
            reason: `couldn't read it again before posting: ${error.message}`,
          }),
      ),
      Effect.withSpan("Bot.changes"),
    );

  const post = (draft: Domain.AssistDraft, media: ReadonlyArray<Media>) =>
    Effect.gen(function* () {
      const { repo, number } = target(draft.url);

      if (media.length > 0) {
        const repository = yield* github.rest(
          { method: "GET", endpoint: `repos/${repo}` },
          Repository,
        );

        // Its attachments would 404 for everyone outside it, and ones in
        // the public upload repository would show its private work to anyone
        if (repository.private)
          return yield* new Api.AssistPostError({
            id: draft.id,
            reason:
              "pictures and videos can't be posted on a private repository",
          });
      }

      const body = yield* Effect.scoped(
        Effect.gen(function* () {
          if (media.length === 0) return draft.body;

          const dir = path.join(yield* fs.makeTempDirectoryScoped(), "media");

          yield* fs.makeDirectory(dir);

          const files = yield* Effect.forEach(media, ({ name, data }) =>
            fs
              .writeFile(path.join(dir, name), Buffer.from(data, "base64"))
              .pipe(Effect.as(path.join(dir, name))),
          );

          // The draft refers to media/<name>; point it at the files written here
          return yield* Attachment.attachOne(
            draft.body.replaceAll("](media/", `](${dir}/`),
            files,
            { repo: Option.getOrElse(uploads, () => repo) },
          );
        }),
      );

      const posted = yield* github.rest(
        {
          method: "POST",
          endpoint: `repos/${repo}/issues/${number}/comments`,
          body: { body: `${body}\n\n${signature(draft)}` },
        },
        Posted,
      );

      return posted.html_url;
    }).pipe(
      Effect.provideService(GitHub, github),
      Effect.catch((error) =>
        error instanceof Api.AssistPostError
          ? Effect.fail(error)
          : Effect.fail(
              new Api.AssistPostError({ id: draft.id, reason: error.message }),
            ),
      ),
      Effect.withSpan("Bot.post"),
    );

  const failed = (draft: Domain.AssistDraft) => (error: { message: string }) =>
    error instanceof Api.AssistPostError
      ? error
      : new Api.AssistPostError({ id: draft.id, reason: error.message });

  const mayPostNow = (draft: Domain.AssistDraft) =>
    Effect.gen(function* () {
      if (Option.isNone(postsFor)) return false;

      const login = postsFor.value.toLowerCase();
      const { repo, number } = target(draft.url);

      if (repo.split("/")[0]?.toLowerCase() !== login) return false;

      const item = yield* github.rest(
        { method: "GET", endpoint: `repos/${repo}/issues/${number}` },
        Author,
      );

      return item.user?.login.toLowerCase() === login;
    }).pipe(Effect.mapError(failed(draft)), Effect.withSpan("Bot.mayPostNow"));

  const remove = (draft: Domain.AssistDraft) =>
    Effect.gen(function* () {
      const id = commentId(draft.comment ?? "");

      if (id === undefined)
        return yield* new Api.AssistPostError({
          id: draft.id,
          reason: "it has no posted comment to delete",
        });

      // GitHub answers 204 with no body, which isn't JSON to decode
      yield* github
        .rest(
          {
            method: "DELETE",
            endpoint: `repos/${target(draft.url).repo}/issues/comments/${id}`,
          },
          Schema.Unknown,
        )
        .pipe(Effect.catchTag("GitHubDecodeError", () => Effect.void));
    }).pipe(Effect.mapError(failed(draft)), Effect.withSpan("Bot.remove"));

  const shepherd = (where: ShepherdTarget, text: string) =>
    Effect.gen(function* () {
      const body = `${text}\n\n${shepherdFootnote(where.run)}`;

      if (where.thread !== null) {
        const replied = yield* github.graphql(
          "mutation($thread: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { url } } }",
          { thread: where.thread, body },
          ThreadReplied,
        );

        return replied.addPullRequestReviewThreadReply.comment.url;
      }

      const posted = yield* github.rest(
        {
          method: "POST",
          endpoint: `repos/${where.repo}/issues/${where.number}/comments`,
          body: { body },
        },
        Posted,
      );

      return posted.html_url;
    }).pipe(Effect.withSpan("Bot.shepherd"));

  return Bot.of({
    enabled: true,
    changes,
    post,
    mayPostNow,
    remove,
    shepherd,
  });
});

const ThreadReplied = Schema.Struct({
  addPullRequestReviewThreadReply: Schema.Struct({
    comment: Schema.Struct({ url: Schema.String }),
  }),
});

/** One line saying who posted Shepherd's evidence and from which run. */
export const shepherdFootnote = (run: string) =>
  `<sub>🤖 Shepherd, working for @timmo001 · Upkeep run \`${run}\`</sub>`;
