/**
 * Landing commits on a branch's current tip as a patch, again when it moved.
 * `git am` guesses from the text where a commit's message ends, so a message
 * that is known never goes through it: its commit's id takes its place in the
 * patch, and the commit is written again with it afterwards.
 */
import type { ReviewCommit } from "@upkeep/api/held/Schema";
import { Effect, FileSystem, Schedule, Schema } from "effect";
import { agentEntered } from "./block.ts";
import type { Worktree } from "./Checkouts.ts";
import type * as Git from "./Git.ts";
import { move, rewrite } from "./rewrite.ts";

const retries = 4;
const backoff = "2 seconds";

/** The patch applied with ids for messages, and they couldn't be swapped back: the tree isn't to be used. */
export class MessagesLost extends Schema.TaggedError<MessagesLost>()(
  "MessagesLost",
  { message: Schema.String },
) {}

/** A message as `format-patch` splits it: the subject on one line, and the body it copies into the mail. */
const parts = (message: string) => {
  // It takes the whitespace off the end of every line it writes
  const lines = message
    .split("\n")
    .map((line) => line.replace(/[ \t\r]+$/, ""));

  const start = lines.findIndex((line) => line !== "");
  const rest = start < 0 ? [] : lines.slice(start);
  const gap = rest.indexOf("");
  const subject = gap < 0 ? rest : rest.slice(0, gap);
  const after = rest.slice(subject.length);
  const body = after.slice(after.findIndex((line) => line !== ""));

  return {
    subject: subject.join(" "),
    body: body.join("\n").replace(/\n+$/, ""),
  };
};

/** One commit's mail with `sha` as its subject and no message, or `undefined` when `body` isn't where it should be. */
const withId = (mail: string, sha: string, body: string) => {
  const split = mail.indexOf("\n\n");
  const headers = mail.slice(0, split);
  const text = mail.slice(split + 2);

  const pastBody = (from: string) => {
    if (body !== "" && !from.startsWith(`${body}\n`)) return undefined;

    const after = from.slice(body.length).replace(/^\n+/, "");

    return after === "" || /^(---|-- )\n/.test(after) ? after : undefined;
  };

  const swapped = (head: string, after: string) =>
    `${head.replace(/^Subject: [^\n]*(?:\n[ \t][^\n]*)*/m, () => `Subject: [PATCH] ${sha}`)}\n\n${after}`;

  const direct = pastBody(text);

  if (direct !== undefined) return swapped(headers, direct);

  // With `format.from`, git puts the author's `From:` first in the mail's text
  const inBody = /^From: [^\n]*\n\n/.exec(text)?.[0];

  if (inBody === undefined) return undefined;

  const after = pastBody(text.slice(inBody.length));

  return after === undefined
    ? undefined
    : swapped(
        headers.replace(/^From: [^\n]*(?:\n[ \t][^\n]*)*/m, () =>
          inBody.trim(),
        ),
        after,
      );
};

/**
 * `patch` with each commit's message swapped for its id, split only where one
 * of these commits' mails starts. `undefined` unless every mail's message is
 * found where it should be.
 */
const withIds = (patch: string, bodies: ReadonlyMap<string, string>) => {
  const mails = [...bodies]
    .flatMap(([sha, body]) => {
      const line = `From ${sha} Mon Sep 17 00:00:00 2001\n`;
      const at = patch.startsWith(line) ? 0 : patch.indexOf(`\n${line}`) + 1;

      return at > 0 || patch.startsWith(line) ? [{ sha, body, at }] : [];
    })
    .sort((a, b) => a.at - b.at);

  // Anything before the first mail would be left out
  if (mails[0]?.at !== 0) return undefined;

  const swapped = mails.map(({ sha, body, at }, i) =>
    withId(patch.slice(at, mails[i + 1]?.at), sha, body),
  );

  return swapped.every((mail) => mail !== undefined)
    ? swapped.join("")
    : undefined;
};

/**
 * Applies the patch to the tree's HEAD with `git am --3way`, its lines kept
 * as they are: without `--keep-cr` git takes the carriage returns off, and
 * lands a file other than the one approved. Each of `commits`, the ones the
 * patch was made from, keeps its message when all of them are known;
 * otherwise `git am` reads the messages from the patch. A patch that doesn't
 * apply is aborted and told by the exit code; this fails only when git can't
 * run, or the messages can't be written back.
 */
export const applyPatch = Effect.fnUntraced(function* (
  git: Git.Git,
  tree: Pick<Worktree, "path">,
  patch: string,
  author: Readonly<Record<string, string>>,
  commits: ReadonlyArray<ReviewCommit>,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.makeTempFileScoped({ suffix: ".patch" });

  const known = commits.flatMap(({ sha, message }) =>
    message === undefined ? [] : [{ sha, message, ...parts(message) }],
  );

  const neutral =
    known.length === commits.length
      ? withIds(patch, new Map(known.map(({ sha, body }) => [sha, body])))
      : undefined;

  yield* fs.writeFileString(file, neutral ?? patch);
  agentEntered(tree.path);

  const head = git
    .run(["rev-parse", "HEAD"], { cwd: tree.path })
    .pipe(Effect.map((out) => out.trim()));

  const before = yield* head;

  const applied = yield* git.attempt(
    [
      "am",
      "--3way",
      "--keep-cr",
      "--quiet",
      // A mail with an id for its message is one of ours: nothing in it is to be changed or refused
      ...(neutral === undefined ? [] : ["--whitespace=nowarn", "--empty=keep"]),
      file,
    ],
    { cwd: tree.path, env: author },
  );

  if (applied.exitCode !== 0) {
    yield* git.attempt(["am", "--abort"], { cwd: tree.path });

    // Git quotes the mail's subject, which here is the id
    const named = (text: string) =>
      neutral === undefined
        ? text
        : known.reduce(
            (said, { sha, subject }) => said.replaceAll(sha, () => subject),
            text,
          );

    return {
      ...applied,
      stdout: named(applied.stdout),
      stderr: named(applied.stderr),
    };
  }

  if (neutral === undefined) return applied;

  const messages = new Map(known.map(({ sha, message }) => [sha, message]));

  yield* Effect.gen(function* () {
    const tip = yield* head;

    const made = (yield* git.run(
      ["rev-list", "--reverse", "--topo-order", `${before}..${tip}`],
      { cwd: tree.path },
    ))
      .split("\n")
      .filter((sha) => sha !== "");

    let unmatched = false;

    const written = yield* rewrite(
      git,
      tree.path,
      tip,
      made,
      new Set(),
      (subject) => {
        const message = messages.get(subject.split("\n", 1)[0] ?? "");

        unmatched ||= message === undefined;

        return message ?? subject;
      },
      new Map(),
      author,
    );

    if (unmatched)
      return yield* new MessagesLost({
        message: "a commit in the patch isn't one of the change's",
      });

    yield* move(git, tree.path, tip, written);
  }).pipe(
    Effect.mapError(
      (error) =>
        new MessagesLost({
          message: `The patch applied, but its commit messages couldn't be written back: ${error.message}`,
        }),
    ),
  );

  return applied;
});

/** Runs a landing again, from a fresh tip each time, while it fails because the branch moved. */
export const whileMoved = <A, E, R>(
  landing: Effect.Effect<A, E, R>,
  moved: (error: E) => boolean,
) =>
  landing.pipe(
    Effect.retry({
      schedule: Schedule.exponential(backoff),
      times: retries,
      while: moved,
    }),
  );
