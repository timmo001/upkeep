/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures need real links, pipes and times, set synchronously */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { givenPaths, readMedia, targetsOf } from "./Media.ts";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const mp4 = new Uint8Array([0, 0, 0, 24, ...Buffer.from("ftypisom")]);

/** A home of its own with a session's folder, the shared scratch and somewhere else. */
const home = mkdtempSync(join(tmpdir(), "upkeep-media-"));
const folder = join(home, "repo");
const scratch = join(home, "scratch");
const elsewhere = join(home, "elsewhere");

for (const each of [
  folder,
  scratch,
  elsewhere,
  join(folder, ".ssh"),
  join(folder, ".SSH"),
])
  mkdirSync(each, { recursive: true });

const put = (file: string, bytes: Uint8Array | string = png) => {
  writeFileSync(file, bytes);

  return file;
};

const since = Date.now() - 60_000;

const read = (
  target: string,
  options: { given?: ReadonlyArray<string>; folder?: string } = {},
) =>
  Effect.runPromise(
    readMedia(
      target,
      {
        home,
        scratch: [scratch],
        folder: options.folder ?? folder,
        since,
        given: () => Effect.succeed(new Set(options.given)),
      },
      1024,
    ),
  ).then(({ status }) => status);

process.on("exit", () => rmSync(home, { recursive: true, force: true }));

describe("what may leave the machine", () => {
  test("a picture and a video in the session's folder or the shared scratch", async () => {
    expect(await read(put(join(folder, "shot.png")))).toBe("kept");
    expect(await read(`file://${put(join(scratch, "run.mp4"), mp4)}`)).toBe(
      "kept",
    );
  });

  test("nothing outside them, by a link, by `..` or as it is", async () => {
    const outside = put(join(elsewhere, "private.png"));

    symlinkSync(outside, join(scratch, "link.png"));
    linkSync(put(join(elsewhere, "twice.png")), join(folder, "hard.png"));

    expect(await read(outside)).toBe("refused");
    expect(await read(join(scratch, "link.png"))).toBe("refused");
    expect(await read(join(folder, "hard.png"))).toBe("refused");
    expect(await read(`${folder}/../elsewhere/private.png`)).toBe("refused");
    // A session in the home folder has no folder of its own
    expect(await read(outside, { folder: home })).toBe("refused");
  });

  test("a file the session's own tools were given, but never from a keys folder", async () => {
    const outside = put(join(elsewhere, "seen.png"));
    const key = put(join(folder, ".ssh", "id.png"));

    expect(await read(outside, { given: [outside] })).toBe("kept");
    expect(await read(key, { given: [key] })).toBe("refused");
    expect(await read(put(join(folder, ".SSH", "id.png")))).toBe("refused");
  });

  test("not a secret, an SVG or text by another name", async () => {
    put(join(folder, ".env"));
    symlinkSync(join(folder, ".env"), join(folder, "env.png"));

    expect(await read(join(folder, "env.png"))).toBe("refused");
    expect(await read(put(join(folder, ".env ")))).toBe("refused");
    expect(await read(put(join(folder, "key.png"), "PRIVATE KEY"))).toBe(
      "refused",
    );
    expect(await read(put(join(folder, "icon.png"), "<svg/>"))).toBe("refused");
  });

  test("not a folder or a pipe, without waiting on it", async () => {
    mkdirSync(join(folder, "dir.png"));
    execFileSync("mkfifo", [join(folder, "pipe.png")]);

    expect(await read(join(folder, "dir.png"))).toBe("refused");
    expect(await read(join(folder, "pipe.png"))).toBe("refused");
  });

  test("not a shared file older than the session", async () => {
    const old = put(join(scratch, "old.png"));

    utimesSync(old, new Date(since - 1000), new Date(since - 1000));

    expect(await read(old)).toBe("refused");
  });

  test("one too big or gone says so", async () => {
    const big = put(join(folder, "big.png"), Buffer.concat([png], 2048));

    expect(await read(big)).toBe("too-big");
    expect(await read(join(folder, "none.png"))).toBe("missing");
  });

  test("a path a tool only printed wasn't given to one", async () => {
    const printed = put(join(elsewhere, "printed.png"));

    const given = givenPaths(
      [
        {
          id: "msg_1",
          type: "assistant",
          time: { created: since },
          content: [
            {
              type: "tool",
              name: "shell",
              state: {
                status: "completed",
                input: { command: "ls", path: printed },
              },
            },
            {
              type: "tool",
              name: "read",
              state: {
                status: "completed",
                input: { path: join(elsewhere, "notes.md") },
                content: [{ type: "text", text: printed }],
              },
            },
          ],
        },
      ],
      folder,
    );

    expect(await read(printed, { given })).toBe("refused");
  });
});

test("targets are pictures and file links, not those in code", () => {
  expect(
    targetsOf(
      [
        "![a](/tmp/a.png) and [b](file:///tmp/b%20c.mp4) ![a](/tmp/a.png)",
        "[notes](file:///tmp/notes.md) ![web](https://x.test/c.png) [d](/tmp/d.png)",
        "`![e](/tmp/e.png)`",
        "```",
        "![f](/tmp/f.png)",
        "```",
        "",
        "    ![g](/tmp/g.png)",
      ].join("\n"),
    ),
  ).toEqual(["/tmp/a.png", "file:///tmp/b%20c.mp4"]);
});

test("targets in a fold, without a blank line, but still not those in code", () => {
  expect(
    targetsOf(
      [
        "<details open><summary>Shots</summary>",
        "<details>",
        "<summary>More</summary>",
        "![h](/tmp/h.png)",
        "</details>",
        "![i](/tmp/i.png)",
        "```",
        "![j](/tmp/j.png)",
        "```",
        "</details>",
        "![k](/tmp/k.png)",
      ].join("\n"),
    ),
  ).toEqual(["/tmp/h.png", "/tmp/i.png", "/tmp/k.png"]);
});
