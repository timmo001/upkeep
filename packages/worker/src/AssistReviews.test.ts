/** Which replies in an assist draft's thread get "this draft already ended". */
import type { Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { lateReplies, latestEnded } from "./AssistReviews";

const pr = "https://github.com/timmo001/a/pull/1";

const draft = (
  id: string,
  at: number,
  state: Domain.AssistDraftState,
  url = pr,
): Domain.AssistDraft => ({
  id,
  url,
  ask: "Show it",
  body: "Hello",
  media: [],
  model: "Sonnet",
  checked: "Read it",
  head: null,
  run: "run",
  worker: "station",
  thread: `msg_${id}/q-1`,
  state,
  comment: null,
  note: null,
  at,
});

test("only your replies after the last agent message are late", () => {
  // The first trial's thread: the draft, your Approve, the bot's "Posted", then a note
  const messages = [
    { id: "draft", author: { kind: "agent" } },
    { id: "approve", author: { kind: "person" } },
    { id: "posted", author: { kind: "agent" } },
    { id: "note", author: { kind: "person" } },
  ];

  expect(lateReplies(messages).map(({ id }) => id)).toEqual(["note"]);
  expect(lateReplies(messages.slice(0, 3))).toEqual([]);
});

test("an ended draft is only checked when it's the newest for its URL and none is waiting", () => {
  const replaced = draft("old", 1, "dropped");
  const posted = draft("new", 2, "posted");

  const other = draft(
    "other",
    1,
    "posted",
    "https://github.com/timmo001/b/pull/2",
  );

  // A newer draft for the same URL took the thread over
  expect(latestEnded([replaced, posted], []).map(({ id }) => id)).toEqual([
    "new",
  ]);

  // While one waits there, your replies are its answers
  expect(
    latestEnded([replaced, other], [draft("waiting", 3, "waiting")]).map(
      ({ id }) => id,
    ),
  ).toEqual(["other"]);
});
