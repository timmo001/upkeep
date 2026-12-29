/**
 * The Daily summary's pushes over a real store: a session's own line is
 * listed and a commit nobody recorded isn't, and of the rest only what landed
 * without the user's approval.
 */
import { expect, test } from "bun:test";
import { RepoSlug, RunId, Sha } from "@upkeep/api/ids";
import type { Whose } from "@upkeep/api/summary/Schema";
import * as Summary from "@upkeep/api/summary/Service";
import { DateTime, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { layerMemory } from "../settings/testing.ts";
import { layer } from "./Sql.ts";

const repo = RepoSlug.make("acme/widgets");

const sha = (digit: string) => Sha.make(digit.repeat(40));

test("each push is listed once however it was told of, and never an unrecorded commit, a tag or an approved one", async () => {
  const pushes = await Effect.runPromise(
    Effect.gen(function* () {
      const summary = yield* Summary.Service;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const received = DateTime.formatIso(now);

      const landed = (digit: string, whose: Whose, updated = false) =>
        summary.record({
          repo,
          branch: "main",
          commit: sha(digit),
          run: RunId.make(`run_${digit}`),
          whose,
          ...(updated && { updated }),
        });

      const webhook = (digit: string, ref: string, madeBy: string | null) =>
        sql`INSERT INTO github_events (delivery, event, repo, sha, ref, actor, bot, made_by, received_at)
          VALUES (${`${digit}:${ref}`}, 'push', ${repo}, ${sha(digit)}, ${ref}, 'someone', 0, ${madeBy}, ${received})`;

      // Recorded as it landed, and again by a later attempt
      yield* landed("1", "automatic");
      yield* landed("1", "automatic");
      yield* landed("2", "approved");
      yield* landed("3", "rewrite");
      yield* landed("4", "rewrite", true);
      yield* summary.add({
        repo,
        branch: "main",
        commit: sha("5"),
        line: "Fix the menu",
      });

      yield* webhook("1", "refs/heads/main", "run_1");
      yield* webhook("2", "refs/heads/main", "run_2");
      // A run's push that no record was made of
      yield* webhook("6", "refs/heads/main", "run_6");
      yield* webhook("7", "refs/tags/v1", "run_7");
      // Someone's own commit
      yield* webhook("8", "refs/heads/main", null);

      return (yield* summary.since({
        since: DateTime.subtract(now, { days: 1 }),
      })).pushes;
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(layerMemory)))),
  );

  expect(
    pushes
      .map((push) => `${push.commit.slice(0, 1)} ${push.line ?? ""}`.trim())
      .toSorted(),
  ).toEqual(["1", "4", "5 Fix the menu", "6"]);
});
