/** The checks a draft passes before it's held or shown to anyone. */
import { expect, test } from "bun:test";
import { check, type Draft, mediaLinks } from "./assist";

test("a video or picture given as an HTML tag becomes a Markdown link the bot can upload", () => {
  // The tag the agent wrote on the first pull request trial
  expect(
    mediaLinks(
      'Video:\n\n<video src="media/demo-light-dark-picker.webm" controls muted></video>\n\n<img alt="x" src="media/after.png">',
    ),
  ).toBe(
    "Video:\n\n![demo-light-dark-picker.webm](media/demo-light-dark-picker.webm)\n\n![after.png](media/after.png)",
  );
});

test("a tag for something other than the draft's own media is left alone", () => {
  const body = '<img src="https://example.com/a.png">';

  expect(mediaLinks(body)).toBe(body);
});

const forbidden = ["workbench", "sam", "/home/sam"];

const draft = (body: string, extra: Partial<Draft> = {}): Draft => ({
  body,
  checked: "Ran the tests",
  media: [],
  ...extra,
});

test("a plain draft passes", () => {
  expect(
    check(draft("It fails because the cache is stale."), forbidden),
  ).toBeNull();
});

test("a draft with a token or private key is stopped", () => {
  for (const secret of [
    `ghp_${"a".repeat(36)}`,
    `github_pat_${"B1_".repeat(10)}`,
    "-----BEGIN OPENSSH PRIVATE KEY-----",
  ])
    expect(check(draft(`Use ${secret} here`), forbidden)).toContain(
      "token or key",
    );

  expect(
    check(draft("Fine", { checked: `ghs_${"c".repeat(36)}` }), forbidden),
  ).toContain("token or key");
});

test("a draft naming the machine, its user or their home is stopped", () => {
  for (const body of [
    "I ran it on workbench.",
    "As Sam found,",
    "The file at /home/sam/repos/a is wrong.",
  ])
    expect(check(draft(body), forbidden)).toContain("names this machine");

  // Only a whole word counts, so a longer name with it inside passes
  expect(check(draft("See workbenches and sam-bot."), forbidden)).toBeNull();
});

test("a draft too long, with media too big or of the wrong kind, or an Inbox block, is stopped", () => {
  expect(check(draft("x".repeat(60_001)), forbidden)).toContain("characters");
  expect(check(draft(":::question\nHi\n:::"), forbidden)).toContain(":::");

  expect(
    check(
      draft("See media/a.png", {
        media: [{ name: "a.png", size: 11 * 1024 * 1024 }],
      }),
      forbidden,
    ),
  ).toContain("over 10 MB");

  expect(
    check(draft("See it", { media: [{ name: "a.svg", size: 10 }] }), forbidden),
  ).toContain("isn't a png");
});
